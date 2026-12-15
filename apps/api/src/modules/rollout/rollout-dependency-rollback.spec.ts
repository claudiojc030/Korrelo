/**
 * Fase 4: rollback consistente quando package.json/package-lock.json mudam.
 * O snapshot de dependências preserva node_modules/Next standalone por
 * rename; a recuperação não recompila sob pressão e não roda npm ci
 * automaticamente com node_modules incompatível.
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
const rolloutLib = require(path.join(LIBS, "rollout.cjs"));

import { createFakeToolchain, safeResourceProvider } from "./testing/resource-fixtures";

const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const OK_RESOURCES = {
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
const LOW_RESOURCES = { ...OK_RESOURCES, memAvailableMb: 250 };

type RunResult = { code: number; stdout: string; stderr: string; timedOut?: boolean };
type Call = { command: string; args: string[]; cwd?: string };

function unwrap(call: Call): Call {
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

describe("rollout - recuperação após mudança de lockfile", () => {
  let tmpDir: string;
  let repoRoot: string;
  let calls: Call[];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-dep-rollback-"));
    repoRoot = path.join(tmpDir, "repo");
    calls = [];
    fs.mkdirSync(path.join(repoRoot, "apps", "api", "prisma"), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, "apps", "api", "dist"), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, "packages", "shared-types", "dist"), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, "apps", "web", ".next", "server"), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, "apps", "web", "scripts"), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, "node_modules", "old-dep"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, "node_modules", "old-dep", "marker.txt"), "old-node-modules");
    fs.writeFileSync(path.join(repoRoot, "apps", "web", ".next", "server", "marker.txt"), "old-next");
    fs.writeFileSync(path.join(repoRoot, "apps", "api", "dist", "marker.txt"), "old-api-dist");
    fs.writeFileSync(path.join(repoRoot, "packages", "shared-types", "dist", "marker.txt"), "old-shared-dist");
    fs.writeFileSync(path.join(repoRoot, "package-lock.json"), '{ "lockfileVersion": 3, "old": true }\n');
    fs.writeFileSync(path.join(repoRoot, "package.json"), '{ "name": "korrelo", "old": true }\n');
    fs.writeFileSync(path.join(repoRoot, "apps", "api", ".env"), "JWT_SECRET=x\n");
    fs.writeFileSync(path.join(repoRoot, "apps", "api", "prisma", "dev.db"), "sqlite");
    fs.writeFileSync(path.join(repoRoot, "apps", "web", "scripts", "copy-standalone-assets.js"), "");
    createFakeToolchain(repoRoot);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeConfig() {
    return {
      repoRoot,
      executorRoot: repoRoot,
      targetRepoRoot: repoRoot,
      coreDbPath: path.join(repoRoot, "apps", "api", "prisma", "dev.db"),
      coreEnvPath: path.join(repoRoot, "apps", "api", ".env"),
      coreBackupDir: path.join(tmpDir, "backups"),
      artifactBackupDir: path.join(tmpDir, "artifacts"),
      protectedContainers: [],
      projects: [],
      healthChecks: [],
      pm2Apps: ["korrelo-api", "korrelo-web"],
      apiHealthUrl: "http://127.0.0.1:3001/health",
      webHealthUrl: "http://127.0.0.1:3000/",
      targetSha: C2,
      lockPath: path.join(tmpDir, "self-update.lock"),
      workerLockPath: path.join(tmpDir, "deploy-worker.lock"),
      drainFilePath: path.join(tmpDir, "worker-drain"),
      statusDir: path.join(tmpDir, "rollouts"),
    };
  }

  function makeRunner(options: {
    buildFails?: boolean;
    healthFails?: boolean;
    webHealthFails?: boolean;
    dbIntegrityFails?: boolean;
    projectMutatesOnRollback?: boolean;
    deleteDependencySnapshotOnInstall?: boolean;
  } = {}) {
    let head = C1;
    let pm2Restarts = 0;
    let backupDone = false;
    let backupPath: string | null = null;
    const observed = { buildInfoAtApiBuild: [] as boolean[] };
    const run = async (command: string, args: string[] = [], opts: { cwd?: string } = {}): Promise<RunResult> => {
      const rawCall = { command, args, cwd: opts.cwd };
      calls.push(rawCall);
      if (command === "nice" && args.includes("--version")) return { code: 0, stdout: "nice", stderr: "" };
      if (command === "ionice" && args[2] === "true") return { code: 0, stdout: "", stderr: "" };
      const real = unwrap(rawCall);

      if (real.command === "git") {
        const gitArgs = real.args[0] === "-C" ? real.args.slice(2) : real.args;
        if (gitArgs[0] === "status") return { code: 0, stdout: "", stderr: "" };
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "--is-inside-work-tree") return { code: 0, stdout: "true\n", stderr: "" };
        if (gitArgs[0] === "branch" && gitArgs[1] === "--show-current") return { code: 0, stdout: "main\n", stderr: "" };
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "--abbrev-ref") return { code: 0, stdout: "main\n", stderr: "" };
        if (gitArgs[0] === "cat-file") return { code: 0, stdout: "", stderr: "" };
        if (gitArgs[0] === "merge-base") return { code: 0, stdout: "", stderr: "" };
        if (gitArgs[0] === "fetch") return { code: 0, stdout: "", stderr: "" };
        if (gitArgs[0] === "merge") {
          head = gitArgs[gitArgs.length - 1] ?? head;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (gitArgs[0] === "reset") {
          head = gitArgs[gitArgs.length - 1] ?? head;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (gitArgs[0] === "diff" && gitArgs.includes("--name-only")) {
          return { code: 0, stdout: "package-lock.json\n", stderr: "" };
        }
        if (gitArgs[0] === "rev-parse") return { code: 0, stdout: `${head}\n`, stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      }

      if (real.command === "sqlite3") {
        const sql = String(real.args.find((a) => String(a).includes("DeployJob")) ?? real.args[1] ?? "");
        if (sql.startsWith(".backup")) {
          backupDone = true;
          const dest = /'([^']+)'/.exec(sql)?.[1];
          if (dest) {
            backupPath = dest;
            fs.writeFileSync(dest, "backup");
          }
          return { code: 0, stdout: "", stderr: "" };
        }
        if (sql.startsWith("PRAGMA integrity_check")) {
          const target = String(real.args[0] ?? "");
          const fails = options.dbIntegrityFails && backupDone && target !== backupPath;
          return {
            code: 0,
            stdout: fails ? "database disk image is malformed\n" : "ok\n",
            stderr: "",
          };
        }
        const dbArg = real.args.find((a) => String(a).endsWith(".db")) ?? "db";
        return { code: 0, stdout: `0|${dbArg}\n`, stderr: "" };
      }

      if (real.command === "npm") {
        if (real.args[0] === "ci") {
          createFakeToolchain(repoRoot);
          fs.mkdirSync(path.join(repoRoot, "node_modules", "new-dep"), { recursive: true });
          fs.writeFileSync(path.join(repoRoot, "node_modules", "new-dep", "marker.txt"), "new-node-modules");
          if (options.deleteDependencySnapshotOnInstall) {
            const backupDir = path.join(tmpDir, "artifacts");
            if (fs.existsSync(backupDir)) {
              for (const entry of fs.readdirSync(backupDir)) {
                if (entry.startsWith("deps-")) fs.rmSync(path.join(backupDir, entry), { recursive: true, force: true });
              }
            }
          }
          return { code: 0, stdout: "", stderr: "" };
        }
        if (real.args[0] === "run" && real.args[1] === "build") {
          const workspace = String(real.args[2] ?? "");
          if (options.buildFails && workspace.includes("shared-types")) {
            return { code: 1, stdout: "", stderr: "build falhou" };
          }
          if (workspace.includes("apps/api")) {
            observed.buildInfoAtApiBuild.push(fs.existsSync(path.join(repoRoot, "apps", "api", "tsconfig.tsbuildinfo")));
            fs.writeFileSync(path.join(repoRoot, "apps", "api", "dist", "marker.txt"), "new-api-dist");
          }
          if (workspace.includes("packages/shared-types")) {
            fs.writeFileSync(path.join(repoRoot, "packages", "shared-types", "dist", "marker.txt"), "new-shared-dist");
          }
          if (workspace.includes("apps/web")) {
            fs.mkdirSync(path.join(repoRoot, "apps", "web", ".next", "server"), { recursive: true });
            fs.writeFileSync(path.join(repoRoot, "apps", "web", ".next", "server", "marker.txt"), "new-next");
          }
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      }

      if (real.command === "npx") return { code: 0, stdout: "", stderr: "" };
      if (real.command === "chmod") return { code: 0, stdout: "", stderr: "" };
      if (real.command === "docker") {
        if (real.args[0] === "ps") {
          return { code: 0, stdout: options.projectMutatesOnRollback ? "app-lab\n" : "", stderr: "" };
        }
        if (real.args[0] === "inspect" && options.projectMutatesOnRollback) {
          return {
            code: 0,
            stdout: JSON.stringify({
              Name: "/app-lab",
              Id: pm2Restarts >= 1 ? "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" : "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              Config: { Image: "app:old" },
              HostConfig: { Memory: 1073741824, MemorySwap: 0, RestartPolicy: { Name: "unless-stopped" } },
              NetworkSettings: { Networks: { default: {} }, Ports: {} },
              Mounts: [],
              RestartCount: 0,
              State: { Status: "running", Running: true, StartedAt: "2026-01-01T00:00:00Z" },
            }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      }
      if (real.command === "curl") {
        const url = String(real.args[real.args.length - 1] ?? "");
        if (options.webHealthFails && url.includes("3000")) {
          return { code: 7, stdout: "", stderr: "web health falhou" };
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
      return { code: 0, stdout: "", stderr: "" };
    };
    return { run, calls, observed };
  }

  function runRollout(run: any, extra: Record<string, unknown> = {}) {
    return rolloutLib.executeRollout({
      config: makeConfig(),
      run,
      log: () => undefined,
      resourceProvider: safeResourceProvider(),
      sleep: async () => undefined,
      waitConfig: { intervalSec: 1, timeoutSec: 1 },
      healthConfig: { timeoutSec: 1, intervalSec: 1, initialDelaySec: 0 },
      ...extra,
    });
  }

  it("sucesso com lockfile alterado troca dependências e limpa o snapshot antigo", async () => {
    const fixture = makeRunner();
    const result = await runRollout(fixture.run);

    expect(result.ok).toBe(true);
    expect(result.state.dependencyChanged).toBe(true);
    expect(result.state.dependencySnapshot?.cleaned).toBe(true);
    expect(fs.readFileSync(path.join(repoRoot, "node_modules", "new-dep", "marker.txt"), "utf-8")).toBe("new-node-modules");
    expect(fs.readFileSync(path.join(repoRoot, "apps", "web", ".next", "server", "marker.txt"), "utf-8")).toBe("new-next");
    const backupDir = path.join(tmpDir, "artifacts");
    expect(fs.readdirSync(backupDir).filter((name: string) => name.startsWith("deps-"))).toHaveLength(0);
  });

  it("limpa tsbuildinfo incremental obsoleto antes do build (nao pula emissao com dist antigo)", async () => {
    fs.writeFileSync(path.join(repoRoot, "apps", "api", "tsconfig.tsbuildinfo"), "cache-do-candidato-reprovado");
    const fixture = makeRunner();
    const result = await runRollout(fixture.run);

    expect(result.ok).toBe(true);
    expect(fixture.observed.buildInfoAtApiBuild).toEqual([false]);
    expect(fs.existsSync(path.join(repoRoot, "apps", "api", "tsconfig.tsbuildinfo"))).toBe(false);
  });

  it("rollback remove tsbuildinfo incremental deixado pelo candidato reprovado", async () => {
    fs.writeFileSync(path.join(repoRoot, "apps", "api", "tsconfig.tsbuildinfo"), "cache-do-candidato-reprovado");
    const fixture = makeRunner({ buildFails: true });
    const result = await runRollout(fixture.run);

    expect(result.ok).toBe(false);
    expect(result.rollback?.ok).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, "apps", "api", "tsconfig.tsbuildinfo"))).toBe(false);
  });

  it("falha de build restaura node_modules, Next standalone, artefatos e Git antigos sem rebuild", async () => {
    const fixture = makeRunner({ buildFails: true });
    const result = await runRollout(fixture.run);

    expect(result.ok).toBe(false);
    expect(result.rollback?.ok).toBe(true);
    expect(result.rollback?.dependencyRestorePath).toBe(true);
    expect(fs.readFileSync(path.join(repoRoot, "node_modules", "old-dep", "marker.txt"), "utf-8")).toBe("old-node-modules");
    expect(fs.existsSync(path.join(repoRoot, "node_modules", "new-dep"))).toBe(false);
    expect(fs.readFileSync(path.join(repoRoot, "apps", "web", ".next", "server", "marker.txt"), "utf-8")).toBe("old-next");
    expect(fs.readFileSync(path.join(repoRoot, "apps", "api", "dist", "marker.txt"), "utf-8")).toBe("old-api-dist");
    expect(result.state.previousCommit).toBe(C1);
    const builds = fixture.calls.map((c) => unwrap(c)).filter((c) => c.command === "npm" && c.args[0] === "run");
    // Apenas o build do rollout (que falhou); nenhum rebuild no rollback.
    expect(builds).toHaveLength(1);
    expect(fs.existsSync(makeConfig().drainFilePath)).toBe(false);
    expect(fs.existsSync(result.state.backupPath)).toBe(true);
  });

  it("falha de health após restart também restaura dependências antigas sem rebuild", async () => {
    const fixture = makeRunner({ healthFails: true });
    const result = await runRollout(fixture.run);

    expect(result.ok).toBe(false);
    expect(result.rollback?.ok).toBe(true);
    expect(result.rollback?.dependencyRestorePath).toBe(true);
    expect(fs.readFileSync(path.join(repoRoot, "node_modules", "old-dep", "marker.txt"), "utf-8")).toBe("old-node-modules");
    expect(fs.readFileSync(path.join(repoRoot, "apps", "web", ".next", "server", "marker.txt"), "utf-8")).toBe("old-next");
    expect(fs.readFileSync(path.join(repoRoot, "apps", "api", "dist", "marker.txt"), "utf-8")).toBe("old-api-dist");
    const builds = fixture.calls.map((c) => unwrap(c)).filter((c) => c.command === "npm" && c.args[0] === "run");
    expect(builds).toHaveLength(3); // 3 builds do rollout; rollback não recompila
  });

  it("pressão de recursos durante a recuperação com snapshot não inicia rebuild pesado", async () => {
    const fixture = makeRunner();
    let reads = 0;
    const readResources = async () => {
      reads += 1;
      return reads <= 1 ? OK_RESOURCES : LOW_RESOURCES;
    };
    const result = await runRollout(fixture.run, { readResources });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Rollout adiado");
    expect(result.rollback?.ok).toBe(true);
    expect(result.rollback?.dependencyRestorePath).toBe(true);
    expect(fs.readFileSync(path.join(repoRoot, "node_modules", "old-dep", "marker.txt"), "utf-8")).toBe("old-node-modules");
    expect(
      fixture.calls
        .map((c) => unwrap(c))
        .filter((c) => c.command === "npm" && c.args[0] === "run"),
    ).toHaveLength(0);
    expect(fs.existsSync(makeConfig().drainFilePath)).toBe(false);
  });

  it("snapshot ausente/falho mantém drain, backups, recovery_required e procedimento manual sem npm ci automático", async () => {
    const fixture = makeRunner({ buildFails: true, deleteDependencySnapshotOnInstall: true });
    const result = await runRollout(fixture.run);

    expect(result.ok).toBe(false);
    expect(result.rollback?.ok).toBe(false);
    expect(result.rollback?.status).toBe("RECOVERY_REQUIRED");
    expect(result.state.recoveryRequired).toBe(true);
    expect(result.state.manualRecovery).toEqual(expect.arrayContaining([expect.stringContaining("npm ci --include=dev")]));
    expect(fs.existsSync(makeConfig().drainFilePath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(makeConfig().drainFilePath, "utf-8"))).toMatchObject({
      persistent: true,
      recoveryRequired: true,
    });
    expect(fs.existsSync(result.state.backupPath)).toBe(true);
    const npmCiCalls = fixture.calls
      .map((c) => unwrap(c))
      .filter((c) => c.command === "npm" && c.args[0] === "ci");
    expect(npmCiCalls).toHaveLength(1);
    const builds = fixture.calls
      .map((c) => unwrap(c))
      .filter((c) => c.command === "npm" && c.args[0] === "run");
    expect(builds).toHaveLength(1);
  });

  it("rollback com web não saudável NÃO confirma recuperação e mantém o drain", async () => {
    const fixture = makeRunner({ buildFails: true, webHealthFails: true });
    const result = await runRollout(fixture.run);

    expect(result.ok).toBe(false);
    expect(result.rollback?.ok).toBe(false);
    expect(result.rollback?.status).toBe("RECOVERY_REQUIRED");
    expect(result.rollback?.reason).toContain("health do web");
    expect(result.state.recoveryRequired).toBe(true);
    expect(fs.existsSync(makeConfig().drainFilePath)).toBe(true);
    // Dependências antigas foram restauradas mesmo com o health falhando no fim.
    expect(fs.readFileSync(path.join(repoRoot, "node_modules", "old-dep", "marker.txt"), "utf-8")).toBe("old-node-modules");
  });

  it("rollback com integridade do SQLite não confirmada mantém o drain", async () => {
    const fixture = makeRunner({ buildFails: true, dbIntegrityFails: true });
    const result = await runRollout(fixture.run);

    expect(result.ok).toBe(false);
    expect(result.rollback?.ok).toBe(false);
    expect(result.rollback?.status).toBe("RECOVERY_REQUIRED");
    expect(result.rollback?.reason).toContain("integridade do banco do Core");
    expect(fs.existsSync(makeConfig().drainFilePath)).toBe(true);
  });

  it("divergência de container de projeto após rollback mantém o drain", async () => {
    const fixture = makeRunner({ buildFails: true, projectMutatesOnRollback: true });
    const result = await runRollout(fixture.run, {
      config: {
        ...makeConfig(),
        projects: [{ name: "app-lab" }],
        protectedContainers: ["app-lab"],
      },
    });

    expect(result.ok).toBe(false);
    expect(result.rollback?.ok).toBe(false);
    expect(result.rollback?.status).toBe("RECOVERY_REQUIRED");
    expect(result.rollback?.reason).toContain("DIVERGÊNCIA CRÍTICA");
    expect(result.state.projectIntegrityCheck).toBe("DIVERGENTE");
    expect(fs.existsSync(makeConfig().drainFilePath)).toBe(true);
  });
});
