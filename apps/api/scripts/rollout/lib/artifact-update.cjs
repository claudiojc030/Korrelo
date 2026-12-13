"use strict";

/**
 * Instalação de release do Core por artefato pré-compilado.
 *
 * Reaproveita os componentes do rollout existente:
 * - lock de self-update;
 * - backup consistente do SQLite;
 * - snapshot dos containers comerciais;
 * - snapshot/restauração dos artefatos;
 * - healthcheck com polling.
 *
 * A barreira usa o MESMO `deploy-worker.lock` do Core. O drain só é criado
 * depois que a barreira foi adquirida, e permanece até a validação final.
 *
 * Não executa npm, build, migration, docker de escrita ou `pm2 save`.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { sha256File, validateArtifactRelease, validateDependencyBoundary } = require("./release-manifest.cjs");
const { acquireWorkerBarrier, writeDrainAtomic } = require("./worker-barrier.cjs");
const { acquireLock, releaseLock, defaultLockPath } = require("./self-update-lock.cjs");
const { captureProjectSnapshot, compareProjectSnapshots, formatSnapshotSummary } = require("./project-snapshot.cjs");
const { captureArtifacts, restoreArtifacts } = require("./artifact-backup.cjs");
const { backupCoreDatabase, timestamp } = require("./core-backup.cjs");
const { readHealthConfig, waitForHealthyEndpoint } = require("./health-check.cjs");

function safeLog(log, message) {
  try {
    log(message);
  } catch {
    /* log nunca derruba a operação */
  }
}

