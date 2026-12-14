import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { WorkerLock } from "./worker-lock";
import { resolveWorkerRuntimePaths } from "./worker-paths";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const LIBS = path.resolve(__dirname, "..", "..", "..", "..", "scripts", "rollout", "lib");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const coreRuntime = require(path.join(LIBS, "core-runtime.cjs"));

describe("worker paths canônicos", () => {
  it("lock e drain são independentes e iguais entre API e rollout", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-worker-paths-"));
    try {
      const env = {
        KORRELO_LOCK_DIR: path.join(root, "locks"),
        KORRELO_DRAIN_FILE: path.join(root, "drains", "drain custom"),
      } as NodeJS.ProcessEnv;
      const api = resolveWorkerRuntimePaths(env, path.join(root, "home"), path.join(root, "apps", "api"));
      const rollout = coreRuntime.resolveWorkerPaths({
        coreRoot: root,
        coreEnvPath: path.join(root, "apps", "api", ".env"),
        env,
        home: path.join(root, "home"),
      });
      expect(api.workerLockPath).toBe(rollout.workerLockPath);
      expect(api.drainPath).toBe(rollout.drainPath);
      expect(api.workerLockPath).toBe(path.join(root, "locks", "deploy-worker.lock"));
      expect(api.drainPath).toBe(path.join(root, "drains", "drain custom"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("barreira e WorkerLock disputam o MESMO arquivo (concorrência real)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-worker-paths-"));
    const previous = process.env.KORRELO_LOCK_DIR;
    try {
      process.env.KORRELO_LOCK_DIR = path.join(root, "locks");
      const lock = new WorkerLock();
      await expect(lock.acquire()).resolves.toBe(true);
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const barrierLib = require(path.join(LIBS, "worker-barrier.cjs"));
      const blocked = await barrierLib.acquireWorkerBarrier({
        lockPath: resolveWorkerRuntimePaths(process.env).workerLockPath,
        timeoutMs: 150,
        retryMs: 10,
      });
      expect(blocked.ok).toBe(false);
      await lock.release();
      const after = await barrierLib.acquireWorkerBarrier({
        lockPath: resolveWorkerRuntimePaths(process.env).workerLockPath,
        timeoutMs: 500,
        retryMs: 10,
      });
      expect(after.ok).toBe(true);
      expect(after.release()).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.KORRELO_LOCK_DIR;
      else process.env.KORRELO_LOCK_DIR = previous;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("respeita caminhos relativos a partir do cwd efetivo do Core", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-worker-paths-"));
    try {
      const coreCwd = path.join(root, "apps", "api");
      const paths = resolveWorkerRuntimePaths(
        { KORRELO_LOCK_DIR: "./locks", KORRELO_DRAIN_FILE: "./drains/worker" } as NodeJS.ProcessEnv,
        path.join(root, "home"),
        coreCwd,
      );
      expect(paths.workerLockPath).toBe(path.join(coreCwd, "locks", "deploy-worker.lock"));
      expect(paths.drainPath).toBe(path.join(coreCwd, "drains", "worker"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("WorkerLock - identidade e recuperação", () => {
  let dir: string;
  let previous: string | undefined;
  let lockPath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-worker-lock-"));
    previous = process.env.KORRELO_LOCK_DIR;
    process.env.KORRELO_LOCK_DIR = dir;
    lockPath = path.join(dir, "deploy-worker.lock");
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.KORRELO_LOCK_DIR;
    else process.env.KORRELO_LOCK_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("NÃO remove lock de processo vivo mesmo com mtime antigo", async () => {
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, acquiredAt: 1 }), "utf-8");
    const old = new Date(Date.now() - 31 * 60 * 1000);
    fs.utimesSync(lockPath, old, old);

    const lock = new WorkerLock();
    await expect(lock.acquire()).resolves.toBe(false);
    expect(fs.existsSync(lockPath)).toBe(true);
  });

  it("remove lock de processo comprovadamente morto", async () => {
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, acquiredAt: 1 }), "utf-8");
    const lock = new WorkerLock();
    await expect(lock.acquire()).resolves.toBe(true);
    expect(lock.isHeldByMe()).toBe(true);
    await lock.release();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("NÃO remove lock ilegível ou sem PID válido", async () => {
    for (const content of ["não-json", JSON.stringify({ pid: "abc" }), JSON.stringify({})]) {
      fs.writeFileSync(lockPath, content, "utf-8");
      const lock = new WorkerLock();
      await expect(lock.acquire()).resolves.toBe(false);
      expect(fs.existsSync(lockPath)).toBe(true);
      fs.rmSync(lockPath, { force: true });
    }
  });

  it("release não remove lock que passou a pertencer a outro processo", async () => {
    const lock = new WorkerLock();
    await expect(lock.acquire()).resolves.toBe(true);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, acquiredAt: 1 }), "utf-8");
    await lock.release();
    expect(fs.existsSync(lockPath)).toBe(true);
  });
});
