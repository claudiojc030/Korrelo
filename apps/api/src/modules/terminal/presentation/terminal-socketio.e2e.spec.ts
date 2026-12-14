import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import { TerminalGateway } from "./terminal.gateway";
import { SystemTerminalGateway } from "./system-terminal.gateway";
import { HostShellSessionFactory } from "../infrastructure/host-shell-session";
import { SHELL_SESSION_FACTORY, type ShellSession } from "../domain/shell-session";
import { TerminalAuthService } from "../application/terminal-auth.service";
import { PROJECT_REPOSITORY } from "../../projects/domain/project.repository";
import { TOKEN_SERVICE } from "../../auth/domain/token-service";
import { SESSION_REPOSITORY } from "../../auth/domain/session.repository";
import { SessionRevocationNotifier } from "../../auth/application/session-revocation.notifier";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { io } = require("socket.io-client");

type FakeSession = ShellSession & {
  write: jest.Mock;
  resize: jest.Mock;
  terminate: jest.Mock;
  emitData: (data: string) => void;
  emitExit: (code: number | null) => void;
  emitError: (message: string) => void;
};

function makeSession(): FakeSession {
  let dataCb: ((data: string) => void) | null = null;
  let exitCb: ((code: number | null) => void) | null = null;
  let errorCb: ((message: string) => void) | null = null;
  return {
    write: jest.fn(),
    resize: jest.fn(),
    terminate: jest.fn().mockResolvedValue(undefined),
    onData: jest.fn((cb: (data: string) => void) => {
      dataCb = cb;
    }),
    onExit: jest.fn((cb: (code: number | null) => void) => {
      exitCb = cb;
    }),
    onError: jest.fn((cb: (message: string) => void) => {
      errorCb = cb;
    }),
    emitData: (data: string) => dataCb?.(data),
    emitExit: (code: number | null) => exitCb?.(code),
    emitError: (message: string) => errorCb?.(message),
  };
}