function removePath(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

function removeDrain(drainPath) {
  try {
    fs.rmSync(drainPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

function copyTree(from, to) {
  fs.cpSync(from, to, { recursive: true, force: false, dereference: false, errorOnExist: true });
}

function moveDir(from, to) {
  fs.renameSync(from, to);
}

async function readJobCounts({ run, dbPath }) {
  const result = await run(
    "sqlite3",
    ["-readonly", dbPath, "SELECT status, COUNT(*) FROM DeployJob GROUP BY status;"],
    { timeoutMs: 15_000 },
  );
  if (result.code !== 0) {
    return { ok: false, counts: null, running: null, queued: null, reason: "não foi possível consultar a fila" };
  }
  const counts = {};
  for (const line of String(result.stdout || "").split(/\r?\n/)) {
    const [status, raw] = line.split("|");
    if (!status || raw === undefined) continue;
    const value = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(value)) counts[status.trim()] = value;
  }
  return {
    ok: true,
    counts,
    running: counts.running ?? 0,
    queued: counts.queued ?? 0,
    reason: null,
  };
}

async function git(run, cwd, args) {
  return run("git", ["-C", cwd, ...args], { timeoutMs: 30_000 });
}

function parseEnviron(buffer) {
  const env = {};
  for (const entry of buffer.toString("utf8").split("\0")) {
    const i = entry.indexOf("=");
    if (i > 0) env[entry.slice(0, i)] = entry.slice(i + 1);
  }
  return env;
}

/**
 * Resolve os caminhos REAIS do Core a partir de /proc/<pid>/environ.
 * O updater pode rodar em shell diferente; não pode assumir HOME/LOCK_DIR.
 */
async function resolveCorePaths({ run, apiApp, config, coreEnv = null }) {
  let pid = coreEnv?.pid ?? null;
  if (!pid) {
    const pidResult = await run("pm2", ["pid", apiApp], { timeoutMs: 15_000 });
    if (pidResult.code !== 0) throw new Error("não foi possível obter o PID do Core no PM2");
    pid = Number.parseInt(String(pidResult.stdout || "").trim(), 10);
    if (!Number.isInteger(pid) || pid <= 0) throw new Error("PID do Core inválido");
  }

  let env = coreEnv?.env ?? null;
  if (!env) {
    try {
      env = parseEnviron(fs.readFileSync(`/proc/${pid}/environ`));
    } catch {
      throw new Error("não foi possível ler /proc/<pid>/environ do Core");
    }
  }

  const home = env.HOME || os.homedir();
  const lockDir = env.KORRELO_LOCK_DIR || path.join(home, ".korrelo");
  const drainPath = env.KORRELO_DRAIN_FILE || path.join(home, ".korrelo", "worker-drain");
  const lockPath = path.join(lockDir, "deploy-worker.lock");

  let dbPath = config.coreDbPath;
  const url = env.DATABASE_URL || "";
  if (url.startsWith("file:")) {
    let raw = url.slice("file:".length);
    if (raw.startsWith("//")) raw = raw.slice(2);
    raw = raw.replace(/^~(?=$|\/)/, home);
    dbPath = path.isAbsolute(raw)
      ? raw
      : path.resolve(config.targetRepoRoot, "apps", "api", "prisma", raw);
  } else if (env.KORRELO_DB_PATH) {
    dbPath = path.resolve(env.KORRELO_DB_PATH);
  } else {
    throw new Error("DATABASE_URL não é SQLite e KORRELO_DB_PATH está ausente");
  }

  return {
    pid,
    home,
    lockPath,
    drainPath,
    dbPath: path.resolve(dbPath),
  };
}

async function checkCommit({ run, targetRepoRoot, commit, baseCommit }) {
  const type = await git(run, targetRepoRoot, ["cat-file", "-t", commit]);
  if (type.code !== 0 || type.stdout.trim() !== "commit") {
    return { ok: false, reason: "commit autorizado não existe no checkout alvo" };
  }
  const ancestor = await git(run, targetRepoRoot, ["merge-base", "--is-ancestor", baseCommit, commit]);
  if (ancestor.code !== 0) {
    return { ok: false, reason: "commit autorizado não é descendente do commit base" };
  }
  return { ok: true, reason: null };
}

async function verifyArtifactScript({ artifactDir, targetRepoRoot, commit, run }) {
  const rel = "scripts/ops/korrelo-profile-switch.cjs";
  const artifactFile = path.join(artifactDir, rel);
  if (!fs.existsSync(artifactFile)) return { ok: false, reason: "artefato sem o script operacional" };
  const shown = await run("git", ["-C", targetRepoRoot, "show", `${commit}:${rel}`], { timeoutMs: 15_000 });
  if (shown.code !== 0) return { ok: false, reason: "script operacional ausente no commit" };
  const expected = crypto.createHash("sha256").update(shown.stdout).digest("hex");
  const actual = sha256File(artifactFile);
  if (actual !== expected) return { ok: false, reason: "script operacional do artefato diverge do commit" };
  return { ok: true, reason: null };
}

function sharedTypesMatches({ artifactDir, targetRepoRoot }) {
  // shared-types NÃO é substituído nesta release. O artefato é comparado
  // byte a byte com o dist instalado; qualquer divergência aborta antes de
  // tocar no Core. Por isso não entra no snapshot de rollback.
  const source = path.join(artifactDir, "packages", "shared-types", "dist");
  const target = path.join(targetRepoRoot, "packages", "shared-types", "dist");
  if (!fs.existsSync(source) || !fs.existsSync(target)) {
    return { ok: false, reason: "diretório shared-types/dist ausente no artefato ou no alvo" };
  }
  const list = (root) => {
    const out = [];
    const stack = [""];
    while (stack.length > 0) {
      const rel = stack.pop();
      for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
        const child = rel ? path.join(rel, entry.name) : entry.name;
        if (entry.isSymbolicLink()) throw new Error(`symlink em shared-types/dist: ${child}`);
        if (entry.isDirectory()) stack.push(child);
        else if (entry.isFile()) out.push(child.split(path.sep).join("/"));
        else throw new Error(`arquivo especial em shared-types/dist: ${child}`);
      }
    }
    return out.sort();
  };
  try {
    const a = list(source);
    const b = list(target);
    if (a.length !== b.length || a.some((rel, i) => rel !== b[i])) {
      return { ok: false, reason: "lista de arquivos de shared-types/dist divergente" };
    }
    for (const rel of a) {
      if (sha256File(path.join(source, rel)) !== sha256File(path.join(target, rel))) {
        return { ok: false, reason: `shared-types/dist divergente: ${rel}` };
      }
    }
    return { ok: true, reason: null };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "falha ao comparar shared-types" };
  }
}

function stageArtifact({ artifactDir, targetRepoRoot, stamp }) {
  const stageRoot = path.join(targetRepoRoot, `.korrelo-release-stage-${stamp}`);
  if (fs.existsSync(stageRoot)) throw new Error("diretório de staging já existe");
  fs.mkdirSync(stageRoot, { recursive: true, mode: 0o700 });
  copyTree(path.join(artifactDir, "apps", "api", "dist"), path.join(stageRoot, "apps", "api", "dist"));
  return stageRoot;
}

/**
 * Troca um diretório por outro usando staging + rename.
 * Em falha, tenta restaurar o diretório antigo.
 */
function swapDirectories({ target, staged, oldPath }) {
  removePath(oldPath);
  moveDir(target, oldPath);
  try {
    moveDir(staged, target);
  } catch (error) {
    try {
      moveDir(oldPath, target);
    } catch {
      /* deixa o erro original; rollback externo tratará */
    }
    throw error;
  }
}

async function publicHealth({ run, url }) {
  if (!url) return { ok: true, skipped: true, reason: null };
  const result = await run("curl", ["-fsS", "-o", "/dev/null", "--max-time", "8", url], {
    timeoutMs: 15_000,
  });
  return { ok: result.code === 0, skipped: false, reason: result.code === 0 ? null : "health público falhou" };
}

/**
 * @param {object} options
 */
async function executeArtifactUpdate({
  config,
  artifactDir,
  expectedCommit,
  baseCommit = null,
  run,
  log = () => {},
  dryRun = false,
  now = new Date(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  healthConfig = null,
  snapshotProvider = captureProjectSnapshot,
  healthWaiter = waitForHealthyEndpoint,
  lockPath: lockPathOverride = null,
  coreEnv = null,
}) {
  const stamp = timestamp(now);
  const audit = {
    status: "running",
    commit: expectedCommit,
    baseCommit: null,
    previousCommit: null,
    backupPath: null,
    artifactBackup: null,
    drainWritten: false,
    barrierHeld: false,
    coreStopped: false,
    swapped: false,
    rollback: null,
  };
  let lockPath = null;
  let barrier = null;
  let stageRoot = null;
  let oldDist = null;
  let previousCommit = null;
  let previousBranch = null;
  let snapshotBefore = null;
  let artifactSnapshot = null;
  let drainPath = config.drainFilePath;
  let corePaths = null;
  const apiApp = config.pm2Apps.includes("korrelo-api") ? "korrelo-api" : config.pm2Apps[0];

  const releaseBarrier = () => {
    if (barrier?.ok) {
      const released = barrier.release();
      audit.barrierHeld = false;
      return released;
    }
    return true;
  };

  try {
    if (!/^[a-f0-9]{40}$/.test(String(expectedCommit || ""))) {
      throw new Error("commit autorizado inválido");
    }

    const status = await git(run, config.targetRepoRoot, ["status", "--porcelain=v1"]);
    if (status.code !== 0) throw new Error("não foi possível ler o estado do Git do alvo");
    if (status.stdout.trim()) throw new Error("working tree do alvo não está limpo");

    const head = await git(run, config.targetRepoRoot, ["rev-parse", "HEAD"]);
    if (head.code !== 0) throw new Error("não foi possível ler o HEAD do alvo");
    previousCommit = head.stdout.trim();
    const branch = await git(run, config.targetRepoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    previousBranch = branch.code === 0 ? branch.stdout.trim() : "HEAD";
    audit.previousCommit = previousCommit;

    const base = baseCommit || previousCommit;
    if (!/^[a-f0-9]{40}$/.test(String(base || ""))) {
      throw new Error("commit base inválido");
    }
    audit.baseCommit = base;

    const commitCheck = await checkCommit({
      run,
      targetRepoRoot: config.targetRepoRoot,
      commit: expectedCommit,
      baseCommit: base,
    });
    if (!commitCheck.ok) throw new Error(commitCheck.reason);

    const validation = validateArtifactRelease({
      artifactDir,
      targetRepoRoot: config.targetRepoRoot,
      expectedCommit,
      nodeVersion: process.version,
      arch: process.arch,
    });
    if (!validation.ok) {
      throw new Error(`artefato recusado: ${validation.errors.join("; ")}`);
    }
    const manifest = validation.manifest;
    if (manifest.baseCommit !== base) {
      throw new Error("baseCommit do manifesto diverge do HEAD atual do alvo");
    }

    const dep = await validateDependencyBoundary({
      run,
      targetRepoRoot: config.targetRepoRoot,
      baseCommit: base,
      commit: expectedCommit,
    });
    if (!dep.ok) throw new Error(dep.reason);

    const script = await verifyArtifactScript({
      artifactDir: validation.root,
      targetRepoRoot: config.targetRepoRoot,
      commit: expectedCommit,
      run,
    });
    if (!script.ok) throw new Error(script.reason);

    const shared = sharedTypesMatches({
      artifactDir: validation.root,
      targetRepoRoot: config.targetRepoRoot,
    });
    if (!shared.ok) throw new Error(shared.reason);

    const mesattaBefore = await publicHealth({ run, url: config.mesattaHealthUrl });
    if (!mesattaBefore.ok) throw new Error("Mesatta público não saudável antes da atualização");

    corePaths = await resolveCorePaths({ run, apiApp, config, coreEnv });
    drainPath = corePaths.drainPath;
    audit.databasePath = corePaths.dbPath;
    audit.corePid = corePaths.pid;

    if (dryRun) {
      audit.status = "dry-run";
      return {
        ok: true,
        dryRun: true,
        audit,
        manifest,
        plan: {
          previousCommit,
          candidateCommit: expectedCommit,
          previousBranch,
          files: validation.files.length,
          databaseBackup: corePaths.dbPath,
        },
      };
    }

    lockPath = lockPathOverride || defaultLockPath();
    const lock = acquireLock({ lockPath });
    if (!lock.acquired) throw new Error(lock.reason || "outro rollout está em andamento");

    barrier = await acquireWorkerBarrier({
      lockPath: corePaths.lockPath,
      timeoutMs: 120_000,
      sleep,
    });
    if (!barrier.ok) throw new Error(barrier.reason);
    audit.barrierHeld = true;

    writeDrainAtomic(drainPath, {
      at: now.toISOString(),
      reason: `artifact-release-${expectedCommit.slice(0, 8)}`,
      owner: "artifact-release",
    });
    audit.drainWritten = true;

    const jobCounts = await readJobCounts({ run, dbPath: corePaths.dbPath });
    if (!jobCounts.ok) throw new Error(jobCounts.reason);
    audit.jobCounts = jobCounts.counts;
    if (jobCounts.running > 0) {
      throw new Error(`existe job running (${jobCounts.running}); atualização recusada`);
    }

    const backup = await backupCoreDatabase({
      dbPath: corePaths.dbPath,
      backupDir: config.coreBackupDir,
      run,
      now,
    });
    if (!backup.ok) throw new Error(`backup do Core falhou: ${backup.problems.join("; ")}`);
    audit.backupPath = backup.path;

    artifactSnapshot = captureArtifacts({
      targetRepoRoot: config.targetRepoRoot,
      backupDir: config.artifactBackupDir,
      stamp: `${stamp}-artifact`,
    });
    audit.artifactBackup = artifactSnapshot.root;
    if (!artifactSnapshot.captured.some((item) => item.name === "api-dist")) {
      throw new Error("não foi possível capturar apps/api/dist para rollback");
    }

    snapshotBefore = await snapshotProvider({ projects: config.projects, run, now });
    safeLog(log, formatSnapshotSummary(snapshotBefore));

    stageRoot = stageArtifact({ artifactDir: validation.root, targetRepoRoot: config.targetRepoRoot, stamp });
    oldDist = path.join(config.targetRepoRoot, `.korrelo-release-old-${stamp}`);

    const stop = await run("pm2", ["stop", apiApp], { cwd: config.targetRepoRoot, timeoutMs: 120_000 });
    if (stop.code !== 0) throw new Error("pm2 stop do Core falhou");
    audit.coreStopped = true;

    const checkout = await git(run, config.targetRepoRoot, [
      "checkout",
      "-B",
      `release/artifact-${stamp}-${expectedCommit.slice(0, 8)}`,
      expectedCommit,
    ]);
    if (checkout.code !== 0) throw new Error("checkout do commit autorizado falhou");
    audit.releaseBranch = `release/artifact-${stamp}-${expectedCommit.slice(0, 8)}`;

    swapDirectories({
      target: path.join(config.targetRepoRoot, "apps", "api", "dist"),
      staged: path.join(stageRoot, "apps", "api", "dist"),
      oldPath: oldDist,
    });
    audit.swapped = true;

    const start = await run("pm2", ["start", apiApp], { cwd: config.targetRepoRoot, timeoutMs: 120_000 });
    if (start.code !== 0) throw new Error("pm2 start do Core falhou");

    const health = await healthWaiter({
      url: config.apiHealthUrl,
      label: "artifact-health: API",
      run,
      log,
      config: healthConfig ?? readHealthConfig(),
      sleep,
    });
    if (!health.ok) throw new Error(`health da API falhou: ${health.reason}`);

    const mesattaAfter = await publicHealth({ run, url: config.mesattaHealthUrl });
    if (!mesattaAfter.ok) throw new Error("Mesatta público não saudável após a atualização");

    const snapshotAfter = await snapshotProvider({ projects: config.projects, run, now: new Date() });
    const compared = compareProjectSnapshots(snapshotBefore, snapshotAfter);
    if (!compared.ok) {
      throw new Error(`containers comerciais divergiram: ${compared.changes.map((c) => `${c.project}/${c.container}:${c.field}`).join(", ")}`);
    }

    if (!removeDrain(drainPath)) {
      audit.status = "success_with_drain";
      return {
        ok: false,
        audit,
        reason: "Core atualizado e saudável, mas o drain não pôde ser removido; fila mantida bloqueada",
        manifest,
      };
    }
    audit.drainWritten = false;
    audit.status = "success";
    return {
      ok: true,
      audit,
      manifest,
      snapshot: compared,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    audit.status = "failed";
    audit.error = reason;

    // Se o Core foi parado ou trocado, tenta voltar ao commit/artefato anterior.
    if (audit.coreStopped) {
      try {
        await run("pm2", ["stop", apiApp], { cwd: config.targetRepoRoot, timeoutMs: 120_000 });
      } catch {
        /* continua */
      }
      let restored = false;
      if (artifactSnapshot) {
        const restore = restoreArtifacts({ snapshot: artifactSnapshot, targetRepoRoot: config.targetRepoRoot });
        restored = restore.code === 0;
      }
      if (previousCommit) {
        const checkout = await git(run, config.targetRepoRoot, ["checkout", "--force", "--detach", previousCommit]);
        if (checkout.code !== 0) restored = false;
      }
      if (restored) {
        const start = await run("pm2", ["start", apiApp], {
          cwd: config.targetRepoRoot,
          timeoutMs: 120_000,
        });
        if (start.code === 0) {
          const health = await healthWaiter({
            url: config.apiHealthUrl,
            label: "artifact-rollback-health",
            run,
            log,
            config: healthConfig ?? readHealthConfig(),
            sleep,
          });
          audit.rollback = { ok: health.ok, reason: health.ok ? null : health.reason };
        } else {
          audit.rollback = { ok: false, reason: "pm2 start do rollback falhou" };
        }
      } else {
        audit.rollback = { ok: false, reason: "restauração de artefatos/commit falhou" };
      }
      if (audit.rollback?.ok && removeDrain(drainPath)) {
        audit.drainWritten = false;
      }
    } else if (audit.drainWritten) {
      // Nada foi trocado no Core: remover o drain é seguro.
      fs.rmSync(drainPath, { force: true });
      audit.drainWritten = false;
    }

    return { ok: false, audit, reason, manifest: null };
  } finally {
    if (stageRoot) removePath(stageRoot);
    if (oldDist) removePath(oldDist);
    releaseBarrier();
    if (lockPath) releaseLock(lockPath);
    audit.barrierHeld = false;
  }
}

module.exports = {
  executeArtifactUpdate,
  readJobCounts,
  checkCommit,
  verifyArtifactScript,
  sharedTypesMatches,
  swapDirectories,
};
