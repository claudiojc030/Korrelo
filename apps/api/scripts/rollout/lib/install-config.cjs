"use strict";

/**
 * Configuração genérica da instalação.
 *
 * O arquivo local vive FORA do repositório Git (por padrão
 * ~/.korrelo/install-config.json, ou KORRELO_INSTALL_CONFIG). O arquivo
 * versionado é apenas um exemplo/default genérico sem nomes de projetos.
 *
 * Toda validação é fail-closed: schema inválido, permissão frouxa, JSON
 * ilegível ou arquivo obrigatório ausente bloqueiam a atualização.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_CONFIG = Object.freeze({
  version: 1,
  protectedContainers: [],
  healthChecks: [],
  pm2Apps: ["korrelo-api", "korrelo-web"],
  apiHealthUrl: "http://127.0.0.1:3001/health",
  webHealthUrl: "http://127.0.0.1:3000/",
});

const PHASES = ["before", "during", "after"];
const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_LIST = 100;

function fail(message) {
  const error = new Error(`configuração da instalação inválida: ${message}`);
  error.code = "INVALID_INSTALL_CONFIG";
  return error;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateHttpUrl(value, field, { allowCredentials = false } = {}) {
  if (typeof value !== "string" || !value.trim()) throw fail(`${field} deve ser URL http/https`);
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw fail(`${field} não é uma URL válida`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw fail(`${field} deve usar http ou https`);
  }
  if (!allowCredentials && (url.username || url.password)) {
    throw fail(`${field} não pode conter credenciais`);
  }
  return url.toString();
}

function validateContainerName(name, field) {
  if (typeof name !== "string" || !CONTAINER_RE.test(name.trim())) {
    throw fail(`${field} deve ser um nome de container válido`);
  }
  return name.trim();
}

function validateHealthCheck(raw, index) {
  const field = `healthChecks[${index}]`;
  if (!isPlainObject(raw)) throw fail(`${field} deve ser objeto`);
  const allowed = new Set(["id", "url", "required", "timeoutMs", "phases"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw fail(`${field} contém campo desconhecido: ${key}`);
  }
  if (typeof raw.id !== "string" || !ID_RE.test(raw.id.trim())) {
    throw fail(`${field}.id inválido`);
  }
  const url = validateHttpUrl(raw.url, `${field}.url`);
  const required = raw.required === undefined ? true : raw.required;
  if (typeof required !== "boolean") throw fail(`${field}.required deve ser booleano`);
  const timeoutMs = raw.timeoutMs === undefined ? 8_000 : raw.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000) {
    throw fail(`${field}.timeoutMs deve ser inteiro entre 100 e 120000`);
  }
  const phases = raw.phases === undefined ? [...PHASES] : raw.phases;
  if (!Array.isArray(phases) || phases.length === 0) {
    throw fail(`${field}.phases deve ser lista não vazia`);
  }
  const normalizedPhases = [];
  for (const phase of phases) {
    if (!PHASES.includes(phase)) throw fail(`${field}.phases contém fase inválida: ${phase}`);
    if (!normalizedPhases.includes(phase)) normalizedPhases.push(phase);
  }
  return {
    id: raw.id.trim(),
    url,
    required,
    timeoutMs,
    phases: normalizedPhases,
  };
}

function normalizeLegacyConfig(raw) {
  // Formato antigo do rollout.config.json (projects, api/webHealthUrl e
  // eventual(is) campo(s) *HealthUrl de healthcheck externo). Campos
  // desconhecidos continuam bloqueando (schema estrito).
  if (!isPlainObject(raw)) throw fail("raiz deve ser objeto");
  const allowedLegacy = new Set([
    "projects",
    "pm2Apps",
    "apiHealthUrl",
    "webHealthUrl",
    "paths",
    "update",
    "notes",
  ]);
  for (const key of Object.keys(raw)) {
    if (allowedLegacy.has(key)) continue;
    if (/^[A-Za-z][A-Za-z0-9]*HealthUrl$/.test(key)) continue;
    throw fail(`campo desconhecido: ${key}`);
  }
  const out = {
    version: 1,
    protectedContainers: [],
    healthChecks: [],
    pm2Apps: DEFAULT_CONFIG.pm2Apps,
    apiHealthUrl: DEFAULT_CONFIG.apiHealthUrl,
    webHealthUrl: DEFAULT_CONFIG.webHealthUrl,
  };
  if (Array.isArray(raw.projects)) {
    out.protectedContainers = raw.projects.map((item, index) => {
      const name = typeof item === "string" ? item : item?.name;
      return validateContainerName(name, `projects[${index}]`);
    });
  }
  if (Array.isArray(raw.pm2Apps)) out.pm2Apps = raw.pm2Apps;
  if (raw.apiHealthUrl !== undefined) out.apiHealthUrl = raw.apiHealthUrl;
  if (raw.webHealthUrl !== undefined) out.webHealthUrl = raw.webHealthUrl;
  for (const [key, value] of Object.entries(raw)) {
    if (key === "apiHealthUrl" || key === "webHealthUrl") continue;
    if (/^[A-Za-z][A-Za-z0-9]*HealthUrl$/.test(key) && typeof value === "string" && value.trim()) {
      const prefix = key.slice(0, -"HealthUrl".length).toLowerCase() || "external";
      out.healthChecks.push({
        id: prefix,
        url: value,
        required: true,
        timeoutMs: 8_000,
        phases: [...PHASES],
      });
    }
  }
  if (raw.paths !== undefined) out.paths = raw.paths;
  if (raw.update !== undefined) out.update = raw.update;
  if (Array.isArray(raw.notes)) out.notes = raw.notes;
  return out;
}

function validateConfig(input) {
  if (!isPlainObject(input)) throw fail("raiz deve ser objeto");
  const raw = input.version === 1 || input.healthChecks !== undefined || input.protectedContainers !== undefined
    ? input
    : normalizeLegacyConfig(input);
  if (raw.version !== 1) throw fail("version deve ser 1");

  const allowed = new Set([
    "version",
    "protectedContainers",
    "healthChecks",
    "pm2Apps",
    "apiHealthUrl",
    "webHealthUrl",
    "paths",
    "update",
    "notes",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw fail(`campo desconhecido: ${key}`);
  }

  const protectedRaw = raw.protectedContainers ?? [];
  if (!Array.isArray(protectedRaw) || protectedRaw.length > MAX_LIST) {
    throw fail("protectedContainers deve ser lista");
  }
  const protectedContainers = [];
  for (let i = 0; i < protectedRaw.length; i += 1) {
    const name = validateContainerName(protectedRaw[i], `protectedContainers[${i}]`);
    if (!protectedContainers.includes(name)) protectedContainers.push(name);
  }

  const checksRaw = raw.healthChecks ?? [];
  if (!Array.isArray(checksRaw) || checksRaw.length > MAX_LIST) {
    throw fail("healthChecks deve ser lista");
  }
  const healthChecks = checksRaw.map(validateHealthCheck);
  const ids = new Set();
  for (const check of healthChecks) {
    if (ids.has(check.id)) throw fail(`healthChecks.id duplicado: ${check.id}`);
    ids.add(check.id);
  }

  const pm2Raw = raw.pm2Apps ?? DEFAULT_CONFIG.pm2Apps;
  if (!Array.isArray(pm2Raw) || pm2Raw.length === 0 || pm2Raw.length > 20) {
    throw fail("pm2Apps deve ser lista não vazia");
  }
  const pm2Apps = [];
  for (const app of pm2Raw) {
    if (typeof app !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(app.trim())) {
      throw fail("pm2Apps contém nome inválido");
    }
    if (!pm2Apps.includes(app.trim())) pm2Apps.push(app.trim());
  }

  const apiHealthUrl = validateHttpUrl(raw.apiHealthUrl ?? DEFAULT_CONFIG.apiHealthUrl, "apiHealthUrl");
  const webHealthUrl = validateHttpUrl(raw.webHealthUrl ?? DEFAULT_CONFIG.webHealthUrl, "webHealthUrl");

  const paths = {};
  if (raw.paths !== undefined) {
    if (!isPlainObject(raw.paths)) throw fail("paths deve ser objeto");
    const allowedPaths = new Set(["coreEnvPath", "coreBackupDir", "artifactBackupDir", "statusDir"]);
    for (const [key, value] of Object.entries(raw.paths)) {
      if (!allowedPaths.has(key)) throw fail(`paths contém campo desconhecido: ${key}`);
      if (typeof value !== "string" || !value.trim() || value.includes("\u0000")) {
        throw fail(`paths.${key} inválido`);
      }
      paths[key] = value.trim();
    }
  }

  let update;
  if (raw.update !== undefined) {
    if (!isPlainObject(raw.update)) throw fail("update deve ser objeto");
    const allowedUpdate = new Set(["channel", "trustedTagSigners"]);
    for (const key of Object.keys(raw.update)) {
      if (!allowedUpdate.has(key)) throw fail(`update contém campo desconhecido: ${key}`);
    }
    const channel = raw.update.channel ?? "stable";
    if (channel !== "stable" && channel !== "candidate") {
      throw fail("update.channel deve ser stable ou candidate");
    }
    const signersRaw = raw.update.trustedTagSigners ?? [];
    if (!Array.isArray(signersRaw)) throw fail("update.trustedTagSigners deve ser lista");
    const trustedTagSigners = [];
    for (const signer of signersRaw) {
      if (typeof signer !== "string" || !signer.trim() || signer.length > 512 || signer.includes("\u0000")) {
        throw fail("update.trustedTagSigners contém valor inválido");
      }
      const normalized = signer.replace(/\s+/g, "").toUpperCase();
      if (!/^[0-9A-F]{40}$|^[0-9A-F]{64}$/.test(normalized)) {
        throw fail("update.trustedTagSigners deve conter fingerprints OpenPGP completos (40 ou 64 hex)");
      }
      if (!trustedTagSigners.includes(normalized)) trustedTagSigners.push(normalized);
    }
    update = { channel, trustedTagSigners };
  }

  return {
    version: 1,
    protectedContainers,
    healthChecks,
    pm2Apps,
    apiHealthUrl,
    webHealthUrl,
    ...(Object.keys(paths).length > 0 ? { paths } : {}),
    ...(update ? { update } : {}),
  };
}

function resolveConfigPath({ coreRoot, env = process.env, home = os.homedir() } = {}) {
  const coreCwd = path.join(coreRoot, "apps", "api");
  const explicit = env.KORRELO_INSTALL_CONFIG;
  const stateDir =
    typeof env.KORRELO_STATE_DIR === "string" && env.KORRELO_STATE_DIR.trim()
      ? env.KORRELO_STATE_DIR.trim()
      : path.join(home, ".korrelo");
  const rawPath =
    typeof explicit === "string" && explicit.trim()
      ? explicit.trim()
      : path.join(stateDir, "install-config.json");
  const absolute = path.isAbsolute(rawPath) ? path.normalize(rawPath) : path.resolve(coreCwd, rawPath);
  return {
    configPath: absolute,
    explicit: typeof explicit === "string" && explicit.trim().length > 0,
    required:
      (typeof explicit === "string" && explicit.trim().length > 0) ||
      env.KORRELO_INSTALL_CONFIG_REQUIRED === "1",
  };
}

function assertRestrictedPermissions(configPath) {
  if (process.platform === "win32") return;
  let stat;
  try {
    stat = fs.statSync(configPath);
  } catch {
    throw fail("não foi possível inspecionar permissões do arquivo local");
  }
  if ((stat.mode & 0o077) !== 0) {
    throw fail("arquivo de configuração local deve ter permissão restrita (ex.: 0600)");
  }
}

/**
 * Carrega a configuração local. Ausência só é aceita quando o caminho não
 * foi exigido explicitamente; nesse caso usa os defaults genéricos.
 */
