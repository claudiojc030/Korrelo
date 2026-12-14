import { Inject, Logger, OnModuleDestroy } from "@nestjs/common";
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
} from "@nestjs/websockets";
import type { Socket } from "socket.io";
import { PROJECT_REPOSITORY, type ProjectRepository } from "../../projects/domain/project.repository";
import { SHELL_SESSION_FACTORY, type ShellSessionFactory, type ShellSession } from "../domain/shell-session";
import { getAllowedOrigins } from "../infrastructure/allowed-origins";
import { SessionRevocationNotifier } from "../../auth/application/session-revocation.notifier";
import {
  readTerminalSessionCheckMs,
  TerminalAuthService,
} from "../application/terminal-auth.service";

interface StartPayload {
  projectId: string;
}

interface ClientState {
  sessionId: string;
  userId: string;
  socket: Socket;
  timer: NodeJS.Timeout | null;
  lastValidatedAt: number;
  shell: ShellSession | null;
}

@WebSocketGateway({ namespace: "/terminal", cors: { origin: getAllowedOrigins(), credentials: true } })
export class TerminalGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy {
  private readonly logger = new Logger(TerminalGateway.name);
  private readonly clients = new Map<string, ClientState>();
  private readonly checkIntervalMs = readTerminalSessionCheckMs();
  private readonly unsubscribeRevocation: () => void;

  constructor(
    @Inject(PROJECT_REPOSITORY) private readonly projectRepository: ProjectRepository,
    @Inject(SHELL_SESSION_FACTORY) private readonly shellSessionFactory: ShellSessionFactory,
    private readonly terminalAuth: TerminalAuthService,
    private readonly revocationNotifier: SessionRevocationNotifier,
  ) {
    this.unsubscribeRevocation = this.revocationNotifier.onRevoke((sessionId) => {
      this.closeSessionSockets(sessionId);
    });
  }

  async handleConnection(client: Socket): Promise<void> {
    const token = this.terminalAuth.extractToken(client.handshake.headers.cookie);
    const identity = await this.terminalAuth.authenticateAccessToken(token);
    if (!identity) {
      this.reject(client, "Não autenticado.");
      return;
    }
    if (!client.connected) return;
    const state: ClientState = {
      sessionId: identity.sessionId,
      userId: identity.userId,
      socket: client,
      timer: null,
      lastValidatedAt: Date.now(),
      shell: null,
    };
    this.clients.set(client.id, state);
    state.timer = setInterval(() => {
      void this.revalidate(client, true);
    }, this.checkIntervalMs);
    state.timer.unref?.();
  }

  @SubscribeMessage("start")
  async handleStart(@ConnectedSocket() client: Socket, @MessageBody() payload: StartPayload): Promise<void> {
    if (!(await this.revalidate(client, true, true))) return;
    const project = await this.projectRepository.findById(payload?.projectId);
    if (!project || !project.containerName || project.status !== "running") {
      this.closeClient(client, "Projeto não encontrado ou não está rodando.");
      return;
    }
    const state = this.clients.get(client.id);
    if (!state || state.shell) return;

    const shell = this.shellSessionFactory.spawn(project.containerName);
    state.shell = shell;
    shell.onData((data) => {
      if (this.clients.has(client.id)) client.emit("output", data);
    });
    shell.onExit((code) => {
      if (!this.clients.has(client.id)) return;
      client.emit("exit", code);
      this.closeClient(client, null);
    });
    shell.onError((message) => {
      this.logger.error(`Falha ao iniciar shell do projeto ${payload.projectId}: ${message}`);
      this.closeClient(client, message);
    });
  }

  @SubscribeMessage("input")
  async handleInput(@ConnectedSocket() client: Socket, @MessageBody() data: string): Promise<void> {
    if (!(await this.revalidate(client, true, false))) return;
    const state = this.clients.get(client.id);
    if (!state?.shell || typeof data !== "string") return;
    state.shell.write(data);
  }

  @SubscribeMessage("resize")
  async handleResize(
    @ConnectedSocket() client: Socket,
    @MessageBody() size: { cols: number; rows: number },
  ): Promise<void> {
    if (!(await this.revalidate(client, true, true))) return;
    const state = this.clients.get(client.id);
    if (!state?.shell) return;
    const cols = Number(size?.cols);
    const rows = Number(size?.rows);
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return;
    state.shell.resize(Math.floor(cols), Math.floor(rows));
  }

  handleDisconnect(client: Socket): void {
    void this.cleanupClient(client.id);
  }

  async onModuleDestroy(): Promise<void> {
    this.unsubscribeRevocation();
    const ids = [...this.clients.keys()];
    await Promise.all(ids.map((id) => this.cleanupClient(id)));
  }

  private async revalidate(client: Socket, closeOnInvalid: boolean, force = false): Promise<boolean> {
    const state = this.clients.get(client.id);
    if (!state) return false;
    const now = Date.now();
    if (!force && now - state.lastValidatedAt < this.checkIntervalMs) return true;
    const active = await this.terminalAuth.isSessionActive(state.sessionId, state.userId);
    if (!active) {
      if (closeOnInvalid) this.closeClient(client, "Sessão expirada ou revogada.");
      return false;
    }
    state.lastValidatedAt = Date.now();
    return true;
  }

  private closeSessionSockets(sessionId: string): void {
    for (const state of this.clients.values()) {
      if (state.sessionId !== sessionId) continue;
      this.closeClient(state.socket, "Sessão expirada ou revogada.");
    }
  }

  private reject(client: Socket, message: string): void {
    client.emit("error", message);
    client.disconnect(true);
  }

  private closeClient(client: Socket, message: string | null): void {
    if (message) client.emit("error", message);
    void this.cleanupClient(client.id);
    if (client.connected) client.disconnect(true);
  }

  private async cleanupClient(clientId: string): Promise<void> {
    const state = this.clients.get(clientId);
    if (!state) return;
    this.clients.delete(clientId);
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
    const shell = state.shell;
    state.shell = null;
    if (shell) {
      try {
        await shell.terminate();
      } catch (error) {
        this.logger.error(`Falha ao encerrar terminal ${clientId}: ${(error as Error).message}`);
      }
    }
    this.logger.log(`Sessão de terminal encerrada: ${clientId}`);
  }
}
