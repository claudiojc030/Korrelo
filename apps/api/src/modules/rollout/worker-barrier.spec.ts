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
        .then((r) => { process.exit(r.ok ? 0 : 2); });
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
    expect(fs.existsSync(lockPath)).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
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