function loadInstallConfig({ coreRoot, env = process.env, home = os.homedir() } = {}) {
  if (!coreRoot) throw fail("coreRoot ausente");
  const resolved = resolveConfigPath({ coreRoot, env, home });
  if (!fs.existsSync(resolved.configPath)) {
    if (resolved.required) {
      throw fail(`arquivo local obrigatório ausente: ${resolved.configPath}`);
    }
    return {
      config: { ...DEFAULT_CONFIG, protectedContainers: [], healthChecks: [], pm2Apps: [...DEFAULT_CONFIG.pm2Apps] },
      source: "defaults",
      configPath: resolved.configPath,
      exists: false,
    };
  }
  assertRestrictedPermissions(resolved.configPath);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(resolved.configPath, "utf-8").replace(/^\uFEFF/, ""));
  } catch {
    throw fail("arquivo local não é JSON válido");
  }
  const config = validateConfig(raw);
  return {
    config,
    source: "local",
    configPath: resolved.configPath,
    exists: true,
    legacy: !(isPlainObject(raw) && raw.version === 1),
  };
}

function loadLegacyConfigFile(filePath) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, ""));
  } catch {
    throw fail("configuração legada ilegível ou JSON inválido");
  }
  return validateConfig(raw);
}

function healthChecksForPhase(config, phase) {
  return (config.healthChecks ?? []).filter((check) => check.phases.includes(phase));
}

module.exports = {
  DEFAULT_CONFIG,
  PHASES,
  fail,
  validateConfig,
  normalizeLegacyConfig,
  resolveConfigPath,
  loadInstallConfig,
  loadLegacyConfigFile,
  healthChecksForPhase,
};
