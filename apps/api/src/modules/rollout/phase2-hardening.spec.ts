/**
 * Fase 2: SHA exato, configuração genérica local, verificação do ambiente
 * efetivo do Core no PM2 e garantias de rollback.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const fs = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const os = require("node:os");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const path = require("node:path");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { spawnSync, execFileSync } = require("node:child_process");

// eslint-disable-next-line @typescript-eslint/no-var-requires
const LIBS = path.resolve(__dirname, "..", "..", "..", "scripts", "rollout", "lib");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const rolloutLib = require(path.join(LIBS, "rollout.cjs"));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const identity = require(path.join(LIBS, "update-identity.cjs"));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const installConfig = require(path.join(LIBS, "install-config.cjs"));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const coreRuntime = require(path.join(LIBS, "core-runtime.cjs"));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const barrierLib = require(path.join(LIBS, "worker-barrier.cjs"));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const cliArgs = require(path.join(LIBS, "cli-args.cjs"));
import { HealthController } from "../health/health.controller";
import { WorkerLock } from "../projects/infrastructure/worker-lock";
import { createFakeToolchain, safeResourceProvider } from "./testing/resource-fixtures";

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..", "..");
const CLI_PATH = path.join(REPO_ROOT, "apps", "api", "scripts", "rollout", "rollout.cjs");
const MIGRATE_SCRIPT = path.join(REPO_ROOT, "scripts", "ops", "migrate-install-config.cjs");
const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const C3 = "3".repeat(40);

type RunResult = { code: number; stdout: string; stderr: string; timedOut?: boolean };
type Call = { command: string; args: string[]; cwd?: string };

function unwrap(call: Call): { command: string; args: string[] } {
  let command = call.command;
  let args = call.args;
  while (command === "nice" || command === "ionice") {
    if (command === "nice" && args.includes("--version")) return { command: "nice", args };
    if (command === "ionice" && args[2] === "true") return { command: "ionice", args };
    command = args[2] ?? "";
    args = args.slice(3);
  }
  return { command, args };
}

describe("fase 2 - SHA exato e identidade da atualização", () => {
  it("exige SHA completo de 40 hex e normaliza para minúsculas", () => {
    expect(identity.normalizeFullSha(C2.toUpperCase())).toBe(C2);
    for (const invalid of [null, undefined, "", "abc1234", "z".repeat(40), C2.slice(0, 39)]) {
      expect(() => identity.normalizeFullSha(invalid as never)).toThrow(/SHA/);
    }
    expect(() => cliArgs.parseArgs(["--apply", "--target-sha", "abc1234"])).toThrow(/target-sha/);
    expect(() => cliArgs.parseArgs(["--apply", "--target-sha"])).toThrow(/target-sha/);
    expect(cliArgs.parseArgs(["--apply", "--target-sha", C2.toUpperCase()]).targetSha).toBe(C2);
  });

  it("verifica existência do objeto, HEAD e ancestralidade (fast-forward)", async () => {
    let head = C1;
    let exists = false;
    const run = async (command: string, args: string[]): Promise<RunResult> => {
      const gitArgs = args[0] === "-C" ? args.slice(2) : args;
      if (gitArgs[0] === "cat-file") return { code: exists ? 0 : 1, stdout: "", stderr: "" };
      if (gitArgs[0] === "rev-parse" && gitArgs[1] === "HEAD") {
        return { code: 0, stdout: `${head}\n`, stderr: "" };
      }
      if (gitArgs[0] === "merge-base") {
        return { code: head === C1 || head === C2 ? 0 : 1, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const missing = await identity.verifyCommitInRepo({ repoRoot: "/repo", targetSha: C2, run });
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe("COMMIT_NOT_FOUND");

    exists = true;
    const ok = await identity.verifyCommitInRepo({ repoRoot: "/repo", targetSha: C2, run });
    expect(ok.ok).toBe(true);

    head = C3;
    const divergent = await identity.verifyCommitInRepo({ repoRoot: "/repo", targetSha: C2, run });
    expect(divergent.ok).toBe(false);
    expect(divergent.reason).toContain("fast-forward obrigatório");
  });

  it("aplicação sem SHA aborta antes de lock, drain, backup ou Git", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase2-nosha-"));
    try {
      const calls: Call[] = [];
      const config = makeConfig(dir);
      config.targetSha = null;
      const result = await rolloutLib.executeRollout({
        config,
        run: async (command: string, args: string[] = []) => {
          calls.push({ command, args });
          return { code: 0, stdout: "", stderr: "" };
        },
      });
      expect(result.ok).toBe(false);
      expect(result.error).toContain("SHA autorizado ausente");
      expect(calls).toHaveLength(0);
      expect(fs.existsSync(String(config.lockPath))).toBe(false);
      expect(fs.existsSync(String(config.drainFilePath))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("busca o SHA exato quando o objeto ainda não existe localmente", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase2-fetch-"));
    try {
      const config = makeConfig(dir);
      const fixture = makeRunner(dir, { objectInitiallyMissing: true });
      const result = await rolloutLib.executeRollout({
        config,
        run: fixture.run,
        log: () => undefined,
        ...testOptions(),
      });
      expect(result.ok).toBe(true);
      const fetchCalls = callsAndWrapperCalls(fixture.calls).filter(
        (c) => c.command === "git" && c.args.includes("fetch"),
      );
      expect(fetchCalls.length).toBeGreaterThanOrEqual(1);
      expect(fetchCalls[0].args).toEqual([
        "-C",
        config.targetRepoRoot,
        "fetch",
        "--no-tags",
        "origin",
        C2,
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("HEAD divergente após o update bloqueia ANTES de npm/build e dispara rollback", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase2-diverge-"));
    try {
      const fixture = makeRunner(dir, { mergeLandsAt: C3 });
      const result = await rolloutLib.executeRollout({
        config: makeConfig(dir),
        run: fixture.run,
        log: () => undefined,
        ...testOptions(),
      });
      expect(result.ok).toBe(false);
      expect(result.error).toContain("HEAD divergiu do SHA autorizado");
      const calls = callsAndWrapperCalls(fixture.calls);
      expect(calls.some((c) => c.command === "npm" && c.args[0] === "ci")).toBe(false);
      expect(calls.some((c) => c.command === "git" && c.args.includes("pull"))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fetch e merge usam somente o SHA autorizado; nunca git pull de branch", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase2-exact-"));
    try {
      const config = makeConfig(dir);
      const fixture = makeRunner(dir, {});
      const result = await rolloutLib.executeRollout({
        config,
        run: fixture.run,
        log: () => undefined,
        ...testOptions(),
      });
      expect(result.ok).toBe(true);
      const calls = callsAndWrapperCalls(fixture.calls);
      expect(calls.some((c) => c.command === "git" && c.args.includes("pull"))).toBe(false);
      const merge = calls.find((c) => c.command === "git" && c.args.includes("merge"));
      expect(merge?.args).toEqual([
        "-C",
        config.targetRepoRoot,
        "merge",
        "--ff-only",
        "--no-edit",
        C2,
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CLI rejeita job antigo sem authorizedCommit antes de qualquer escrita", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase2-job-"));
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "teste@korrelo.local"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Teste"], { cwd: dir });
      fs.writeFileSync(path.join(dir, "a.txt"), "a");
      execFileSync("git", ["add", "."], { cwd: dir });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
      const home = path.join(dir, "home");
      fs.mkdirSync(home, { recursive: true });
      const jobFile = path.join(home, "job.json");
      fs.writeFileSync(jobFile, JSON.stringify({ id: "upd-old", status: "running" }));

      const result = spawnSync(
        process.execPath,
        [CLI_PATH, "--repo-root", dir, "--apply", "--target-sha", C2, "--job-file", jobFile],
        {
          encoding: "utf-8",
          env: { ...process.env, HOME: home, USERPROFILE: home, KORRELO_STATE_DIR: path.join(home, ".korrelo") },
        },
      );
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain("sem authorizedCommit");
      expect(fs.existsSync(path.join(home, ".korrelo"))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fase 2 - configuração genérica da instalação", () => {
  it("defaults distribuídos não contêm nomes comerciais nem URL específica", () => {
    for (const file of ["rollout.config.json", "rollout.config.example.json"]) {
      const raw = fs.readFileSync(path.join(LIBS, "..", file), "utf-8");
      expect(raw.toLowerCase()).not.toMatch(/mesatta|evolution|mongo|postgres|redis/);
      expect(raw.toLowerCase()).not.toContain("mesatta.com.br");
      const parsed = installConfig.validateConfig(JSON.parse(raw));
      expect(parsed.protectedContainers).toEqual([]);
      expect(parsed.healthChecks).toEqual([]);
    }
  });

  it("schema estrito valida containers, healthChecks, fases, timeouts e campos", () => {
    const valid = installConfig.validateConfig({
      version: 1,
      protectedContainers: ["app-a", "app-a", "db-b"],
      healthChecks: [
        {
          id: "public",
          url: "https://example.test/health",
          required: false,
          timeoutMs: 1500,
          phases: ["before", "after"],
        },
      ],
      pm2Apps: ["korrelo-api", "korrelo-web"],
      apiHealthUrl: "http://127.0.0.1:3001/health",
      webHealthUrl: "http://127.0.0.1:3000/",
    });
    expect(valid.protectedContainers).toEqual(["app-a", "db-b"]);
    expect(valid.healthChecks[0].required).toBe(false);

    const invalidCases = [
      { version: 1, extra: true },
      { version: 1, protectedContainers: ["bad name"] },
      { version: 1, healthChecks: [{ id: "a", url: "ftp://x" }] },
      { version: 1, healthChecks: [{ id: "a", url: "https://x", phases: ["later"] }] },
      { version: 1, healthChecks: [{ id: "a", url: "https://x", timeoutMs: 1 }] },
      { version: 1, healthChecks: [{ id: "a", url: "https://x", required: "yes" }] },
      {
        version: 1,
        healthChecks: [
          { id: "dup", url: "https://x" },
          { id: "dup", url: "https://y" },
        ],
      },
      { version: 1, healthChecks: [{ id: "a", url: "https://x", mystery: 1 }] },
      { version: 1, pm2Apps: [] },
      { projects: [{ name: "app-a" }], mystery: true },
    ];
    for (const raw of invalidCases) {
      expect(() => installConfig.validateConfig(raw)).toThrow(/configuração da instalação inválida/);
    }
  });

  it("config local explícita ausente ou inválida bloqueia; defaults só sem exigência", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase2-config-"));
    try {
      const missing = path.join(dir, "missing.json");
      expect(() =>
        installConfig.loadInstallConfig({ coreRoot: dir, env: { KORRELO_INSTALL_CONFIG: missing }, home: dir }),
      ).toThrow(/obrigatório ausente/);

      const defaults = installConfig.loadInstallConfig({ coreRoot: dir, env: {}, home: dir });
      expect(defaults.source).toBe("defaults");
      expect(defaults.config.protectedContainers).toEqual([]);

      const file = path.join(dir, "install-config.json");
      fs.writeFileSync(file, "{ nao-json");
      // No POSIX a checagem de permissão restrita vem antes do parse; o
      // arquivo de fixture precisa ter 0600 para exercitar o JSON inválido.
      if (process.platform !== "win32") fs.chmodSync(file, 0o600);
      expect(() =>
        installConfig.loadInstallConfig({ coreRoot: dir, env: { KORRELO_INSTALL_CONFIG: file }, home: dir }),
      ).toThrow(/JSON válido/);

      fs.writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          protectedContainers: ["app-a"],
          healthChecks: [],
          pm2Apps: ["korrelo-api"],
          apiHealthUrl: "http://127.0.0.1:3001/health",
          webHealthUrl: "http://127.0.0.1:3000/",
        }),
      );
      if (process.platform !== "win32") {
        fs.chmodSync(file, 0o644);
        expect(() =>
          installConfig.loadInstallConfig({ coreRoot: dir, env: { KORRELO_INSTALL_CONFIG: file }, home: dir }),
        ).toThrow(/permissão restrita/);
        fs.chmodSync(file, 0o600);
      }
      const loaded = installConfig.loadInstallConfig({
        coreRoot: dir,
        env: { KORRELO_INSTALL_CONFIG: file },
        home: dir,
      });
      expect(loaded.source).toBe("local");
      expect(loaded.config.protectedContainers).toEqual(["app-a"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("container protegido ausente bloqueia antes do backup", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase2-protected-"));
    try {
      const fixture = makeRunner(dir, { emptyDocker: true });
      const config = {
        ...makeConfig(dir),
        protectedContainers: ["app-protegido"],
        projects: [{ name: "app-protegido" }],
      };
      const result = await rolloutLib.executeRollout({
        config,
        run: fixture.run,
        log: () => undefined,
        ...testOptions(),
      });
      expect(result.ok).toBe(false);
      expect(result.error).toContain("container(s) protegido(s) ausente(s)");
      const calls = callsAndWrapperCalls(fixture.calls);
      expect(calls.some((c) => c.command === "sqlite3" && c.args.some((a) => String(a).startsWith(".backup")))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("healthchecks externos respeitam fases, obrigatoriedade, timeout e não vazam credenciais", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase2-health-"));
    try {
      const logs: string[] = [];
      const fixture = makeRunner(dir, { optionalHealthFails: true });
      const config = {
        ...makeConfig(dir),
        healthChecks: [
          {
            id: "required-ext",
            url: "https://public.example/health?token=segredo-nao-logar",
            required: true,
            timeoutMs: 1500,
            phases: ["before", "during", "after"],
          },
          {
            id: "optional-ext",
            url: "https://optional.example/health",
            required: false,
            timeoutMs: 500,
            phases: ["before", "during", "after"],
          },
        ],
      };
      const result = await rolloutLib.executeRollout({
        config,
        run: fixture.run,
        log: (line: string) => logs.push(line),
        ...testOptions(),
      });
      expect(result.ok).toBe(true);
      const stageIds = (result.stages as { id: string; status: string }[])
        .filter((s) => s.status === "ok")
        .map((s) => s.id);
      expect(stageIds).toContain("external-before");
      expect(stageIds).toContain("external-during");
      expect(stageIds).toContain("external-after");
      expect(logs.join("\n")).toContain("healthcheck externo opcional");
      expect(logs.join("\n")).not.toContain("segredo-nao-logar");

      const calls = callsAndWrapperCalls(fixture.calls);
      const reqCalls = calls.filter(
        (c) => c.command === "curl" && c.args.includes("https://public.example/health?token=segredo-nao-logar"),
      );
      expect(reqCalls.length).toBe(3);
      for (const call of reqCalls) {
        const maxIndex = call.args.indexOf("--max-time");
        expect(call.args[maxIndex + 1]).toBe("2");
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("healthcheck obrigatório falhando bloqueia na fase before sem backup/build", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase2-healthfail-"));
    try {
      const fixture = makeRunner(dir, { requiredHealthFails: true });
      const config = {
        ...makeConfig(dir),
        healthChecks: [
          {
            id: "required-ext",
            url: "https://required.example/health",
            required: true,
            timeoutMs: 1000,
            phases: ["before"],
          },
        ],
      };
      const result = await rolloutLib.executeRollout({
        config,
        run: fixture.run,
        log: () => undefined,
        ...testOptions(),
      });
      expect(result.ok).toBe(false);
      expect(result.error).toContain('healthcheck externo "required-ext"');
      const calls = callsAndWrapperCalls(fixture.calls);
      expect(calls.some((c) => c.command === "sqlite3" && c.args.some((a) => String(a).startsWith(".backup")))).toBe(false);
      expect(calls.some((c) => c.command === "npm")).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migração legada tem dry-run equivalente, aplica 0600 e não sobrescreve config diferente", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase2-migrate-"));
    try {
      const legacy = path.join(dir, "legacy.json");
      fs.writeFileSync(
        legacy,
        JSON.stringify({
          projects: [{ name: "app-a" }, { name: "app-b" }],
          pm2Apps: ["korrelo-api", "korrelo-web"],
          apiHealthUrl: "http://127.0.0.1:3001/health",
          webHealthUrl: "http://127.0.0.1:3000/",
          publicHealthUrl: "https://example.test/ready",
        }),
      );
      const target = path.join(dir, "local", "install-config.json");
      const dry = spawnSync(process.execPath, [MIGRATE_SCRIPT, "--from", legacy, "--to", target, "--dry-run"], {
        encoding: "utf-8",
      });
      expect(dry.status).toBe(0);
      const dryJson = JSON.parse(dry.stdout);
      expect(dryJson.mode).toBe("dry-run");
      expect(dryJson.config.protectedContainers).toEqual(["app-a", "app-b"]);
      expect(dryJson.config.healthChecks).toEqual([
        {
          id: "public",
          url: "https://example.test/ready",
          required: true,
          timeoutMs: 8000,
          phases: ["before", "during", "after"],
        },
      ]);
      expect(fs.existsSync(target)).toBe(false);

      const applied = spawnSync(process.execPath, [MIGRATE_SCRIPT, "--from", legacy, "--to", target, "--apply"], {
        encoding: "utf-8",
      });
      expect(applied.status).toBe(0);
      expect(JSON.parse(applied.stdout).action).toBe("created");
      expect(JSON.parse(fs.readFileSync(target, "utf-8"))).toEqual(dryJson.config);
      if (process.platform !== "win32") {
        expect(fs.statSync(target).mode & 0o777).toBe(0o600);
      }

      const again = spawnSync(process.execPath, [MIGRATE_SCRIPT, "--from", legacy, "--to", target, "--apply"], {
        encoding: "utf-8",
      });
      expect(again.status).toBe(0);
      expect(JSON.parse(again.stdout).action).toBe("unchanged");

      fs.writeFileSync(target, JSON.stringify({ ...dryJson.config, protectedContainers: ["outro"] }));
      const conflict = spawnSync(process.execPath, [MIGRATE_SCRIPT, "--from", legacy, "--to", target, "--apply"], {
        encoding: "utf-8",
      });
      expect(conflict.status).not.toBe(0);
      expect(conflict.stderr).toContain("não será sobrescrita");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fase 2 - ambiente efetivo do Core no PM2 e rollback", () => {
  function setupCoreRuntime(): {
    root: string;
    config: Record<string, unknown>;
    env: Record<string, string>;
    pm2App: Record<string, unknown>;
  } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase2-pm2-"));
    fs.mkdirSync(path.join(root, "apps", "api", "prisma"), { recursive: true });
    const db = path.join(root, "apps", "api", "prisma", "dev.db");
    fs.writeFileSync(db, Buffer.from("SQLite format 3\u0000resto", "utf-8"));
    const envPath = path.join(root, "apps", "api", ".env");
    const lockDir = path.join(root, "locks");
    const drain = path.join(root, "drains", "worker-drain");
    const stateDir = path.join(root, "state");
    fs.writeFileSync(
      envPath,
      `DATABASE_URL="file:./dev.db"\nKORRELO_LOCK_DIR="${lockDir}"\nKORRELO_DRAIN_FILE="${drain}"\nKORRELO_STATE_DIR="${stateDir}"\nJWT_SECRET="segredo-nao-exibir"\n`,
    );
    const config = {
      coreDbPath: fs.realpathSync.native(db),
      coreEnvPath: envPath,
      workerLockPath: path.join(lockDir, "deploy-worker.lock"),
      drainFilePath: drain,
      stateDir,
      pm2Apps: ["korrelo-api", "korrelo-web"],
    };
    const pm2App = {
      name: "korrelo-api",
      pm2_env: {
        status: "online",
        pm_cwd: path.join(root, "apps", "api"),
        pm_uid: 4242,
        username: "korrelo",
        env: {
          DATABASE_URL: "file:./dev.db",
          KORRELO_LOCK_DIR: lockDir,
          KORRELO_DRAIN_FILE: drain,
          KORRELO_STATE_DIR: stateDir,
        },
      },
    };
    return { root, config, env: { JWT_SECRET: "segredo-nao-exibir" }, pm2App };
  }

  it("bloqueia divergência de DATABASE_URL, lock, drain, estado, cwd, usuário e status do PM2", async () => {
    const setup = setupCoreRuntime();
    try {
      const runOk = async (): Promise<RunResult> => ({
        code: 0,
        stdout: JSON.stringify([setup.pm2App]),
        stderr: "",
      });
      const check = (run: (command: string, args: string[]) => Promise<RunResult>) =>
        coreRuntime.verifyCoreProcessEnvironment({
          coreRoot: setup.root,
          coreEnvPath: setup.config.coreEnvPath,
          config: setup.config,
          run,
          currentUid: 4242,
          currentUsername: "korrelo",
          home: path.join(setup.root, "home"),
        });

      const ok = await check(runOk);
      expect(ok.ok).toBe(true);
      expect(JSON.stringify(ok)).not.toContain("segredo-nao-exibir");

      const otherDb = path.join(setup.root, "apps", "api", "prisma", "other.db");
      fs.writeFileSync(otherDb, Buffer.from("SQLite format 3\u0000resto", "utf-8"));
      const cases: Array<[string, (env: Record<string, unknown>, app: Record<string, any>) => void]> = [
        ["DATABASE_URL", (env) => { env.DATABASE_URL = `file:${otherDb.replace(/\\/g, "/")}`; }],
        ["KORRELO_LOCK_DIR", (env) => { env.KORRELO_LOCK_DIR = path.join(setup.root, "other-locks"); }],
        ["KORRELO_DRAIN_FILE", (env) => { env.KORRELO_DRAIN_FILE = path.join(setup.root, "other-drain"); }],
        ["KORRELO_STATE_DIR", (env) => { env.KORRELO_STATE_DIR = path.join(setup.root, "other-state"); }],
        ["pm_cwd", (_env, app) => { app.pm2_env.pm_cwd = path.join(setup.root, "outro-cwd"); }],
        ["usuario", (_env, app) => { app.pm2_env.pm_uid = 999; }],
        ["status_pm2", (_env, app) => { app.pm2_env.status = "stopped"; }],
      ];
      for (const [field, mutate] of cases) {
        const app = JSON.parse(JSON.stringify(setup.pm2App));
        mutate(app.pm2_env.env, app);
        const result = await check(async () => ({ code: 0, stdout: JSON.stringify([app]), stderr: "" }));
        expect(result.ok).toBe(false);
        expect(result.mismatches).toContain(field);
        expect(JSON.stringify(result)).not.toContain("segredo-nao-exibir");
      }

      const noPm2 = await check(async () => ({ code: 1, stdout: "", stderr: "pm2 off" }));
      expect(noPm2.ok).toBe(false);
      const absentApp = await check(async () => ({
        code: 0,
        stdout: JSON.stringify([{ name: "outro", pm2_env: { status: "online" } }]),
        stderr: "",
      }));
      expect(absentApp.ok).toBe(false);
    } finally {
      fs.rmSync(setup.root, { recursive: true, force: true });
    }
  });

  it("rollback preserva backup, drain e config local; não restaura SQLite automaticamente", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase2-rb-"));
    try {
      const localConfig = path.join(dir, "install-config.json");
      const configContent = '{"version":1,"protectedContainers":[]}\n';
      fs.writeFileSync(localConfig, configContent);
      const fixture = makeRunner(dir, { healthFails: true });
      const result = await rolloutLib.executeRollout({
        config: {
          ...makeConfig(dir),
          installConfig: { source: "local", configPath: localConfig, exists: true },
        },
        run: fixture.run,
        log: () => undefined,
        ...testOptions(),
      });
      expect(result.ok).toBe(false);
      // O backup criado antes da migration permanece no disco.
      expect(result.state.backupPath).toBeTruthy();
      expect(fs.existsSync(result.state.backupPath)).toBe(true);
      // Sem restauração automática de SQLite (apenas backup/consulta).
      const calls = callsAndWrapperCalls(fixture.calls);
      const sqlite = calls.filter((c) => c.command === "sqlite3");
      expect(sqlite.some((c) => /restore|\.read/i.test(c.args.join(" ")))).toBe(false);
      // Config particular não é tocada pelo update nem pelo rollback.
      expect(fs.readFileSync(localConfig, "utf-8")).toBe(configContent);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recuperação adiada por recurso mantém o drain e o backup (sem auto restore de SQLite)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase2-deferred-"));
    try {
      const config = makeConfig(dir);
      const fixture = makeRunner(dir, { healthFails: true });
      const ok = {
        memAvailableMb: 2305,
        memTotalMb: 3915,
        swapUsedMb: 120,
        swapTotalMb: 2047,
        load1: 0.32,
        load5: 0.3,
        load15: 0.2,
        diskAvailableGb: 26.9,
        diskTotalGb: 40,
        measurable: true,
      };
      let reads = 0;
      const readResources = async () => {
        reads += 1;
        return reads <= 5 ? ok : { ...ok, memAvailableMb: 250 };
      };
      const result = await rolloutLib.executeRollout({
        config,
        run: fixture.run,
        log: () => undefined,
        readResources,
        resourceProvider: safeResourceProvider(),
        sleep: async () => undefined,
        waitConfig: { intervalSec: 1, timeoutSec: 1 },
        healthConfig: { timeoutSec: 1, intervalSec: 1, initialDelaySec: 0 },
      });
      expect(result.ok).toBe(false);
      expect(result.state.rollback?.deferred).toBe(true);
      expect(result.state.rollback?.status).toBe("RECOVERY_REQUIRED");
      expect(result.state.recoveryRequired).toBe(true);
      // Drain permanece bloqueando deploys até liberação explícita.
      expect(fs.existsSync(String(config.drainFilePath))).toBe(true);
      // Backup pré-update preservado.
      expect(fs.existsSync(String(result.state.backupPath))).toBe(true);
      // Nenhum restore automático de SQLite.
      const calls = callsAndWrapperCalls(fixture.calls);
      expect(
        calls
          .filter((c) => c.command === "sqlite3")
          .some((c) => /restore|\.read/i.test(c.args.join(" "))),
      ).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("barreira ativa não bloqueia health nem trava WorkerLock; liberar permite adquirir", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase2-barrier-"));
    const previous = process.env.KORRELO_LOCK_DIR;
    try {
      const lockDir = path.join(dir, "locks");
      process.env.KORRELO_LOCK_DIR = lockDir;
      const barrier = await barrierLib.acquireWorkerBarrier({
        lockPath: path.join(lockDir, "deploy-worker.lock"),
        timeoutMs: 100,
        retryMs: 10,
      });
      expect(barrier.ok).toBe(true);
      const lock = new WorkerLock();
      const started = Date.now();
      await expect(lock.acquire()).resolves.toBe(false);
      expect(Date.now() - started).toBeLessThan(500);
      // HealthController é independente de WorkerLock/barreira.
      expect(new HealthController().check().status).toBe("ok");
      expect(barrier.release()).toBe(true);
      await expect(lock.acquire()).resolves.toBe(true);
      await lock.release();
    } finally {
      if (previous === undefined) delete process.env.KORRELO_LOCK_DIR;
      else process.env.KORRELO_LOCK_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function makeConfig(dir: string): Record<string, unknown> {
  const repoRoot = path.join(dir, "repo");
  const db = path.join(repoRoot, "apps", "api", "prisma", "dev.db");
  fs.mkdirSync(path.dirname(db), { recursive: true });
  fs.writeFileSync(db, "sqlite");
  fs.writeFileSync(path.join(repoRoot, "apps", "api", ".env"), "JWT_SECRET=x");
  fs.writeFileSync(path.join(repoRoot, "package-lock.json"), '{ "lockfileVersion": 3 }\n');
  fs.mkdirSync(path.join(repoRoot, "apps", "api", "dist"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, "apps", "api", "dist", "main.js"), "// artefato\n");
  fs.mkdirSync(path.join(repoRoot, "apps", "web", "scripts"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, "apps", "web", "scripts", "copy-standalone-assets.js"),
    "",
  );
  createFakeToolchain(repoRoot);
  return {
    repoRoot,
    executorRoot: repoRoot,
    targetRepoRoot: repoRoot,
    coreDbPath: db,
    coreEnvPath: path.join(repoRoot, "apps", "api", ".env"),
    coreBackupDir: path.join(dir, "backups"),
    artifactBackupDir: path.join(dir, "artifacts"),
    protectedContainers: [],
    projects: [],
    healthChecks: [],
    pm2Apps: ["korrelo-api", "korrelo-web"],
    apiHealthUrl: "http://127.0.0.1:3001/health",
    webHealthUrl: "http://127.0.0.1:3000/",
    targetSha: C2,
    lockPath: path.join(dir, "self-update.lock"),
    workerLockPath: path.join(dir, "deploy-worker.lock"),
    drainFilePath: path.join(dir, "worker-drain"),
    statusDir: path.join(dir, "rollouts"),
  };
}

function testOptions() {
  return {
    resourceProvider: safeResourceProvider(),
    sleep: async () => undefined,
    waitConfig: { intervalSec: 1, timeoutSec: 2 },
    healthConfig: { timeoutSec: 2, intervalSec: 1, initialDelaySec: 0 },
  };
}

function callsAndWrapperCalls(calls: Call[]): Call[] {
  return calls.map((call) => ({ ...call, ...unwrap(call) }));
}

function makeRunner(
  dir: string,
  options: {
    objectInitiallyMissing?: boolean;
    mergeLandsAt?: string;
    emptyDocker?: boolean;
    optionalHealthFails?: boolean;
    requiredHealthFails?: boolean;
    healthFails?: boolean;
  },
): { run: (command: string, args?: string[], opts?: { cwd?: string }) => Promise<RunResult>; calls: Call[] } {
  const calls: Call[] = [];
  let head = C1;
  let objectAvailable = options.objectInitiallyMissing !== true;
  let pm2Restarts = 0;

  const run = async (
    command: string,
    args: string[] = [],
    opts: { cwd?: string } = {},
  ): Promise<RunResult> => {
    calls.push({ command, args, cwd: opts.cwd });
    if (command === "nice") {
      if (args.includes("--version")) return { code: 0, stdout: "nice", stderr: "" };
    }
    if (command === "ionice" && args[2] === "true") return { code: 0, stdout: "", stderr: "" };
    const real = unwrap({ command, args });

    if (real.command === "git") {
      const gitArgs = real.args[0] === "-C" ? real.args.slice(2) : real.args;
      if (gitArgs[0] === "status") {
        return { code: 0, stdout: "", stderr: "" };
      }
      if (gitArgs[0] === "rev-parse" && gitArgs[1] === "--is-inside-work-tree") {
        return { code: 0, stdout: "true\n", stderr: "" };
      }
      if (gitArgs[0] === "branch" && gitArgs[1] === "--show-current") {
        return { code: 0, stdout: "main\n", stderr: "" };
      }
      if (gitArgs[0] === "rev-parse" && gitArgs[1] === "--abbrev-ref") {
        return { code: 0, stdout: "main\n", stderr: "" };
      }
      if (gitArgs[0] === "cat-file") {
        return { code: objectAvailable ? 0 : 1, stdout: "", stderr: "" };
      }
      if (gitArgs[0] === "fetch") {
        objectAvailable = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (gitArgs[0] === "merge") {
        head = options.mergeLandsAt ?? gitArgs[gitArgs.length - 1] ?? head;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (gitArgs[0] === "reset") {
        head = gitArgs[gitArgs.length - 1] ?? head;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (gitArgs[0] === "rev-parse" && gitArgs[1] === "--verify") {
        return { code: 0, stdout: `${C2}\n`, stderr: "" };
      }
      if (gitArgs[0] === "rev-parse") return { code: 0, stdout: `${head}\n`, stderr: "" };
      if (gitArgs[0] === "remote") return { code: 0, stdout: "https://example.test/repo.git\n", stderr: "" };
      if (gitArgs[0] === "merge-base") return { code: 0, stdout: "", stderr: "" };
      if (gitArgs[0] === "diff") return { code: 0, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    }

    if (real.command === "sqlite3") {
      const sql = String(real.args.find((a) => String(a).includes("DeployJob")) ?? real.args[1] ?? "");
      if (sql.startsWith(".backup")) {
        const dest = /'([^']+)'/.exec(sql)?.[1];
        if (dest) fs.writeFileSync(dest, "backup");
        return { code: 0, stdout: "", stderr: "" };
      }
      if (sql.startsWith("PRAGMA integrity_check")) return { code: 0, stdout: "ok\n", stderr: "" };
      if (sql.includes("DeployJob")) {
        const dbArg = real.args.find((a) => String(a).endsWith(".db")) ?? "db";
        return { code: 0, stdout: `0|${dbArg}\n`, stderr: "" };
      }
      return { code: 0, stdout: "1\n", stderr: "" };
    }

    if (real.command === "docker") {
      if (real.args[0] === "ps") {
        if (options.emptyDocker) return { code: 0, stdout: "", stderr: "" };
        return { code: 0, stdout: "app-a\n", stderr: "" };
      }
      if (real.args[0] === "inspect") {
        if (options.emptyDocker) return { code: 1, stdout: "", stderr: "No such object" };
        const name = String(real.args[real.args.length - 1]);
        return {
          code: 0,
          stdout: JSON.stringify({
            Name: `/${name}`,
            Id: "3f1c9a2b7d4e5f60718293a4b5c6d7e8f9012345678abcdef0123456789abcdef",
            Config: { Image: "app:1" },
            HostConfig: {
              Memory: 1024 * 1024 * 1024,
              MemorySwap: 2048 * 1024 * 1024,
              RestartPolicy: { Name: "unless-stopped" },
            },
            NetworkSettings: { Networks: { net: {} }, Ports: {} },
            Mounts: [],
            RestartCount: 0,
            State: { Status: "running", Running: true, StartedAt: "2026-01-01T00:00:00Z" },
          }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    }

    if (real.command === "npm") {
      return { code: 0, stdout: "", stderr: "" };
    }
    if (real.command === "npx") return { code: 0, stdout: "", stderr: "" };
    if (real.command === "chmod") return { code: 0, stdout: "", stderr: "" };

    if (real.command === "curl") {
      const url = String(real.args[real.args.length - 1] ?? "");
      if (options.requiredHealthFails && url.includes("required.example")) {
        return { code: 7, stdout: "", stderr: "falhou" };
      }
      if (options.optionalHealthFails && url.includes("optional.example")) {
        return { code: 7, stdout: "", stderr: "falhou" };
      }
      if (options.healthFails && url.includes("3001") && pm2Restarts < 2) {
        return { code: 7, stdout: "", stderr: "falhou" };
      }
      return { code: 0, stdout: "ok", stderr: "" };
    }

    if (real.command === "pm2") {
      if (real.args[0] === "restart") pm2Restarts += 1;
      return { code: 0, stdout: "", stderr: "" };
    }

    if (String(real.args[0] ?? "").includes("copy-standalone-assets.js")) {
      return { code: 0, stdout: "", stderr: "" };
    }
    if (real.command === "df" || real.command === "free") return { code: 0, stdout: "", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };

  return { run, calls };
}