function waitForEvent<T = unknown>(emitter: any, event: string, timeoutMs = 5000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout aguardando evento ${event}`)), timeoutMs);
    emitter.once(event, (value: T) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

function waitUntil(check: () => boolean, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (check()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("timeout aguardando condição"));
      setTimeout(tick, 10);
    };
    tick();
  });
}

async function waitConnect(socket: any): Promise<void> {
  if (!socket.connected) await waitForEvent(socket, "connect");
}

describe("Socket.IO / terminais (sessão, isolamento e encerramento)", () => {
  const previousCheckMs = process.env.KORRELO_TERMINAL_SESSION_CHECK_MS;
  let app: INestApplication;
  let port: number;
  let projectFactory: { spawn: jest.Mock };
  let hostFactory: { spawn: jest.Mock };
  let notifier: SessionRevocationNotifier;
  let activeSessions: Set<string>;
  let sessionDbFails: boolean;
  let validTokens: Map<string, { sub: string; username: string; sid: string; jti: string }>;
  let spawnedProjectSessions: FakeSession[];
  let spawnedHostSessions: FakeSession[];

  beforeAll(async () => {
    process.env.KORRELO_TERMINAL_SESSION_CHECK_MS = "50";
    activeSessions = new Set(["s1", "s2"]);
    sessionDbFails = false;
    validTokens = new Map([
      ["valid-token", { sub: "admin", username: "admin", sid: "s1", jti: "j1" }],
      ["token-s2", { sub: "admin", username: "admin", sid: "s2", jti: "j2" }],
      ["no-sid", { sub: "admin", username: "admin", sid: "", jti: "j3" }],
    ]);
    spawnedProjectSessions = [];
    spawnedHostSessions = [];
    projectFactory = {
      spawn: jest.fn(() => {
        const session = makeSession();
        spawnedProjectSessions.push(session);
        return session;
      }),
    };
    hostFactory = {
      spawn: jest.fn(() => {
        const session = makeSession();
        spawnedHostSessions.push(session);
        return session;
      }),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        TerminalGateway,
        SystemTerminalGateway,
        TerminalAuthService,
        SessionRevocationNotifier,
        {
          provide: PROJECT_REPOSITORY,
          useValue: {
            findById: jest.fn().mockResolvedValue({
              id: "p1",
              containerName: "container-p1",
              status: "running",
            }),
          },
        },
        { provide: SHELL_SESSION_FACTORY, useValue: projectFactory },
        { provide: HostShellSessionFactory, useValue: hostFactory },
        {
          provide: TOKEN_SERVICE,
          useValue: {
            verify: (token: string) => validTokens.get(token) ?? null,
          },
        },
        {
          provide: SESSION_REPOSITORY,
          useValue: {
            isActive: jest.fn(async (sid: string, userId: string) => {
              if (sessionDbFails) throw new Error("sqlite indisponível");
              return userId === "admin" && activeSessions.has(sid);
            }),
          },
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.listen(0, "127.0.0.1");
    notifier = moduleRef.get(SessionRevocationNotifier);
    const address = app.getHttpServer().address();
    port = typeof address === "object" && address ? address.port : 0;
  });

  afterAll(async () => {
    await app.close();
    if (previousCheckMs === undefined) delete process.env.KORRELO_TERMINAL_SESSION_CHECK_MS;
    else process.env.KORRELO_TERMINAL_SESSION_CHECK_MS = previousCheckMs;
  });

  beforeEach(() => {
    activeSessions = new Set(["s1", "s2"]);
    sessionDbFails = false;
    spawnedProjectSessions = [];
    spawnedHostSessions = [];
    projectFactory.spawn.mockClear();
    hostFactory.spawn.mockClear();
  });

  function connect(
    namespace: string,
    options: { cookie?: string; transports?: string[]; reconnection?: boolean } = {},
  ) {
    const headers = options.cookie ? { Cookie: `korrelo_token=${options.cookie}` } : {};
    return io(`http://127.0.0.1:${port}${namespace}`, {
      transports: options.transports ?? ["polling", "websocket"],
      reconnection: options.reconnection ?? false,
      extraHeaders: headers,
    });
  }

  async function waitRejected(socket: any): Promise<{ error: string | null; disconnected: boolean }> {
    return new Promise((resolve, reject) => {
      let error: string | null = null;
      const timer = setTimeout(() => reject(new Error("timeout aguardando rejeição")), 5000);
      socket.on("error", (message: string) => {
        error = message;
      });
      socket.on("disconnect", () => {
        clearTimeout(timer);
        resolve({ error, disconnected: true });
      });
    });
  }

  it("rejeita handshake sem autenticação, token inválido, token sem sid e sessão inativa", async () => {
    for (const namespace of ["/terminal", "/system-terminal"]) {
      for (const cookie of [undefined, "invalido", "no-sid"]) {
        const socket = connect(namespace, { cookie, transports: ["websocket"] });
        const outcome = await waitRejected(socket);
        expect(outcome.error).toContain("Não autenticado");
        expect(outcome.disconnected).toBe(true);
        socket.close();
      }
    }
    activeSessions.delete("s1");
    const inactive = connect("/terminal", { cookie: "valid-token", transports: ["websocket"] });
    const outcome = await waitRejected(inactive);
    expect(outcome.error).toContain("Não autenticado");
    inactive.close();
  });

  it("falha fechado no handshake quando o SQLite de sessões falha", async () => {
    sessionDbFails = true;
    const socket = connect("/terminal", { cookie: "valid-token", transports: ["websocket"] });
    const outcome = await waitRejected(socket);
    expect(outcome.error).toContain("Não autenticado");
    socket.close();
  });

  it("aceita handshake autenticado por polling e por WebSocket", async () => {
    const polling = connect("/terminal", { cookie: "valid-token", transports: ["polling"] });
    await waitConnect(polling);
    expect(polling.io.engine.transport.name).toBe("polling");
    polling.close();

    const websocket = connect("/terminal", { cookie: "valid-token", transports: ["websocket"] });
    await waitConnect(websocket);
    expect(websocket.io.engine.transport.name).toBe("websocket");
    websocket.close();
  });

  it("faz upgrade de polling para WebSocket e reconecta com nova sessão", async () => {
    const socket = connect("/terminal", { cookie: "valid-token", transports: ["polling", "websocket"] });
    await waitConnect(socket);
    if (socket.io.engine.transport.name !== "websocket") {
      await waitForEvent(socket.io.engine, "upgrade");
    }
    expect(socket.io.engine.transport.name).toBe("websocket");

    const firstId = socket.id;
    socket.disconnect();
    socket.connect();
    await waitConnect(socket);
    expect(socket.id).toBeTruthy();
    expect(socket.id).not.toBe(firstId);
    socket.close();
  });

  it("terminal de projeto: start, output, input, resize, exit e encerramento", async () => {
    const socket = connect("/terminal", { cookie: "valid-token", transports: ["websocket"] });
    await waitConnect(socket);
    socket.emit("start", { projectId: "p1" });
    await waitUntil(() => projectFactory.spawn.mock.calls.length === 1);
    expect(projectFactory.spawn).toHaveBeenCalledWith("container-p1");
    const session = spawnedProjectSessions[0];

    const outputPromise = waitForEvent<string>(socket, "output");
    session.emitData("prompt$ ");
    expect(await outputPromise).toBe("prompt$ ");

    socket.emit("input", "ls\r");
    await waitUntil(() => session.write.mock.calls.length === 1);
    expect(session.write).toHaveBeenCalledWith("ls\r");

    socket.emit("resize", { cols: 120, rows: 40 });
    await waitUntil(() => session.resize.mock.calls.length === 1);
    expect(session.resize).toHaveBeenCalledWith(120, 40);

    const exitPromise = waitForEvent<number | null>(socket, "exit");
    const disconnectPromise = waitForEvent(socket, "disconnect");
    session.emitExit(0);
    expect(await exitPromise).toBe(0);
    await disconnectPromise;
    await waitUntil(() => session.terminate.mock.calls.length >= 1);
    socket.close();
  });

  it("terminal do host: start, input, resize, saída e encerramento idempotente no disconnect", async () => {
    const socket = connect("/system-terminal", { cookie: "valid-token", transports: ["websocket"] });
    await waitConnect(socket);
    socket.emit("start");
    await waitUntil(() => hostFactory.spawn.mock.calls.length === 1);
    const session = spawnedHostSessions[0];

    const outputPromise = waitForEvent<string>(socket, "output");
    session.emitData("host$ ");
    expect(await outputPromise).toBe("host$ ");

    socket.emit("input", "whoami\r");
    await waitUntil(() => session.write.mock.calls.length === 1);
    expect(session.write).toHaveBeenCalledWith("whoami\r");

    socket.emit("resize", { cols: 100, rows: 30 });
    await waitUntil(() => session.resize.mock.calls.length === 1);
    expect(session.resize).toHaveBeenCalledWith(100, 30);

    socket.disconnect();
    await waitUntil(() => session.terminate.mock.calls.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(session.terminate).toHaveBeenCalledTimes(1);
    socket.close();
  });

  it("revalida antes de iniciar: sessão revogada não cria processo", async () => {
    const socket = connect("/terminal", { cookie: "valid-token", transports: ["websocket"] });
    await waitConnect(socket);
    activeSessions.delete("s1");
    const rejected = waitRejected(socket);
    socket.emit("start", { projectId: "p1" });
    const outcome = await rejected;
    expect(outcome.error).toContain("Sessão expirada ou revogada");
    expect(projectFactory.spawn).not.toHaveBeenCalled();
    socket.close();
  });

  it("verificação periódica encerra terminal quando sessão é revogada em outro processo", async () => {
    const socket = connect("/terminal", { cookie: "valid-token", transports: ["websocket"] });
    await waitConnect(socket);
    socket.emit("start", { projectId: "p1" });
    await waitUntil(() => projectFactory.spawn.mock.calls.length === 1);
    const session = spawnedProjectSessions[0];

    // Simula revogação em OUTRO processo: o banco muda, sem notifier local.
    activeSessions.delete("s1");
    const outcome = await waitRejected(socket);
    expect(outcome.error).toContain("Sessão expirada ou revogada");
    await waitUntil(() => session.terminate.mock.calls.length >= 1);
    socket.close();
  });

  it("falha de SQLite durante conexão aberta encerra o terminal (fail-closed)", async () => {
    const socket = connect("/terminal", { cookie: "valid-token", transports: ["websocket"] });
    await waitConnect(socket);
    socket.emit("start", { projectId: "p1" });
    await waitUntil(() => projectFactory.spawn.mock.calls.length === 1);
    const session = spawnedProjectSessions[0];

    sessionDbFails = true;
    const outcome = await waitRejected(socket);
    expect(outcome.error).toContain("Sessão expirada ou revogada");
    await waitUntil(() => session.terminate.mock.calls.length >= 1);
    socket.close();
  });

  it("múltiplos sockets por sessão são encerrados juntos; sessão independente continua", async () => {
    const first = connect("/terminal", { cookie: "valid-token", transports: ["websocket"] });
    const second = connect("/terminal", { cookie: "valid-token", transports: ["websocket"] });
    const other = connect("/terminal", { cookie: "token-s2", transports: ["websocket"] });
    await Promise.all([waitConnect(first), waitConnect(second), waitConnect(other)]);

    first.emit("start", { projectId: "p1" });
    second.emit("start", { projectId: "p1" });
    await waitUntil(() => projectFactory.spawn.mock.calls.length === 2);
    const shells = spawnedProjectSessions.slice(0, 2);

    const firstRejected = waitRejected(first);
    const secondRejected = waitRejected(second);
    notifier.notify("s1");
    const [r1, r2] = await Promise.all([firstRejected, secondRejected]);
    expect(r1.error).toContain("Sessão expirada ou revogada");
    expect(r2.error).toContain("Sessão expirada ou revogada");
    await waitUntil(() => shells.every((s) => s.terminate.mock.calls.length >= 1));

    expect(other.connected).toBe(true);
    const otherRejected = waitRejected(other);
    notifier.notify("s2");
    expect((await otherRejected).error).toContain("Sessão expirada ou revogada");

    first.close();
    second.close();
    other.close();
  });

  it("expiração normal do access token não encerra terminal aberto; reconexão sem token válido é recusada", async () => {
    const socket = connect("/terminal", { cookie: "valid-token", transports: ["websocket"] });
    await waitConnect(socket);
    socket.emit("start", { projectId: "p1" });
    await waitUntil(() => projectFactory.spawn.mock.calls.length === 1);
    const session = spawnedProjectSessions[0];

    const saved = validTokens.get("valid-token");
    validTokens.delete("valid-token");
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(socket.connected).toBe(true);
    socket.emit("input", "echo ok\r");
    await waitUntil(() => session.write.mock.calls.length === 1);
    expect(session.write).toHaveBeenCalledWith("echo ok\r");

    // Reconexão com o token expirado é recusada no handshake.
    const reconnect = connect("/terminal", { cookie: "valid-token", transports: ["websocket"] });
    const rejected = await waitRejected(reconnect);
    expect(rejected.error).toContain("Não autenticado");
    reconnect.close();

    if (saved) validTokens.set("valid-token", saved);
    socket.close();
  });
});
