import { Logger, OnModuleDestroy } from "@nestjs/common";
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
} from "@nestjs/websockets";
import type { Socket } from "socket.io";
import type { ShellSession } from "../domain/shell-session";
import { HostShellSessionFactory } from "../infrastructure/host-shell-session";
import { getAllowedOrigins } from "../infrastructure/allowed-origins";
import { SessionRevocationNotifier } from "../../auth/application/session-revocation.notifier";
import {
  readTerminalSessionCheckMs,
  TerminalAuthService,
} from "../application/terminal-auth.service";

interface ClientState {
  sessionId: string;
  userId: string;
  socket: Socket;
  timer: NodeJS.Timeout | null;
  lastValidatedAt: number;
  shell: ShellSession | null;
}

// Terminal da VPS inteira (host onde o Core roda), via PTY local.
@WebSocketGateway({ namespace: "/system-terminal", cors: { origin: getAllowedOrigins(), credentials: true } })
export class SystemTerminalGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy {
  private readonly logger = new Logger(SystemTerminalGateway.name);
  private readonly clients = new Map<string, ClientState>();
  private readonly checkIntervalMs = readTerminalSessionCheckMs();
  private readonly unsubscribeRevocation: () => void;

  constructor(
    private readonly hostShellSessionFactory: HostShellSessionFactory,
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
  async handleStart(@ConnectedSocket() client: Socket): Promise<void> {
    if (!(await this.revalidate(client, true, true))) return;
    if (!this.clients.has(client.id) || this.clients.get(client.id)!.shell) return;
    this.logger.log(`Sessão de terminal da VPS iniciada: ${client.id}`);
    const shell = this.hostShellSessionFactory.spawn();
    const state = this.clients.get(client.id)!;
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
      this.logger.error(`Falha ao iniciar shell da VPS: ${message}`);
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
        this.logger.error(`Falha ao encerrar terminal da VPS ${clientId}: ${(error as Error).message}`);
      }
    }
    this.logger.log(`Sessão de terminal da VPS encerrada: ${clientId}`);
  }
}
