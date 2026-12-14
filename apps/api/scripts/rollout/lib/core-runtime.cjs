"use strict";

/**
 * Resolução do ambiente efetivo do Core para o rollout.
 *
 * O rollout pode ser iniciado:
 *  - pelo próprio Core (self-update): o processo herda o ambiente efetivo;
 *  - por um shell/SSH externo: o ambiente do executor NÃO é o mesmo do Core.
 *
 * Para não consultar o banco/lock/drain errado, resolvemos as chaves
 * relevantes com a mesma precedência do `dotenv/config` do Core:
 *   1. process.env (o que o Node já tem);
 *   2. apps/api/.env (sem sobrescrever o que veio do processo).
 *
 * Nada aqui imprime valores de ambiente ou de DATABASE_URL.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function unquoteEnvValue(raw) {
  const value = String(raw ?? "").trim();
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

/** Lê apenas o formato KEY=VALUE do .env. Ausente = objeto vazio. */
function readDotenvFile(coreEnvPath) {
  if (!coreEnvPath) return {};
  let raw;
  try {
    raw = fs.readFileSync(coreEnvPath, "utf-8");
  } catch (error) {
    if (error && error.code === "ENOENT") return {};
    throw new Error(`não foi possível ler o ambiente do Core (${path.basename(coreEnvPath)})`);
  }

  const values = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice("export ".length).trim() : trimmed;
    const separator = withoutExport.indexOf("=");
    if (separator <= 0) continue;
    const key = withoutExport.slice(0, separator).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    values[key] = unquoteEnvValue(withoutExport.slice(separator + 1));
  }
  return values;
}

function resolveEffectiveCoreEnv({ coreEnvPath, env = process.env } = {}) {
  const fileEnv = readDotenvFile(coreEnvPath);
  // process.env vence o .env, como o dotenv/config do Core.
  return { ...fileEnv, ...env };
}

function resolveCorePath(value, coreCwd) {
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(coreCwd, value);
}

/**
 * Caminhos independentes do WorkerLock e do drain.
 *
 * KORRELO_LOCK_DIR e KORRELO_DRAIN_FILE são resolvidos SEPARADAMENTE.
 * Nunca derivar um do diretório do outro.
 */
function resolveWorkerPaths({ coreRoot, coreEnvPath, env = process.env, home = os.homedir() } = {}) {
  if (!coreRoot) throw new Error("coreRoot é obrigatório para resolver o WorkerLock");
  const coreCwd = path.join(coreRoot, "apps", "api");
  const effective = resolveEffectiveCoreEnv({ coreEnvPath, env });

  const lockDirValue =
    typeof effective.KORRELO_LOCK_DIR === "string" && effective.KORRELO_LOCK_DIR.trim()
      ? effective.KORRELO_LOCK_DIR.trim()
      : path.join(home, ".korrelo");
  const drainValue =
    typeof effective.KORRELO_DRAIN_FILE === "string" && effective.KORRELO_DRAIN_FILE.trim()
      ? effective.KORRELO_DRAIN_FILE.trim()
      : path.join(home, ".korrelo", "worker-drain");

  const lockDir = resolveCorePath(lockDirValue, coreCwd);
  const drainPath = resolveCorePath(drainValue, coreCwd);

  return {
    lockDir,
    workerLockPath: path.join(lockDir, "deploy-worker.lock"),
    drainPath,
    sources: {
      lockDir: effective.KORRELO_LOCK_DIR ? "env" : "default",
      drain: effective.KORRELO_DRAIN_FILE ? "env" : "default",
    },
  };
}

function sqliteFileFromDatabaseUrl(databaseUrl) {
  const raw = String(databaseUrl ?? "").trim();
  if (!raw) throw new Error("DATABASE_URL ausente no ambiente efetivo do Core");
  if (!raw.startsWith("file:")) {
    throw new Error("o rollout só verifica SQLite local; DATABASE_URL não é file:");
  }

  let body = raw.slice("file:".length);
  const queryIndex = body.indexOf("?");
  if (queryIndex >= 0) body = body.slice(0, queryIndex);
  if (body.startsWith("//")) body = body.slice(2);
  if (!body) throw new Error("DATABASE_URL SQLite sem caminho");
  try {
    return decodeURIComponent(body);
  } catch {
    throw new Error("DATABASE_URL SQLite com caminho inválido");
  }
}

