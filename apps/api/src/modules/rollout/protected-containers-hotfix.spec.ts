import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { safeResourceProvider } from "./testing/resource-fixtures";

/**
 * Hotfix Fase 6.2: protectedContainers são nomes EXATOS de containers, não
 * nomes de projetos Compose. Topologia genérica de laboratório:
 *   Projeto A: app "project-a" + MongoDB "project-a-mongo-1"
 *   Projeto B: app "project-b" + PostgreSQL "project-b-postgres-1" +
 *              Redis "project-b-redis-1"
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const LIBS = path.resolve(__dirname, "..", "..", "..", "scripts", "rollout", "lib");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const rolloutLib = require(path.join(LIBS, "rollout.cjs"));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const snapshotLib = require(path.join(LIBS, "project-snapshot.cjs"));

type RunResult = { code: number; stdout: string; stderr: string; timedOut?: boolean };
type TestContainer = {
  name: string;
  id: string;
  image: string;
  startedAt: string;
  restartCount: number;
  memoryMb: number;
  swapMb: number;
  health?: string;
};

const C2 = "af1205af4c227b07e0c2c7c99858040f6171244a";
const A_APP = "project-a";
const A_MONGO = "project-a-mongo-1";
const B_APP = "project-b";
const B_POSTGRES = "project-b-postgres-1";
const B_REDIS = "project-b-redis-1";
const PROTECTED = [A_APP, A_MONGO, B_APP, B_POSTGRES, B_REDIS];

function baseContainers(): TestContainer[] {
  return [
    { name: A_APP, id: "id-a-app-0001", image: "app-a:1", startedAt: "2026-12-15T10:00:00Z", restartCount: 0, memoryMb: 512, swapMb: 1024 },
    { name: A_MONGO, id: "id-a-mongo-0002", image: "mongo:7", startedAt: "2026-12-15T10:00:01Z", restartCount: 0, memoryMb: 384, swapMb: 768 },
    { name: B_APP, id: "id-b-app-0003", image: "app-b:1", startedAt: "2026-12-15T10:00:02Z", restartCount: 0, memoryMb: 512, swapMb: 1024 },
    { name: B_POSTGRES, id: "id-b-pg-0004", image: "postgres:16-alpine", startedAt: "2026-12-15T10:00:03Z", restartCount: 0, memoryMb: 256, swapMb: 512, health: "healthy" },
    { name: B_REDIS, id: "id-b-redis-0005", image: "redis:7-alpine", startedAt: "2026-12-15T10:00:04Z", restartCount: 0, memoryMb: 128, swapMb: 256 },
  ];
}

function inspectPayload(container: TestContainer, nameOverride?: string): string {
  const name = nameOverride ?? container.name;
  return JSON.stringify({
    Name: `/${name}`,
    Id: container.id,
    Config: { Image: container.image },
    HostConfig: {
      Memory: container.memoryMb * 1024 * 1024,
      MemorySwap: container.swapMb * 1024 * 1024,
      RestartPolicy: { Name: "unless-stopped" },
    },
    NetworkSettings: {
      Networks: { "korrelo-shared": {} },
      Ports: container.name === A_APP ? { "3002/tcp": [{}] } : {},
    },
    Mounts: [
      { Type: "volume", Name: `${container.name}-data`, Source: "/var/lib/docker/volumes/x", Destination: "/data" },
    ],
    RestartCount: container.restartCount,
    State: {
      Status: "running",
      Running: true,
      StartedAt: container.startedAt,
      ...(container.health ? { Health: { Status: container.health } } : {}),
    },
  });
}

function makeRunner(
  containers: TestContainer[],
  options: {
    dockerPsFails?: boolean;
    dockerInspectFails?: boolean;
    incompleteInspectFor?: string;
    ambiguousNameFor?: string;
    badJsonFor?: string;
  } = {},
) {
  const calls: { command: string; args: string[] }[] = [];
  const run = async (command: string, args: string[] = []): Promise<RunResult> => {
    calls.push({ command, args });

    if (command === "git") {
      const gitArgs = args[0] === "-C" ? args.slice(2) : args;
      if (gitArgs[0] === "status") return { code: 0, stdout: "", stderr: "" };
      if (gitArgs[0] === "rev-parse" && gitArgs[1] === "--abbrev-ref") return { code: 0, stdout: "main\n", stderr: "" };
      if (gitArgs[0] === "rev-parse" && gitArgs[1] === "--verify") return { code: 0, stdout: "af1205a\n", stderr: "" };
      if (gitArgs[0] === "rev-parse") return { code: 0, stdout: "af1205af4c227b07e0c2c7c99858040f6171244a\n", stderr: "" };
      if (gitArgs[0] === "remote") return { code: 0, stdout: "https://github.com/claudiojc030/Korrelo.git\n", stderr: "" };
      if (gitArgs[0] === "merge-base") return { code: 0, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    }

    if (command === "sqlite3") {
      const sql = String(args.find((arg) => String(arg).includes("DeployJob")) ?? "");
      if (sql) {
        const dbArg = args.find((arg) => String(arg).endsWith(".db")) ?? "db";
        return { code: 0, stdout: `0|${dbArg}\n`, stderr: "" };
      }
      return { code: 0, stdout: "1\n", stderr: "" };
    }

    if (command === "df") return { code: 0, stdout: "Filesystem Size Used Avail Use%\n/dev/sda1 48G 20G 28G 42% /\n", stderr: "" };
    if (command === "free") return { code: 0, stdout: "Mem: total used free\n", stderr: "" };
    if (command === "pm2") {
      return {
        code: 0,
        stdout: JSON.stringify([
          { name: "korrelo-api", pm2_env: { status: "online" } },
          { name: "korrelo-web", pm2_env: { status: "online" } },
        ]),
        stderr: "",
      };
    }
    if (command === "curl") return { code: 0, stdout: "ok", stderr: "" };

    if (command === "docker") {
      if (args[0] === "ps") {
        if (options.dockerPsFails) return { code: 1, stdout: "", stderr: "docker indisponível" };
        const filterArg = args.find((arg) => String(arg).startsWith("label=com.docker.compose.project="));
        if (!filterArg) return { code: 0, stdout: `${containers.map((c) => c.name).join("\n")}\n`, stderr: "" };
        const project = String(filterArg).split("=").pop() ?? "";
        const names =
          project === A_APP || project === B_APP
            ? containers
                .filter((c) => c.name === project || c.name.startsWith(`${project}-`))
                .map((c) => c.name)
            : [];
        return { code: 0, stdout: `${names.join("\n")}${names.length ? "\n" : ""}`, stderr: "" };
      }
      if (args[0] === "inspect") {
        if (options.dockerInspectFails) return { code: 1, stdout: "", stderr: "docker inspect indisponível" };
        const target = String(args[args.length - 1] ?? "");
        const found = containers.find((c) => c.name === target);
        if (!found) return { code: 1, stdout: "", stderr: "No such object" };
        if (options.badJsonFor === target) return { code: 0, stdout: "{incompleto", stderr: "" };
        if (options.incompleteInspectFor === target) {
          return { code: 0, stdout: JSON.stringify({ Name: `/${target}`, Config: { Image: found.image } }), stderr: "" };
        }
        if (options.ambiguousNameFor === target) {
          return { code: 0, stdout: inspectPayload(found, `${target}-outro`), stderr: "" };
        }
        return { code: 0, stdout: inspectPayload(found), stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    }

    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}

function makeConfig(tmpDir: string, overrides: Record<string, unknown> = {}) {
  return {
    repoRoot: tmpDir,
    coreDbPath: path.join(tmpDir, "dev.db"),
    coreEnvPath: path.join(tmpDir, ".env"),
    coreBackupDir: path.join(tmpDir, "backups"),
    artifactBackupDir: path.join(tmpDir, "artifacts"),
    protectedContainers: PROTECTED,
    projects: PROTECTED.map((name) => ({ name })),
    healthChecks: [],
    pm2Apps: ["korrelo-api", "korrelo-web"],
    apiHealthUrl: "http://127.0.0.1:3001/health",
    webHealthUrl: "http://127.0.0.1:3000/",
    lockPath: path.join(tmpDir, "self-update.lock"),
    workerLockPath: path.join(tmpDir, "deploy-worker.lock"),
    drainFilePath: path.join(tmpDir, "worker-drain"),
    statusDir: path.join(tmpDir, "rollouts"),
    ...overrides,
  };
}

describe("hotfix protectedContainers - correspondência exata por container", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-protected-hotfix-"));
    fs.writeFileSync(path.join(tmpDir, "dev.db"), "sqlite");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function dryRun(containers: TestContainer[], options: Record<string, unknown> = {}) {
    const runner = makeRunner(containers, options.runnerOptions as never);
    const config = makeConfig(tmpDir, options.configOverrides as never);
    const result = await rolloutLib.executeRollout({
      config,
      run: runner.run,
      log: () => undefined,
      dryRun: true,
      resourceProvider: safeResourceProvider(),
    });
    return { result, calls: runner.calls };
  }

  it("1) cinco containers presentes (apps, MongoDB, PostgreSQL e Redis) => PASS", async () => {
    const { result, calls } = await dryRun(baseContainers());

    expect(result.ok).toBe(true);
    expect(result.preflight.problems).toEqual([]);
    expect(result.preflight.projectSnapshotErrors).toEqual([]);
    for (const name of PROTECTED) {
      expect(result.preflight.projects[name].containers[name]).toBeTruthy();
    }
    const capturedNames = Object.values(
      result.preflight.projects as Record<string, { containers?: Record<string, unknown> }>,
    ).flatMap((project) => Object.keys(project.containers ?? {}));
    expect(capturedNames).toHaveLength(5);
    expect(capturedNames.sort()).toEqual([...PROTECTED].sort());
    expect(
      result.preflight.checks.find((c: { name: string }) => c.name === "projetos: containers protegidos inspecionados")?.detail,
    ).toContain("5 container(s) de 5 protegido(s)");
    // Dry-run não altera containers e só usa leitura no Docker.
    for (const call of calls.filter((c) => c.command === "docker")) {
      expect(["ps", "inspect"]).toContain(call.args[0]);
    }
    expect(fs.existsSync(path.join(tmpDir, "self-update.lock"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "worker-drain"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "backups"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "rollouts"))).toBe(false);
  });

  it("2) MongoDB ausente => NO-GO (bloqueia atualização)", async () => {
    const containers = baseContainers().filter((c) => c.name !== A_MONGO);
    const { result } = await dryRun(containers);

    expect(result.ok).toBe(false);
    expect(result.preflight.problems.join(" ")).toContain(`ausente(s): ${A_MONGO}`);
    expect(result.preflight.checks.find((c: { name: string }) => c.name === "projetos: containers protegidos inspecionados")?.ok).toBe(false);
  });

  it("3) Redis ausente => NO-GO", async () => {
    const containers = baseContainers().filter((c) => c.name !== B_REDIS);
    const { result } = await dryRun(containers);

    expect(result.ok).toBe(false);
    expect(result.preflight.problems.join(" ")).toContain(`ausente(s): ${B_REDIS}`);
  });

  it("4) container recriado (ID/startedAt mudam) => divergência detectada", async () => {
    const beforeContainers = baseContainers();
    const beforeRunner = makeRunner(beforeContainers);
    const before = await snapshotLib.captureProjectSnapshot({
      projects: PROTECTED.map((name) => ({ name })),
      run: beforeRunner.run,
    });

    const afterContainers = baseContainers();
    const mongo = afterContainers.find((c) => c.name === A_MONGO)!;
    mongo.id = "id-a-mongo-recreated";
    mongo.startedAt = "2026-12-15T11:00:00Z";
    const afterRunner = makeRunner(afterContainers);
    const after = await snapshotLib.captureProjectSnapshot({
      projects: PROTECTED.map((name) => ({ name })),
      run: afterRunner.run,
    });

    const comparison = snapshotLib.compareProjectSnapshots(before, after);
    expect(comparison.ok).toBe(false);
    expect(
      comparison.changes.some(
        (change: { container: string; field: string }) => change.container === A_MONGO && change.field === "id",
      ),
    ).toBe(true);
  });

  it("5) prefixo semelhante não satisfaz nome exato protegido", async () => {
    const containers = baseContainers().filter((c) => c.name !== A_MONGO);
    containers.push({ ...baseContainers()[1], name: `${A_MONGO}-extra` });
    const { result } = await dryRun(containers, {
      configOverrides: {
        protectedContainers: ["project-a", "project-a-mongo"],
        projects: [{ name: "project-a" }, { name: "project-a-mongo" }],
      },
    });

    expect(result.ok).toBe(false);
    expect(result.preflight.problems.join(" ")).toContain("project-a-mongo");
  });

  it("6) Docker inspect indisponível => NO-GO", async () => {
    const { result } = await dryRun(baseContainers(), { runnerOptions: { dockerInspectFails: true } });

    expect(result.ok).toBe(false);
    expect(result.preflight.projectSnapshotErrors.length).toBeGreaterThan(0);
    expect(result.preflight.problems.join(" ")).toMatch(/inspeção|ausente/);
  });

  it("7) snapshot incompleto (JSON sem campos obrigatórios) => NO-GO", async () => {
    const { result } = await dryRun(baseContainers(), {
      runnerOptions: { incompleteInspectFor: A_MONGO },
    });

    expect(result.ok).toBe(false);
    expect(result.preflight.projectSnapshotErrors.length).toBeGreaterThan(0);
    expect(result.preflight.problems.join(" ")).toContain("inspeção incompleta");
    const comparison = snapshotLib.compareProjectSnapshots(
      { at: "before", projects: {}, errors: [{ project: A_MONGO, container: A_MONGO, message: "inspeção incompleta" }] },
      { at: "after", projects: {}, errors: [] },
    );
    expect(comparison.ok).toBe(false);
    expect(comparison.changes.some((c: { field: string }) => c.field === "inspection")).toBe(true);
  });

  it("8) nome ambíguo/divergente no docker inspect => NO-GO", async () => {
    const { result: ambiguous } = await dryRun(baseContainers(), {
      runnerOptions: { ambiguousNameFor: A_MONGO },
    });
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.preflight.projectSnapshotErrors.some((e: { message: string }) => /nome divergente/.test(e.message))).toBe(true);

    const { result: badJson } = await dryRun(baseContainers(), {
      runnerOptions: { badJsonFor: B_POSTGRES },
    });
    expect(badJson.ok).toBe(false);
    expect(badJson.preflight.projectSnapshotErrors.length).toBeGreaterThan(0);
  });

  it("9) compatibilidade legada: apenas nomes principais dos projetos => PASS e captura serviços auxiliares", async () => {
    const config = makeConfig(tmpDir, {
      protectedContainers: undefined,
      projects: [{ name: A_APP }, { name: B_APP }],
    });
    const runner = makeRunner(baseContainers());
    const result = await rolloutLib.executeRollout({
      config,
      run: runner.run,
      log: () => undefined,
      dryRun: true,
      resourceProvider: safeResourceProvider(),
    });

    expect(result.ok).toBe(true);
    expect(result.preflight.projects[A_APP].containers[A_APP]).toBeTruthy();
    expect(result.preflight.projects[A_APP].containers[A_MONGO]).toBeTruthy();
    expect(result.preflight.projects[B_APP].containers[B_POSTGRES]).toBeTruthy();
    expect(result.preflight.projects[B_APP].containers[B_REDIS]).toBeTruthy();
    expect(rolloutLib.missingProtectedContainers(config, result.preflight as never)).toEqual([]);
  });

  it("10) correspondência exata ignora prefixo/substring no helper de ausência", () => {
    const config = { protectedContainers: ["db"] };
    const snapshot = {
      projects: {
        app: {
          containers: {
            db: { id: "ok", name: "db" },
            "db-extra": { id: "extra", name: "db-extra" },
          },
        },
        other: { containers: { "prefix-db": { id: "prefix", name: "prefix-db" } } },
      },
      errors: [],
    };
    expect(rolloutLib.missingProtectedContainers(config, snapshot)).toEqual([]);

    const missingSnapshot = {
      projects: {
        app: { containers: { "db-extra": { id: "extra", name: "db-extra" }, "prefix-db": { id: "prefix", name: "prefix-db" } } },
      },
      errors: [],
    };
    expect(rolloutLib.missingProtectedContainers(config, missingSnapshot)).toEqual(["db"]);
  });

  it("11) aplicação: banco com nome diferente ausente bloqueia antes do backup", async () => {
    const containers = baseContainers().filter((c) => c.name !== A_MONGO);
    const runner = makeRunner(containers);
    const config = makeConfig(tmpDir, { targetSha: C2 });
    const result = await rolloutLib.executeRollout({
      config,
      run: runner.run,
      log: () => undefined,
      targetSha: C2,
      resourceProvider: safeResourceProvider(),
      sleep: async () => undefined,
      waitConfig: { intervalSec: 1, timeoutSec: 2 },
      healthConfig: { timeoutSec: 2, intervalSec: 1, initialDelaySec: 0 },
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain(A_MONGO);
    expect(result.error).toMatch(/ausente|inspeção de containers incompleta/);
    expect(
      runner.calls.some((call) => call.command === "sqlite3" && call.args.some((a) => String(a).startsWith(".backup"))),
    ).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "worker-drain"))).toBe(false);
  });
});
