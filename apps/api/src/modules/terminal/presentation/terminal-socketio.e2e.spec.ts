import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import { TerminalGateway } from "./terminal.gateway";
import { SystemTerminalGateway } from "./system-terminal.gateway";
import { HostShellSessionFactory } from "../infrastructure/host-shell-session";
import { SHELL_SESSION_FACTORY, type ShellSession } from "../domain/shell-session";
import { PROJECT_REPOSITORY } from "../../projects/domain/project.repository";
import { TOKEN_SERVICE } from "../../auth/domain/token-service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { io } = require("socket.io-client");

type FakeSession = ShellSession & {
  write: jest.Mock;
  resize: jest.Mock;
  kill: jest.Mock;
  emitData: (data: string) => void;
  emitExit: (code: number | null) => void;
  emitError: (message: string) => void;
};

function makeSession(): FakeSession {
  let dataCb: ((data: string) => void) | null = null;
  let exitCb: ((code: number | null) => void) | null = null;
  let errorCb: ((message: string) => void) | null = null;
  const session: FakeSession = {
    write: jest.fn(),
    resize: jest.fn(),
    kill: jest.fn(),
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
  return session;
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

describe("Socket.IO / terminais (handshake, transporte e sessão)", () => {
  let app: INestApplication;
  let port: number;
  let projectSession: FakeSession;
  let hostSession: FakeSession;
  let projectFactory: { spawn: jest.Mock };
  let hostFactory: { spawn: jest.Mock };

  beforeAll(async () => {
    projectSession = makeSession();
    hostSession = makeSession();
    projectFactory = { spawn: jest.fn(() => projectSession) };
    hostFactory = { spawn: jest.fn(() => hostSession) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        TerminalGateway,
        SystemTerminalGateway,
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
            verify: (token: string) => (token === "valid-token" ? { sub: "admin" } : null),
          },
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.listen(0, "127.0.0.1");
    const address = app.getHttpServer().address();
    port = typeof address === "object" && address ? address.port : 0;
  });

  afterAll(async () => {
    await app.close();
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

  it("rejeita handshake sem autenticação em /terminal e /system-terminal", async () => {
    for (const namespace of ["/terminal", "/system-terminal"]) {
      const socket = connect(namespace, { transports: ["websocket"] });
      const outcome = await new Promise<{ error: string | null; disconnected: boolean }>((resolve, reject) => {
        let error: string | null = null;
        const timer = setTimeout(() => reject(new Error(`timeout ${namespace}`)), 5000);
        socket.on("error", (message: string) => {
          error = message;
        });
        socket.on("disconnect", () => {
          clearTimeout(timer);
          resolve({ error, disconnected: true });
        });
      });
      expect(outcome.error).toContain("Não autenticado");
      expect(outcome.disconnected).toBe(true);
      socket.close();
    }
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

  it("terminal de projeto: start, output, input, resize, exit e disconnect", async () => {
    projectFactory.spawn.mockClear();
    projectSession = makeSession();
    projectFactory.spawn.mockReturnValue(projectSession);

    const socket = connect("/terminal", { cookie: "valid-token", transports: ["websocket"] });
    await waitConnect(socket);
    socket.emit("start", { projectId: "p1" });
    await waitUntil(() => projectFactory.spawn.mock.calls.length === 1);
    expect(projectFactory.spawn).toHaveBeenCalledWith("container-p1");

    const outputPromise = waitForEvent<string>(socket, "output");
    projectSession.emitData("prompt$ ");
    expect(await outputPromise).toBe("prompt$ ");

    socket.emit("input", "ls\r");
    await waitUntil(() => projectSession.write.mock.calls.length === 1);
    expect(projectSession.write).toHaveBeenCalledWith("ls\r");

    socket.emit("resize", { cols: 120, rows: 40 });
    await waitUntil(() => projectSession.resize.mock.calls.length === 1);
    expect(projectSession.resize).toHaveBeenCalledWith(120, 40);

    const exitPromise = waitForEvent<number | null>(socket, "exit");
    const disconnectPromise = waitForEvent(socket, "disconnect");
    projectSession.emitExit(0);
    expect(await exitPromise).toBe(0);
    await disconnectPromise;
    socket.close();
  });

  it("terminal do host: start, input, resize, saída e kill no disconnect", async () => {
    hostFactory.spawn.mockClear();
    hostSession = makeSession();
    hostFactory.spawn.mockReturnValue(hostSession);

    const socket = connect("/system-terminal", { cookie: "valid-token", transports: ["websocket"] });
    await waitConnect(socket);
    socket.emit("start");
    await waitUntil(() => hostFactory.spawn.mock.calls.length === 1);

    const outputPromise = waitForEvent<string>(socket, "output");
    hostSession.emitData("host$ ");
    expect(await outputPromise).toBe("host$ ");

    socket.emit("input", "whoami\r");
    await waitUntil(() => hostSession.write.mock.calls.length === 1);
    expect(hostSession.write).toHaveBeenCalledWith("whoami\r");

    socket.emit("resize", { cols: 100, rows: 30 });
    await waitUntil(() => hostSession.resize.mock.calls.length === 1);
    expect(hostSession.resize).toHaveBeenCalledWith(100, 30);

    socket.disconnect();
    await waitUntil(() => hostSession.kill.mock.calls.length === 1);
    socket.close();
  });
});