function assertSqliteHeader(databasePath) {
  let fd;
  try {
    fd = fs.openSync(databasePath, "r");
    const header = Buffer.alloc(16);
    const bytes = fs.readSync(fd, header, 0, header.length, 0);
    if (bytes !== 16 || header.toString("utf-8") !== "SQLite format 3\u0000") {
      throw new Error("o arquivo efetivo não tem cabeçalho SQLite válido");
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* best effort */
      }
    }
  }
}

/**
 * Resolve o banco EFETIVO usado pelo Prisma/Core.
 *
 * Caminhos relativos de `file:` são relativos ao diretório do schema.prisma
 * (apps/api/prisma), a mesma regra do Prisma — não ao cwd do executor.
 */
function resolveCoreDatabasePath({
  coreRoot,
  coreEnvPath,
  env = process.env,
  schemaPath = null,
} = {}) {
  if (!coreRoot) throw new Error("coreRoot é obrigatório para resolver o banco do Core");
  const effective = resolveEffectiveCoreEnv({ coreEnvPath, env });
  const filePart = sqliteFileFromDatabaseUrl(effective.DATABASE_URL);
  const schema =
    schemaPath || path.join(coreRoot, "apps", "api", "prisma", "schema.prisma");
  const schemaDir = path.dirname(schema);
  const candidate = path.isAbsolute(filePart)
    ? path.normalize(filePart)
    : path.resolve(schemaDir, filePart);

  let canonical;
  try {
    canonical = fs.realpathSync.native(candidate);
  } catch {
    throw new Error(`banco SQLite efetivo não encontrado: ${candidate}`);
  }

  let stat;
  try {
    stat = fs.statSync(canonical);
  } catch {
    throw new Error(`banco SQLite efetivo não pôde ser inspecionado: ${canonical}`);
  }
  if (!stat.isFile()) throw new Error(`banco SQLite efetivo não é arquivo regular: ${canonical}`);
  assertSqliteHeader(canonical);

  return {
    databasePath: canonical,
    source: "DATABASE_URL",
    databaseUrlKind: "sqlite",
  };
}

function canonicalOrNull(value) {
  try {
    return fs.realpathSync.native(value);
  } catch {
    return null;
  }
}

function samePath(a, b) {
  if (!a || !b) return false;
  const left = path.normalize(a);
  const right = path.normalize(b);
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

/**
 * Consulta read-only + identidade do banco em uma única operação.
 *
 * Retorno SEMPRE estruturado. Qualquer dúvida = ok:false (fail-closed).
 * O SQLite pode tocar arquivos auxiliares de WAL/-shm mesmo em read-only;
 * isso NÃO é tratado como prova de ausência absoluta de efeitos.
 */
async function countActiveDeploysReadOnly({
  databasePath,
  run,
  timeoutMs = 15_000,
  busyTimeoutMs = 5_000,
} = {}) {
  if (typeof run !== "function") return { ok: false, reason: "runner SQLite ausente" };
  if (!databasePath) return { ok: false, reason: "banco SQLite efetivo desconhecido" };

  const canonicalExpected = canonicalOrNull(databasePath);
  if (!canonicalExpected) return { ok: false, reason: "banco SQLite efetivo não encontrado" };

  const sql =
    "SELECT COUNT(*) AS running, (SELECT file FROM pragma_database_list WHERE name='main') AS file " +
    "FROM DeployJob WHERE status='running';";
  let result;
  try {
    result = await run(
      "sqlite3",
      ["-readonly", "-cmd", `.timeout ${Math.max(0, Number(busyTimeoutMs) || 0)}`, canonicalExpected, sql],
      { timeoutMs },
    );
  } catch (error) {
    return { ok: false, reason: `falha ao executar sqlite3: ${(error && error.message) || "erro"}` };
  }

  if (!result || result.timedOut === true) {
    return { ok: false, reason: "timeout consultando jobs no SQLite" };
  }
  if (result.code !== 0) {
    return { ok: false, reason: "sqlite3 retornou erro na contagem de jobs" };
  }

  const stdout = String(result.stdout ?? "").trim();
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 1) return { ok: false, reason: "saída SQLite ambígua (linhas)" };

  const fields = lines[0].split("|");
  if (fields.length !== 2) return { ok: false, reason: "saída SQLite ambígua (campos)" };

  const countText = fields[0].trim();
  if (!/^\d+$/.test(countText)) return { ok: false, reason: "contagem de jobs inválida" };
  const count = Number(countText);
  if (!Number.isSafeInteger(count) || count < 0) {
    return { ok: false, reason: "contagem de jobs fora do intervalo seguro" };
  }

  const openedRaw = fields[1].trim();
  if (!openedRaw) return { ok: false, reason: "identidade do banco SQLite ausente" };
  let openedPath = openedRaw;
  if (openedRaw.startsWith("file:")) {
    try {
      openedPath = decodeURIComponent(openedRaw.slice("file:".length).split("?")[0]);
    } catch {
      return { ok: false, reason: "identidade do banco SQLite inválida" };
    }
  }
  const canonicalOpened = canonicalOrNull(openedPath);
  if (!canonicalOpened || !samePath(canonicalOpened, canonicalExpected)) {
    return { ok: false, reason: "o sqlite3 abriu um banco diferente do efetivo" };
  }

  return { ok: true, count, databasePath: canonicalOpened };
}

