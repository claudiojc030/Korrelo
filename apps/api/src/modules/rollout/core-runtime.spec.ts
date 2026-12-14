/**
 * Contrato do ambiente efetivo do Core usado pelo rollout.
 *
 * Cobre lock/drain independentes, DATABASE_URL relativo ao schema Prisma,
 * identidade do SQLite e contagem fail-closed.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const fs = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const os = require("node:os");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const path = require("node:path");

// eslint-disable-next-line @typescript-eslint/no-var-requires
const LIBS = path.resolve(__dirname, "..", "..", "..", "scripts", "rollout", "lib");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const runtime = require(path.join(LIBS, "core-runtime.cjs"));

function sqliteFile(filePath: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.from("SQLite format 3\u0000resto", "utf-8"));
  return filePath;
}

function coreRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-core-runtime-"));
}

describe("core-runtime - lock e drain", () => {
  let root: string;
  beforeEach(() => {
    root = coreRoot();
    fs.mkdirSync(path.join(root, "apps", "api"), { recursive: true });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("resolve lock e drain independentes, inclusive em diretórios diferentes", () => {
    const lockDir = path.join(root, "locks custom");
    const drain = path.join(root, "drains custom", "worker-drain custom");
    const resolved = runtime.resolveWorkerPaths({
      coreRoot: root,
      coreEnvPath: path.join(root, "apps", "api", ".env"),
      env: { KORRELO_LOCK_DIR: lockDir, KORRELO_DRAIN_FILE: drain },
      home: path.join(root, "home"),
    });
    expect(resolved.workerLockPath).toBe(path.join(lockDir, "deploy-worker.lock"));
    expect(resolved.drainPath).toBe(drain);
  });

  it("lê KORRELO_LOCK_DIR/DRAIN do .env do Core, com process.env vencendo", () => {
    const envPath = path.join(root, "apps", "api", ".env");
    fs.writeFileSync(
      envPath,
      'KORRELO_LOCK_DIR="./locks do env"\nKORRELO_DRAIN_FILE="./drain do env"\n',
      "utf-8",
    );
    const fromFile = runtime.resolveWorkerPaths({
      coreRoot: root,
      coreEnvPath: envPath,
      env: {},
      home: path.join(root, "home"),
    });
    expect(fromFile.workerLockPath).toBe(
      path.join(root, "apps", "api", "locks do env", "deploy-worker.lock"),
    );
    expect(fromFile.drainPath).toBe(path.join(root, "apps", "api", "drain do env"));

    const overridden = runtime.resolveWorkerPaths({
      coreRoot: root,
      coreEnvPath: envPath,
      env: { KORRELO_LOCK_DIR: path.join(root, "process lock") },
      home: path.join(root, "home"),
    });
    expect(overridden.workerLockPath).toBe(
      path.join(root, "process lock", "deploy-worker.lock"),
    );
  });

  it("sem customização usa ~/.korrelo para ambos", () => {
    const home = path.join(root, "home");
    const resolved = runtime.resolveWorkerPaths({
      coreRoot: root,
      env: {},
      home,
    });
    expect(resolved.workerLockPath).toBe(path.join(home, ".korrelo", "deploy-worker.lock"));
    expect(resolved.drainPath).toBe(path.join(home, ".korrelo", "worker-drain"));
  });
});

describe("core-runtime - banco efetivo", () => {
  let root: string;
  let schema: string;
  beforeEach(() => {
    root = coreRoot();
    schema = path.join(root, "apps", "api", "prisma", "schema.prisma");
    fs.mkdirSync(path.dirname(schema), { recursive: true });
    fs.writeFileSync(schema, "datasource db { provider = \"sqlite\" }\n", "utf-8");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("resolve file: relativo ao schema.prisma, incluindo espaços", () => {
    const db = sqliteFile(path.join(root, "apps", "api", "prisma", "db com espaço.db"));
    fs.writeFileSync(
      path.join(root, "apps", "api", ".env"),
      'DATABASE_URL="file:./db com espaço.db"\n',
      "utf-8",
    );
    const resolved = runtime.resolveCoreDatabasePath({
      coreRoot: root,
      coreEnvPath: path.join(root, "apps", "api", ".env"),
      env: {},
    });
    expect(resolved.databasePath).toBe(fs.realpathSync.native(db));
  });

  it("respeita DATABASE_URL absoluto customizado", () => {
    const db = sqliteFile(path.join(root, "outro lugar", "core.db"));
    fs.writeFileSync(
      path.join(root, "apps", "api", ".env"),
      `DATABASE_URL="file:${db.replace(/\\/g, "/")}"\n`,
      "utf-8",
    );
    const resolved = runtime.resolveCoreDatabasePath({
      coreRoot: root,
      coreEnvPath: path.join(root, "apps", "api", ".env"),
      env: {},
    });
    expect(resolved.databasePath).toBe(fs.realpathSync.native(db));
  });

  it("bloqueia DATABASE_URL ausente, não-SQLite, banco ausente ou cabeçalho inválido", () => {
    const envPath = path.join(root, "apps", "api", ".env");
    expect(() =>
      runtime.resolveCoreDatabasePath({ coreRoot: root, coreEnvPath: envPath, env: {} }),
    ).toThrow(/DATABASE_URL/);

    fs.writeFileSync(envPath, "DATABASE_URL=postgresql://x\n", "utf-8");
    expect(() =>
      runtime.resolveCoreDatabasePath({ coreRoot: root, coreEnvPath: envPath, env: {} }),
    ).toThrow(/SQLite/);

    fs.writeFileSync(envPath, "DATABASE_URL=file:./nao-existe.db\n", "utf-8");
    expect(() =>
      runtime.resolveCoreDatabasePath({ coreRoot: root, coreEnvPath: envPath, env: {} }),
    ).toThrow(/não encontrado/);

    const bad = path.join(root, "apps", "api", "prisma", "ruim.db");
    fs.writeFileSync(bad, "não é sqlite", "utf-8");
    fs.writeFileSync(envPath, "DATABASE_URL=file:./ruim.db\n", "utf-8");
    expect(() =>
      runtime.resolveCoreDatabasePath({ coreRoot: root, coreEnvPath: envPath, env: {} }),
    ).toThrow(/cabeçalho/);
  });
});

describe("core-runtime - contagem fail-closed", () => {
  let root: string;
  let db: string;
  beforeEach(() => {
    root = coreRoot();
    db = sqliteFile(path.join(root, "core.db"));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function runner(stdout: string, code = 0, timedOut = false) {
    return async (command: string, args: string[]) => {
      expect(command).toBe("sqlite3");
      expect(args).toContain("-readonly");
      expect(args).toContain(db);
      return { code, stdout, stderr: "", timedOut };
    };
  }

  it("aceita 0 do próprio banco", async () => {
    const result = await runtime.countActiveDeploysReadOnly({
      databasePath: db,
      run: runner(`0|${db}\n`),
    });
    expect(result).toEqual({ ok: true, count: 0, databasePath: fs.realpathSync.native(db) });
  });

  it("aceita contagem positiva do próprio banco", async () => {
    const result = await runtime.countActiveDeploysReadOnly({
      databasePath: db,
      run: runner(`3|${db}\n`),
    });
    expect(result.ok).toBe(true);
    expect(result.count).toBe(3);
  });

  it("bloqueia erro, timeout, saída vazia, ambígua ou não numérica", async () => {
    for (const [stdout, code, timedOut] of [
      ["", 1, false],
      ["", 0, true],
      ["", 0, false],
      ["0\n1\n", 0, false],
      ["0|a|b\n", 0, false],
      ["abc|" + db + "\n", 0, false],
      ["-1|" + db + "\n", 0, false],
      ["1.5|" + db + "\n", 0, false],
    ] as Array<[string, number, boolean]>) {
      const result = await runtime.countActiveDeploysReadOnly({
        databasePath: db,
        run: runner(stdout, code, timedOut),
      });
      expect(result.ok).toBe(false);
    }
  });

  it("bloqueia quando o sqlite3 abre outro banco", async () => {
    const other = sqliteFile(path.join(root, "other.db"));
    const result = await runtime.countActiveDeploysReadOnly({
      databasePath: db,
      run: runner(`0|${other}\n`),
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/banco diferente/);
  });
});

export {};
