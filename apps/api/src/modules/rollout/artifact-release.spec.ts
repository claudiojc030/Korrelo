/**
 * Testes do release por artefato:
 * - manifesto/hashes/paths;
 * - rejeição de commit/lockfile/validações divergentes;
 * - troca de diretório com preservação do anterior;
 * - barreira atômica entre processos reais.
 *
 * Nenhum Docker, PM2, VPS ou banco real é usado.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const crypto = require("node:crypto");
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
const manifestLib = require(path.join(LIBS, "release-manifest.cjs"));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const barrierLib = require(path.join(LIBS, "worker-barrier.cjs"));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const updateLib = require(path.join(LIBS, "artifact-update.cjs"));

const COMMIT = "89c5a120fe7db083ad31a8a5fe7dd03bb3a6bab2";
const BASE = "b2ba0ed8e00eabf18ff655384b30f945e1e101f4";

function hash(buffer: Buffer | string) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function writeArtifact(root: string) {
  const files: { path: string; bytes: number; sha256: string }[] = [];
  const add = (rel: string, content: string) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    files.push({ path: rel, bytes: Buffer.byteLength(content), sha256: hash(content) });
  };
  const lock = '{"lockfileVersion":3}\n';
  const target = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-release-target-"));
  fs.writeFileSync(path.join(target, "package-lock.json"), lock);

  add("apps/api/dist/main.js", "console.log('main');\n");
  add("packages/shared-types/dist/index.js", "module.exports = {};\n");
  add("scripts/ops/korrelo-profile-switch.cjs", "#!/usr/bin/env node\n");

  const manifest = {
    schema: 1,
    commit: COMMIT,
    baseCommit: BASE,
    packageLockSha256: hash(lock),
    node: process.version,
    npm: "10.0.0",
    os: "linux",
    arch: process.arch,
    workflowRun: "https://github.com/x/y/actions/runs/1",
    createdAt: new Date().toISOString(),
    validations: { typescript: true, eslint: true, targetedTests: true, fullSuite: true },
    files,
  };
  fs.writeFileSync(path.join(root, "RELEASE.json"), JSON.stringify(manifest));
  fs.writeFileSync(
    path.join(root, "SHA256SUMS"),
    `${files.map((f) => `${f.sha256}  ${f.path}`).join("\n")}\n`,
  );
  return { target, manifest };
}

describe("release por artefato", () => {
  let root: string;
  let target: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-release-artifact-"));
    target = "";
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    if (target) fs.rmSync(target, { recursive: true, force: true });
  });

  it("aceita artefato completo com manifesto e hashes", () => {
    const created = writeArtifact(root);
    target = created.target;
    const result = manifestLib.validateArtifactRelease({
      artifactDir: root,
      targetRepoRoot: target,
      expectedCommit: COMMIT,
      nodeVersion: process.version,
      arch: process.arch,
    });
    expect(result.ok).toBe(true);
    expect(result.files).toContain("apps/api/dist/main.js");
  });

  it("recusa hash divergente, arquivo inesperado e commit errado", () => {
    const created = writeArtifact(root);
    target = created.target;

    fs.writeFileSync(path.join(root, "apps/api/dist/main.js"), "tampered\n");
    expect(
      manifestLib.validateArtifactRelease({
        artifactDir: root,
        targetRepoRoot: target,
        expectedCommit: COMMIT,
      }).ok,
    ).toBe(false);

    fs.writeFileSync(path.join(root, "apps/api/dist/main.js"), "console.log('main');\n");
    fs.writeFileSync(path.join(root, "unexpected.txt"), "x");
    expect(
      manifestLib.validateArtifactRelease({
        artifactDir: root,
        targetRepoRoot: target,
        expectedCommit: COMMIT,
      }).ok,
    ).toBe(false);

    fs.rmSync(path.join(root, "unexpected.txt"));
    expect(
      manifestLib.validateArtifactRelease({
        artifactDir: root,
        targetRepoRoot: target,
        expectedCommit: "1".repeat(40),
      }).ok,
    ).toBe(false);
  });

  it("recusa caminho com traversal e validação obrigatória falsa", () => {
    const created = writeArtifact(root);
    target = created.target;
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "RELEASE.json"), "utf-8"));
    manifest.files.push({ path: "../escape", bytes: 1, sha256: "a".repeat(64) });
    manifest.validations.fullSuite = false;
    fs.writeFileSync(path.join(root, "RELEASE.json"), JSON.stringify(manifest));
    const result = manifestLib.validateArtifactRelease({
      artifactDir: root,
      targetRepoRoot: target,
      expectedCommit: COMMIT,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toMatch(/caminho inválido|fullSuite/);
  });

  it("recusa release que altera dependências/Prisma", async () => {
    const run = async () => ({ code: 0, stdout: "package-lock.json\n", stderr: "" });
    const result = await manifestLib.validateDependencyBoundary({
      run,
      targetRepoRoot: "/tmp",
      baseCommit: BASE,
      commit: COMMIT,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/dependências/);
  });

  it("swap preserva o diretório anterior", () => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-swap-"));
    try {
      const current = path.join(targetDir, "dist");
      const staged = path.join(targetDir, "dist.new");
      const old = path.join(targetDir, "dist.old");
      fs.mkdirSync(current);
      fs.mkdirSync(staged);
      fs.writeFileSync(path.join(current, "old.js"), "old");
      fs.writeFileSync(path.join(staged, "new.js"), "new");
      updateLib.swapDirectories({ target: current, staged, oldPath: old });
      expect(fs.readFileSync(path.join(current, "new.js"), "utf-8")).toBe("new");
      expect(fs.readFileSync(path.join(old, "old.js"), "utf-8")).toBe("old");
    } finally {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  });

  it("barreira atômica: só um de vários processos adquire", async () => {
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

  it("drain atômico grava JSON válido e não deixa temporário", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-drain-"));
    try {
      const drain = path.join(dir, "worker-drain");
      barrierLib.writeDrainAtomic(drain, { at: "x", reason: "test", owner: "test" });
      expect(JSON.parse(fs.readFileSync(drain, "utf-8"))).toMatchObject({ reason: "test" });
      expect(() =>
        barrierLib.writeDrainAtomic(drain, { at: "y", reason: "overwrite", owner: "test" }),
      ).toThrow(/já existe/);
      expect(JSON.parse(fs.readFileSync(drain, "utf-8"))).toMatchObject({ reason: "test" });
      expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toHaveLength(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function gitRun(args: string[], cwd: string) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { spawnSync } = require("node:child_process");
  const result = spawnSync("git", args, { cwd, encoding: "utf-8" });
  return { code: result.status ?? 1, stdout: result.stdout || "", stderr: result.stderr || "" };
}

function createLabRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-artifact-lab-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  gitRun(["init", "-q"], repo);
  gitRun(["config", "user.name", "Lab"], repo);
  gitRun(["config", "user.email", "lab@example.invalid"], repo);
  fs.writeFileSync(path.join(repo, "package-lock.json"), '{"lockfileVersion":3}\n');
  fs.mkdirSync(path.join(repo, "packages", "shared-types", "dist"), { recursive: true });
  fs.writeFileSync(path.join(repo, "packages", "shared-types", "dist", "index.js"), "shared\n");
  fs.mkdirSync(path.join(repo, "apps", "api", "dist"), { recursive: true });
  fs.writeFileSync(path.join(repo, "apps", "api", "dist", "main.js"), "old\n");
  fs.mkdirSync(path.join(repo, "scripts", "ops"), { recursive: true });
  fs.writeFileSync(path.join(repo, "scripts", "ops", "korrelo-profile-switch.cjs"), "old-script\n");
  fs.mkdirSync(path.join(repo, "apps", "api", "prisma"), { recursive: true });
  fs.writeFileSync(path.join(repo, "apps", "api", "prisma", "dev.db"), "db\n");
  gitRun(["add", "."], repo);
  gitRun(["commit", "-qm", "base"], repo);
  const base = gitRun(["rev-parse", "HEAD"], repo).stdout.trim();

  fs.writeFileSync(path.join(repo, "apps", "api", "dist", "main.js"), "new\n");
  fs.writeFileSync(path.join(repo, "scripts", "ops", "korrelo-profile-switch.cjs"), "new-script\n");
  gitRun(["add", "."], repo);
  gitRun(["commit", "-qm", "release"], repo);
  const commit = gitRun(["rev-parse", "HEAD"], repo).stdout.trim();

  const artifact = path.join(root, "artifact");
  for (const rel of [
    "apps/api/dist/main.js",
    "packages/shared-types/dist/index.js",
    "scripts/ops/korrelo-profile-switch.cjs",
  ]) {
    const from = path.join(repo, rel);
    const to = path.join(artifact, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  const files = ["apps/api/dist/main.js", "packages/shared-types/dist/index.js", "scripts/ops/korrelo-profile-switch.cjs"].map(
    (rel) => {
      const abs = path.join(artifact, rel);
      const bytes = fs.statSync(abs).size;
      return { path: rel, bytes, sha256: hash(fs.readFileSync(abs)) };
    },
  );
  const lockHash = hash(fs.readFileSync(path.join(repo, "package-lock.json")));
  const manifest = {
    schema: 1,
    commit,
    baseCommit: base,
    packageLockSha256: lockHash,
    node: process.version,
    npm: "10.0.0",
    os: "linux",
    arch: process.arch,
    workflowRun: "https://example.invalid/run/1",
    createdAt: new Date().toISOString(),
    validations: { typescript: true, eslint: true, targetedTests: true, fullSuite: true },
    files,
  };
  fs.writeFileSync(path.join(artifact, "RELEASE.json"), JSON.stringify(manifest));
  fs.writeFileSync(
    path.join(artifact, "SHA256SUMS"),
    `${files.map((f) => `${f.sha256}  ${f.path}`).join("\n")}\n`,
  );

  const config = {
    targetRepoRoot: repo,
    coreDbPath: path.join(repo, "apps", "api", "prisma", "dev.db"),
    coreBackupDir: path.join(root, "backups"),
    artifactBackupDir: path.join(root, "artifact-backups"),
    drainFilePath: path.join(root, "state", "worker-drain"),
    pm2Apps: ["korrelo-api", "korrelo-web"],
    apiHealthUrl: "http://127.0.0.1:3001/health",
    mesattaHealthUrl: null,
    projects: [],
  };

  const run = async (command: string, args: string[] = []) => {
    if (command === "git") return gitRun(args, repo);
    if (command === "pm2") return { code: 0, stdout: "", stderr: "" };
    if (command === "curl") return { code: 0, stdout: "", stderr: "" };
    if (command === "sqlite3") {
      if (args[0] === "--version") return { code: 0, stdout: "3.0", stderr: "" };
      if (args[1]?.startsWith(".backup")) {
        const match = /\.backup '([^']+)'/.exec(args[1]);
        if (match) fs.writeFileSync(match[1], "backup");
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[1]?.includes("PRAGMA")) return { code: 0, stdout: "ok\n", stderr: "" };
      if (args.join(" ").includes("GROUP BY status")) return { code: 0, stdout: "queued|1\nrunning|0\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: -1, stdout: "", stderr: `comando inesperado: ${command}` };
  };

  return { root, repo, artifact, base, commit, config, run };
}

describe("artifact update - instalação e rollback isolados", () => {
  const previousLockDir = process.env.KORRELO_LOCK_DIR;

  afterEach(() => {
    if (previousLockDir === undefined) delete process.env.KORRELO_LOCK_DIR;
    else process.env.KORRELO_LOCK_DIR = previousLockDir;
  });

  it("instala artefato completo, atualiza Git e preserva fila/configuração", async () => {
    const lab = createLabRepo();
    const stateDir = path.join(lab.root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    gitRun(["checkout", "-q", lab.base], lab.repo);
    process.env.KORRELO_LOCK_DIR = stateDir;
    const result = await updateLib.executeArtifactUpdate({
      config: lab.config,
      artifactDir: lab.artifact,
      expectedCommit: lab.commit,
      run: lab.run,
      log: () => {},
      dryRun: false,
      snapshotProvider: async () => ({ at: new Date().toISOString(), projects: {} }),
      healthWaiter: async () => ({ ok: true }),
      coreEnv: { pid: 1234, env: { HOME: stateDir, KORRELO_LOCK_DIR: stateDir, KORRELO_DRAIN_FILE: lab.config.drainFilePath, DATABASE_URL: "file:./dev.db" } },
      lockPath: path.join(stateDir, "self-update.lock"),
    });
    expect(result.ok).toBe(true);
    expect(gitRun(["rev-parse", "HEAD"], lab.repo).stdout.trim()).toBe(lab.commit);
    expect(fs.readFileSync(path.join(lab.repo, "apps/api/dist/main.js"), "utf-8").trim()).toBe("new");
    expect(fs.existsSync(lab.config.drainFilePath)).toBe(false);
    fs.rmSync(lab.root, { recursive: true, force: true });
  });

  it("artefato corrompido é recusado antes de qualquer troca", async () => {
    const lab = createLabRepo();
    const stateDir = path.join(lab.root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    gitRun(["checkout", "-q", lab.base], lab.repo);
    process.env.KORRELO_LOCK_DIR = stateDir;
    fs.writeFileSync(path.join(lab.artifact, "apps/api/dist/main.js"), "tampered\n");
    const result = await updateLib.executeArtifactUpdate({
      config: lab.config,
      artifactDir: lab.artifact,
      expectedCommit: lab.commit,
      run: lab.run,
      log: () => {},
      dryRun: false,
      snapshotProvider: async () => ({ at: new Date().toISOString(), projects: {} }),
      healthWaiter: async () => ({ ok: true }),
      coreEnv: { pid: 1234, env: { HOME: stateDir, KORRELO_LOCK_DIR: stateDir, KORRELO_DRAIN_FILE: lab.config.drainFilePath, DATABASE_URL: "file:./dev.db" } },
      lockPath: path.join(stateDir, "self-update.lock"),
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/artefato recusado/);
    expect(gitRun(["rev-parse", "HEAD"], lab.repo).stdout.trim()).toBe(lab.base);
    expect(fs.readFileSync(path.join(lab.repo, "apps/api/dist/main.js"), "utf-8").trim()).toBe("old");
    expect(fs.existsSync(lab.config.drainFilePath)).toBe(false);
    fs.rmSync(lab.root, { recursive: true, force: true });
  });

  it("drain preexistente não é sobrescrito e aborta antes da troca", async () => {
    const lab = createLabRepo();
    const stateDir = path.join(lab.root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    gitRun(["checkout", "-q", lab.base], lab.repo);
    process.env.KORRELO_LOCK_DIR = stateDir;
    fs.mkdirSync(path.dirname(lab.config.drainFilePath), { recursive: true });
    fs.writeFileSync(lab.config.drainFilePath, '{"reason":"preexistente"}\n');
    const result = await updateLib.executeArtifactUpdate({
      config: lab.config,
      artifactDir: lab.artifact,
      expectedCommit: lab.commit,
      run: lab.run,
      log: () => {},
      dryRun: false,
      snapshotProvider: async () => ({ at: new Date().toISOString(), projects: {} }),
      healthWaiter: async () => ({ ok: true }),
      coreEnv: {
        pid: 1234,
        env: {
          HOME: stateDir,
          KORRELO_LOCK_DIR: stateDir,
          KORRELO_DRAIN_FILE: lab.config.drainFilePath,
          DATABASE_URL: "file:./dev.db",
        },
      },
      lockPath: path.join(stateDir, "self-update.lock"),
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/já existe um worker-drain/);
    expect(JSON.parse(fs.readFileSync(lab.config.drainFilePath, "utf-8")).reason).toBe("preexistente");
    fs.rmSync(lab.root, { recursive: true, force: true });
  });

  it("falha de health faz rollback do commit e dos artefatos", async () => {
    const lab = createLabRepo();
    const stateDir = path.join(lab.root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    gitRun(["checkout", "-q", lab.base], lab.repo);
    process.env.KORRELO_LOCK_DIR = stateDir;
    let calls = 0;
    const result = await updateLib.executeArtifactUpdate({
      config: lab.config,
      artifactDir: lab.artifact,
      expectedCommit: lab.commit,
      run: lab.run,
      log: () => {},
      dryRun: false,
      snapshotProvider: async () => ({ at: new Date().toISOString(), projects: {} }),
      healthWaiter: async () => {
        calls += 1;
        return { ok: calls > 1 };
      },
      coreEnv: { pid: 1234, env: { HOME: stateDir, KORRELO_LOCK_DIR: stateDir, KORRELO_DRAIN_FILE: lab.config.drainFilePath, DATABASE_URL: "file:./dev.db" } },
      lockPath: path.join(stateDir, "self-update.lock"),
    });
    expect(result.ok).toBe(false);
    expect(result.audit.rollback?.ok).toBe(true);
    expect(gitRun(["rev-parse", "HEAD"], lab.repo).stdout.trim()).toBe(lab.base);
    expect(fs.readFileSync(path.join(lab.repo, "apps/api/dist/main.js"), "utf-8").trim()).toBe("old");
    expect(fs.existsSync(lab.config.drainFilePath)).toBe(false);
    fs.rmSync(lab.root, { recursive: true, force: true });
  });

  it("rollback falho mantém o drain e a fila bloqueada", async () => {
    const lab = createLabRepo();
    const stateDir = path.join(lab.root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    gitRun(["checkout", "-q", lab.base], lab.repo);
    process.env.KORRELO_LOCK_DIR = stateDir;
    const result = await updateLib.executeArtifactUpdate({
      config: lab.config,
      artifactDir: lab.artifact,
      expectedCommit: lab.commit,
      run: lab.run,
      log: () => {},
      dryRun: false,
      snapshotProvider: async () => ({ at: new Date().toISOString(), projects: {} }),
      healthWaiter: async () => ({ ok: false, reason: "falha simulada" }),
      coreEnv: { pid: 1234, env: { HOME: stateDir, KORRELO_LOCK_DIR: stateDir, KORRELO_DRAIN_FILE: lab.config.drainFilePath, DATABASE_URL: "file:./dev.db" } },
      lockPath: path.join(stateDir, "self-update.lock"),
    });
    expect(result.ok).toBe(false);
    expect(result.audit.rollback?.ok).toBe(false);
    expect(fs.existsSync(lab.config.drainFilePath)).toBe(true);
    fs.rmSync(lab.root, { recursive: true, force: true });
  });
});

export {};