function normalizePathForCompare(value) {
  if (!value) return null;
  try {
    return fs.realpathSync.native(value);
  } catch {
    return path.resolve(value);
  }
}

function pathEqual(a, b) {
  const left = normalizePathForCompare(a);
  const right = normalizePathForCompare(b);
  if (!left || !right) return false;
  return samePath(left, right);
}

/**
 * Confere se o ambiente usado pelo rollout corresponde ao processo Core
 * efetivamente ativo no PM2.
 *
 * Nunca devolve nem registra valores sensíveis: apenas nomes de campos e
 * caminhos operacionais.
 */
async function verifyCoreProcessEnvironment({
  coreRoot,
  coreEnvPath,
  config,
  run,
  processEnv = process.env,
  home = os.homedir(),
  currentUid = typeof process.getuid === "function" ? process.getuid() : null,
  currentUsername = (() => {
    try {
      return os.userInfo().username;
    } catch {
      return null;
    }
  })(),
} = {}) {
  const mismatches = [];
  const failResult = (reason) => ({ ok: false, reason, mismatches, fields: mismatches });
  if (!coreRoot) return failResult("raiz do Core desconhecida");
  if (!config) return failResult("configuração do rollout ausente");
  if (typeof run !== "function") return failResult("runner ausente");

  const pm2App = Array.isArray(config.pm2Apps) && config.pm2Apps[0] ? config.pm2Apps[0] : "korrelo-api";
  const pm2Result = await run("pm2", ["jlist"], { timeoutMs: 15_000 });
  if (!pm2Result || pm2Result.code !== 0 || pm2Result.timedOut === true) {
    return failResult("não foi possível consultar o processo PM2 do Core");
  }
  let list;
  try {
    list = JSON.parse(String(pm2Result.stdout ?? ""));
  } catch {
    return failResult("saída do PM2 ilegível");
  }
  if (!Array.isArray(list)) return failResult("saída do PM2 sem lista de processos");
  const app = list.find((item) => item && item.name === pm2App);
  if (!app || !app.pm2_env || typeof app.pm2_env !== "object") {
    return failResult(`processo PM2 do Core não encontrado: ${pm2App}`);
  }
  const pm2Env = app.pm2_env;
  if (typeof pm2Env.status === "string" && pm2Env.status !== "online") {
    mismatches.push("status_pm2");
  }
  const nestedEnv = pm2Env.env && typeof pm2Env.env === "object" ? pm2Env.env : {};
  const pick = (key) => {
    if (Object.prototype.hasOwnProperty.call(pm2Env, key)) return pm2Env[key];
    if (Object.prototype.hasOwnProperty.call(nestedEnv, key)) return nestedEnv[key];
    return undefined;
  };

  const expectedCwd = path.join(coreRoot, "apps", "api");
  const pmCwd = pm2Env.pm_cwd;
  if (typeof pmCwd !== "string" || !pmCwd.trim()) {
    mismatches.push("pm_cwd");
  } else if (!pathEqual(pmCwd, expectedCwd)) {
    mismatches.push("pm_cwd");
  }

  // Usuário efetivo: UID quando disponível; senão username. Sem evidência
  // suficiente, bloqueia (não presume que é o mesmo usuário).
  const pmUid = Number.isInteger(pm2Env.pm_uid) ? pm2Env.pm_uid : null;
  const pmUsername = typeof pm2Env.username === "string" && pm2Env.username.trim() ? pm2Env.username.trim() : null;
  if (pmUid !== null && currentUid !== null) {
    if (pmUid !== currentUid) mismatches.push("usuario");
  } else if (pmUsername && currentUsername) {
    if (pmUsername !== currentUsername) mismatches.push("usuario");
  } else {
    mismatches.push("usuario");
  }

  const picked = {};
  for (const key of [
    "DATABASE_URL",
    "KORRELO_LOCK_DIR",
    "KORRELO_DRAIN_FILE",
    "KORRELO_STATE_DIR",
  ]) {
    const value = pick(key);
    if (typeof value === "string" && value.trim()) picked[key] = value;
  }
  // O ambiente efetivo do processo é: .env do Core + variáveis que o PM2
  // injetou no processo (o PM2 vence o arquivo, como no dotenv/config).
  const effectiveEnv = { ...readDotenvFile(coreEnvPath), ...picked };

  let workerPaths;
  let database;
  try {
    workerPaths = resolveWorkerPaths({ coreRoot, coreEnvPath, env: effectiveEnv, home });
    database = resolveCoreDatabasePath({ coreRoot, coreEnvPath, env: effectiveEnv });
  } catch (error) {
    return failResult(error && error.message ? error.message : "ambiente efetivo do Core inválido");
  }

  const coreCwd = path.join(coreRoot, "apps", "api");
  const stateDirValue =
    typeof effectiveEnv.KORRELO_STATE_DIR === "string" && effectiveEnv.KORRELO_STATE_DIR.trim()
      ? effectiveEnv.KORRELO_STATE_DIR.trim()
      : path.join(home, ".korrelo");
  const effectiveStateDir = path.isAbsolute(stateDirValue)
    ? path.normalize(stateDirValue)
    : path.resolve(coreCwd, stateDirValue);

  if (!pathEqual(database.databasePath, config.coreDbPath)) mismatches.push("DATABASE_URL");
  if (!pathEqual(workerPaths.workerLockPath, config.workerLockPath)) mismatches.push("KORRELO_LOCK_DIR");
  if (!pathEqual(workerPaths.drainPath, config.drainFilePath)) mismatches.push("KORRELO_DRAIN_FILE");
  if (config.stateDir && !pathEqual(effectiveStateDir, config.stateDir)) mismatches.push("KORRELO_STATE_DIR");

  if (mismatches.length > 0) {
    return {
      ok: false,
      reason: `ambiente do executor diverge do processo PM2 (${[...new Set(mismatches)].join(", ")})`,
      mismatches: [...new Set(mismatches)],
      pm2App,
    };
  }

  return {
    ok: true,
    reason: null,
    mismatches: [],
    pm2App,
    // Só caminhos operacionais; nenhum valor sensível.
    checked: {
      databasePath: database.databasePath,
      workerLockPath: workerPaths.workerLockPath,
      drainPath: workerPaths.drainPath,
      stateDir: effectiveStateDir,
      coreCwd: expectedCwd,
    },
  };
}

module.exports = {
  readDotenvFile,
  resolveEffectiveCoreEnv,
  resolveWorkerPaths,
  resolveCoreDatabasePath,
  countActiveDeploysReadOnly,
  sqliteFileFromDatabaseUrl,
  samePath,
  verifyCoreProcessEnvironment,
};
