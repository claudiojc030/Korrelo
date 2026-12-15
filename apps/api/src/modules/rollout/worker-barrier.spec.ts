/**
 * Testes da barreira WorkerLock usada pelo rollout nativo.
 *
 * Garante:
 * - apenas um processo adquire o lock;
 * - drain é atômico e não sobrescreve proteção preexistente;
 * - temporários não ficam para trás.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const fs = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const os = require("node:os");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const path = require("node:path");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { spawn } = require("node:child_process");

// eslint-disable-next-line @typescript-eslint/no-var-requires
const LIBS = path.resolve(__dirname, "..", "..", "..", "scripts", "rollout", "lib");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const barrierLib = require(path.join(LIBS, "worker-barrier.cjs"));

describe("worker barrier do rollout nativo", () => {
  it("só um de vários processos adquire a barreira", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-barrier-"));
    const lockPath = path.join(dir, "deploy-worker.lock");
    const script = `
      const b = require(${JSON.stringify(path.join(LIBS, "worker-barrier.cjs"))});
      b.acquireWorkerBarrier({ lockPath: process.argv[1], timeoutMs: 300, retryMs: 20 })
        .then((r) => {
          if (!r.ok) process.exit(2);
          setTimeout(() => { r.release(); process.exit(0); }, 1000);
        });
    `;
    const children = Array.from(
      { length: 6 },
      () =>
        new Promise<number>((resolve) => {
          const child = spawn(process.execPath, ["-e", script, lockPath], { stdio: "ignore" });
          child.on("close", (code) => resolve(code ?? 1));
        }),
    );
    const codes = await Promise.all(children);
    expect(codes.filter((code) => code === 0)).toHaveLength(1);
    // O vencedor libera o próprio lock ao terminar; não pode sobrar lock vivo.
    expect(fs.existsSync(lockPath)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("não remove lock vivo por mtime antigo; remove lock de PID morto; mantém lock inválido", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-barrier-lock-"));
    const live = path.join(dir, "live.lock");
    const dead = path.join(dir, "dead.lock");
    const invalid = path.join(dir, "invalid.lock");
    try {
      fs.writeFileSync(live, JSON.stringify({ pid: process.pid, acquiredAt: 1 }), "utf-8");
      const old = new Date(Date.now() - 31 * 60 * 1000);
      fs.utimesSync(live, old, old);
      const liveResult = await barrierLib.acquireWorkerBarrier({ lockPath: live, timeoutMs: 100, retryMs: 10 });
      expect(liveResult.ok).toBe(false);
      expect(fs.existsSync(live)).toBe(true);

      fs.writeFileSync(dead, JSON.stringify({ pid: 999999, acquiredAt: 1 }), "utf-8");
      const deadResult = await barrierLib.acquireWorkerBarrier({ lockPath: dead, timeoutMs: 500, retryMs: 10 });
      expect(deadResult.ok).toBe(true);
      expect(deadResult.release()).toBe(true);
      expect(fs.existsSync(dead)).toBe(false);

      fs.writeFileSync(invalid, "não-json", "utf-8");
      const invalidResult = await barrierLib.acquireWorkerBarrier({ lockPath: invalid, timeoutMs: 100, retryMs: 10 });
      expect(invalidResult.ok).toBe(false);
      expect(fs.existsSync(invalid)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adota somente drain do self-update da mesma operação e não remove de outra", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-barrier-drain-"));
    const adoptedPath = path.join(dir, "adopted");
    const foreignPath = path.join(dir, "foreign");
    const invalidPath = path.join(dir, "invalid");
    try {
      fs.writeFileSync(
        adoptedPath,
        JSON.stringify({ owner: "self-update", pid: process.pid, expiresAt: Date.now() + 60_000 }),
        "utf-8",
      );
      expect(barrierLib.acquireRolloutDrain({ drainPath: adoptedPath })).toMatchObject({
        ok: true,
        adopted: true,
      });
      expect(barrierLib.releaseRolloutDrain({ drainPath: adoptedPath, adopted: true })).toBe(true);
      expect(fs.existsSync(adoptedPath)).toBe(false);

      fs.writeFileSync(
        foreignPath,
        JSON.stringify({ owner: "rollout", pid: 999999, expiresAt: Date.now() + 60_000 }),
        "utf-8",
      );
      expect(barrierLib.acquireRolloutDrain({ drainPath: foreignPath }).ok).toBe(false);
      expect(fs.existsSync(foreignPath)).toBe(true);

      fs.writeFileSync(invalidPath, "não-json", "utf-8");
      expect(barrierLib.acquireRolloutDrain({ drainPath: invalidPath }).ok).toBe(false);
      expect(fs.existsSync(invalidPath)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marca drain do rollout como persistente na recuperacao nao confirmada", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-drain-persist-"));
    try {
      const drain = path.join(dir, "worker-drain");
      barrierLib.writeDrainAtomic(drain, {
        at: new Date().toISOString(),
        reason: "rollout",
        owner: "rollout",
        pid: process.pid,
      });
      expect(barrierLib.markDrainRecoveryRequired({ drainPath: drain, reason: "teste" })).toBe(true);
      expect(JSON.parse(fs.readFileSync(drain, "utf-8"))).toMatchObject({
        owner: "rollout",
        persistent: true,
        recoveryRequired: true,
        recoveryReason: "teste",
      });
      const foreign = path.join(dir, "foreign");
      barrierLib.writeDrainAtomic(foreign, { at: "x", reason: "y", owner: "self-update" });
      expect(barrierLib.markDrainRecoveryRequired({ drainPath: foreign })).toBe(false);
      expect(JSON.parse(fs.readFileSync(foreign, "utf-8")).persistent).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drain atômico grava JSON e não sobrescreve drain preexistente", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-drain-"));
    try {
      const drain = path.join(dir, "worker-drain");
      barrierLib.writeDrainAtomic(drain, { at: "x", reason: "test", owner: "test" });
      expect(JSON.parse(fs.readFileSync(drain, "utf-8"))).toMatchObject({ reason: "test" });
      expect(() =>
        barrierLib.writeDrainAtomic(drain, { at: "y", reason: "overwrite", owner: "test" }),
      ).toThrow(/já existe/);
      expect(JSON.parse(fs.readFileSync(drain, "utf-8")).reason).toBe("test");
      expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toHaveLength(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

export {};
