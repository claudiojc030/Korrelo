#!/usr/bin/env bash
# Korrelo — diagnóstico SOMENTE LEITURA da VPS (executar como usuário do Core, não root).
# Não altera repositório, config, banco, fila, containers, PM2, locks ou drain.
# Cria apenas um diretório de evidências em ~/korrelo-release-ops-XXXXXX.
set -euo pipefail

REPO="${KORRELO_REPO:-$HOME/korrelo}"
CANDIDATE_SHA="1a0b38a4fe9f971e042c2a5d0a51c228746c4c07"
CANDIDATE_TREE="b62929baa845b378630f88be9b9551e48aac9655"

if ! git -C "$REPO" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "ABORT: checkout Git do Korrelo não encontrado em $REPO" >&2
  exit 1
fi

BASE="$(mktemp -d "$HOME/korrelo-release-ops-XXXXXX")"
chmod 700 "$BASE"
export REPO BASE CANDIDATE_SHA CANDIDATE_TREE
echo "BASE=$BASE"

cat > "$BASE/capture-containers.cjs" <<'NODE'
"use strict";
const fs = require("node:fs");
const cp = require("node:child_process");
const [configPath, legacyPath, outPath] = process.argv.slice(2);
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch { return null; }
}
function namesFrom(cfg) {
  if (!cfg || typeof cfg !== "object") return [];
  if (Array.isArray(cfg.protectedContainers)) return cfg.protectedContainers.filter((n) => typeof n === "string");
  if (Array.isArray(cfg.projects)) return cfg.projects.map((p) => (typeof p === "string" ? p : p && p.name)).filter(Boolean);
  return [];
}
const cfg = readJson(configPath);
const legacy = readJson(legacyPath);
const names = new Set([...namesFrom(cfg), ...namesFrom(legacy)]);
const ps = cp.spawnSync("docker", ["ps", "-a", "--format", "{{.Names}}"], { encoding: "utf8", timeout: 15000 });
const discovered = String(ps.stdout || "").split(/\r?\n/).map((s) => s.trim())
  .filter((n) => n && /(mesatta|evolution)/i.test(n));
for (const n of discovered) names.add(n);
const containers = {};
for (const name of [...names].sort()) {
  let list = [];
  const byLabel = cp.spawnSync("docker", ["ps", "-a", "--filter", `label=com.docker.compose.project=${name}`, "--format", "{{.Names}}"], { encoding: "utf8", timeout: 15000 });
  if (byLabel.status === 0) list = String(byLabel.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (const target of [...new Set([name, ...list])]) {
    const insp = cp.spawnSync("docker", ["inspect", target], { encoding: "utf8", timeout: 15000 });
    if (insp.status !== 0) { containers[target] = { missing: true }; continue; }
    try {
      const raw = JSON.parse(String(insp.stdout || ""))[0];
      containers[target] = {
        id: raw.Id,
        image: raw.Config && raw.Config.Image,
        status: raw.State && raw.State.Status,
        running: raw.State && raw.State.Running,
        startedAt: raw.State && raw.State.StartedAt,
        restarts: raw.RestartCount,
        health: raw.State && raw.State.Health ? raw.State.Health.Status : null,
        memoryLimitBytes: raw.HostConfig ? raw.HostConfig.Memory : null,
        restartPolicy: raw.HostConfig && raw.HostConfig.RestartPolicy ? raw.HostConfig.RestartPolicy.Name : null,
        networks: Object.keys((raw.NetworkSettings && raw.NetworkSettings.Networks) || {}).sort(),
        ports: Object.keys((raw.NetworkSettings && raw.NetworkSettings.Ports) || {}).sort(),
      };
    } catch { containers[target] = { missing: true }; }
  }
}
const out = { capturedAt: new Date().toISOString(), protectedContainers: [...names].sort(), containers };
if (outPath) {
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(outPath, 0o600);
}
console.log(JSON.stringify(out, null, 2));
NODE

cat > "$BASE/diagnostico.cjs" <<'NODE'
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const cp = require("node:child_process");
const [repoArg, baseArg, candidateSha, candidateTree] = process.argv.slice(2);
const HOME = os.homedir();
const repo = path.resolve(repoArg);
const base = path.resolve(baseArg);
const coreCwd = path.join(repo, "apps", "api");
const ALLOW = new Set(["DATABASE_URL", "KORRELO_INSTALL_CONFIG", "KORRELO_STATE_DIR", "KORRELO_LOCK_DIR", "KORRELO_DRAIN_FILE", "KORRELO_BUILD_EXCLUSIVE_FILE", "KORRELO_BUILD_PROFILE", "KORRELO_BUILD_EXTENDED_AUTHORIZED", "KORRELO_BUILDKIT_MEMORY_MB", "KORRELO_BUILDKIT_CPU_PERCENT", "KORRELO_BUILD_AUTO", "KORRELO_BUILD_LOW_MEMORY", "KORRELO_AUTO_BUILD_LOW_MEMORY_MB", "KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB", "KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB", "KORRELO_AUTO_BUILD_V8_POOL_SIZE", "KORRELO_SEQUENTIAL_PROJECTS", "KORRELO_SEQUENTIAL_BUILD", "KORRELO_BUILD_ADMISSION_DISABLED"]);
function run(cmd, args, timeout = 15000) {
  const r = cp.spawnSync(cmd, args, { encoding: "utf8", timeout, maxBuffer: 8 * 1024 * 1024 });
  return { ok: r.status === 0 && !r.error, code: r.status, stdout: String(r.stdout || "").trim(), error: r.error ? String(r.error.message) : null };
}
function unquote(v) {
  const s = String(v ?? "").trim();
  return s.length >= 2 && ((s[0] === '"' && s.at(-1) === '"') || (s[0] === "'" && s.at(-1) === "'")) ? s.slice(1, -1) : s;
}
function readDotenv(file) {
  const out = {};
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); } catch { return out; }
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim().replace(/^export\s+/, "");
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i <= 0) continue;
    const key = t.slice(0, i).trim();
    if (ALLOW.has(key)) out[key] = unquote(t.slice(i + 1));
  }
  return out;
}
function readProcEnv(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return { readable: false, values: {} };
  try {
    const raw = fs.readFileSync(`/proc/${pid}/environ`).toString("utf8");
    const values = {};
    for (const item of raw.split("\0")) {
      const i = item.indexOf("=");
      if (i <= 0) continue;
      const key = item.slice(0, i);
      if (ALLOW.has(key)) values[key] = item.slice(i + 1);
    }
    return { readable: true, values };
  } catch { return { readable: false, values: {} }; }
}
function resolvePath(value, baseDir) {
  const v = String(value || "").trim();
  if (!v) return null;
  if (v === "~") return HOME;
  if (v.startsWith("~/") || v.startsWith("~\\")) return path.join(HOME, v.slice(2));
  return path.isAbsolute(v) ? path.normalize(v) : path.resolve(baseDir, v);
}
function redactUrl(raw) {
  try {
    const u = new URL(String(raw));
    u.username = ""; u.password = ""; u.search = ""; u.hash = "";
    return u.toString();
  } catch { return "url inválida"; }
}
function curlOk(url, timeoutMs = 8000) {
  const sec = Math.max(1, Math.ceil((Number(timeoutMs) || 8000) / 1000));
  const r = run("curl", ["-fsS", "-o", "/dev/null", "--max-time", String(sec), String(url)], sec * 1000 + 5000);
  return { ok: r.ok, code: r.code };
}
function extractConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("config não é objeto");
  const out = {
    mode: raw.version === 1 || raw.healthChecks !== undefined || raw.protectedContainers !== undefined ? "v1" : "legacy",
    protectedContainers: [],
    healthChecks: [],
    pm2Apps: Array.isArray(raw.pm2Apps) ? raw.pm2Apps : ["korrelo-api", "korrelo-web"],
    apiHealthUrl: typeof raw.apiHealthUrl === "string" ? raw.apiHealthUrl : "http://127.0.0.1:3001/health",
    webHealthUrl: typeof raw.webHealthUrl === "string" ? raw.webHealthUrl : "http://127.0.0.1:3000/",
    paths: raw.paths && typeof raw.paths === "object" ? raw.paths : {},
    update: raw.update && typeof raw.update === "object" ? raw.update : null,
  };
  if (Array.isArray(raw.protectedContainers)) out.protectedContainers = raw.protectedContainers.filter((x) => typeof x === "string");
  else if (Array.isArray(raw.projects)) out.protectedContainers = raw.projects.map((p) => (typeof p === "string" ? p : p && p.name)).filter(Boolean);
  if (Array.isArray(raw.healthChecks)) {
    for (const c of raw.healthChecks) {
      if (!c || typeof c !== "object" || typeof c.id !== "string" || typeof c.url !== "string") continue;
      out.healthChecks.push({
        id: c.id, url: c.url, required: c.required !== false,
        timeoutMs: Number(c.timeoutMs) || 8000,
        phases: Array.isArray(c.phases) ? c.phases : ["before", "during", "after"],
      });
    }
  }
  for (const [key, value] of Object.entries(raw)) {
    if (key === "apiHealthUrl" || key === "webHealthUrl") continue;
    if (/^[A-Za-z][A-Za-z0-9]*HealthUrl$/.test(key) && typeof value === "string" && value.trim()) {
      out.healthChecks.push({ id: key.slice(0, -"HealthUrl".length).toLowerCase(), url: value, required: true, timeoutMs: 8000, phases: ["before", "during", "after"] });
    }
  }
  return out;
}
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === "EPERM"; }
}
function inspectLock(file, label) {
  if (!fs.existsSync(file)) return { label, path: file, exists: false };
  const st = fs.statSync(file);
  let record = null;
  try { record = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  const pid = record && Number.isSafeInteger(Number(record.pid)) ? Number(record.pid) : null;
  return { label, path: file, exists: true, size: st.size, mtime: st.mtime.toISOString(), pid, pidAlive: pid ? alive(pid) : null, state: record && pid ? (alive(pid) ? "live" : "dead") : "invalid" };
}
function inspectDrain(file) {
  if (!fs.existsSync(file)) return { path: file, exists: false, state: "missing" };
  let r = null;
  try { r = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  if (!r || typeof r !== "object") return { path: file, exists: true, state: "invalid" };
  return {
    path: file, exists: true, state: "present",
    owner: r.owner ?? null, pid: Number.isSafeInteger(Number(r.pid)) ? Number(r.pid) : null,
    pidAlive: Number.isSafeInteger(Number(r.pid)) ? alive(Number(r.pid)) : null,
    persistent: r.persistent === true, recoveryRequired: r.recoveryRequired === true,
    reason: typeof r.reason === "string" ? r.reason.slice(0, 200) : null,
    recoveryReason: typeof r.recoveryReason === "string" ? r.recoveryReason.slice(0, 200) : null,
    expiresAt: r.expiresAt ?? null,
  };
}
function parseMeminfo() {
  const values = {};
  try {
    for (const line of fs.readFileSync("/proc/meminfo", "utf8").split(/\r?\n/)) {
      const m = /^([A-Za-z0-9_()]+):\s+(\d+)\s+kB/.exec(line);
      if (m) values[m[1]] = Number(m[2]);
    }
  } catch {}
  const mb = (k) => (typeof k === "number" ? Math.round((k / 1024) * 10) / 10 : null);
  return { memTotalMb: mb(values.MemTotal), memAvailableMb: mb(values.MemAvailable), swapTotalMb: mb(values.SwapTotal), swapFreeMb: mb(values.SwapFree), swapUsedMb: typeof values.SwapTotal === "number" && typeof values.SwapFree === "number" ? mb(values.SwapTotal - values.SwapFree) : null };
}
function sampleCpuMs(ms = 400) {
  const read = () => {
    try {
      const parts = fs.readFileSync("/proc/stat", "utf8").split(/\r?\n/)[0].trim().split(/\s+/).slice(1).map(Number);
      const idle = (parts[3] || 0) + (parts[4] || 0);
      const total = parts.reduce((a, b) => a + b, 0);
      return { idle, total };
    } catch { return null; }
  };
  const a = read();
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {}
  const b = read();
  if (!a || !b || b.total <= a.total) return null;
  const busy = 100 * (1 - (b.idle - a.idle) / (b.total - a.total));
  return Math.round(busy * 10) / 10;
}
function readPressure() {
  try { return fs.readFileSync("/proc/pressure/memory", "utf8").trim(); } catch { return null; }
}
function diskInfo(p) {
  try {
    const s = fs.statfsSync(p);
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    return { totalGb: Math.round((total / 1e9) * 100) / 100, freeGb: Math.round((free / 1e9) * 100) / 100 };
  } catch { return null; }
}
const report = { generatedAt: new Date().toISOString(), readOnly: true, secretsPrinted: false };
try {
  report.git = {
    repo,
    head: run("git", ["-C", repo, "rev-parse", "HEAD"]).stdout || null,
    branch: run("git", ["-C", repo, "branch", "--show-current"]).stdout || "(detached)",
    status: run("git", ["-C", repo, "status", "--porcelain"]).stdout || "",
    candidatePresent: run("git", ["-C", repo, "cat-file", "-e", `${candidateSha}^{commit}`]).ok,
  };
  if (report.git.head) report.git.headTree = run("git", ["-C", repo, "rev-parse", "HEAD^{tree}"]).stdout || null;
  if (report.git.candidatePresent) {
    const anc = run("git", ["-C", repo, "merge-base", "--is-ancestor", report.git.head, candidateSha]);
    report.git.headIsAncestorOfCandidate = anc.ok;
    const candTree = run("git", ["-C", repo, "rev-parse", `${candidateSha}^{tree}`]).stdout || null;
    report.git.candidateTreeMatches = candTree === candidateTree;
  } else report.git.headIsAncestorOfCandidate = null;
  report.git.headMatchesCandidate = report.git.head === candidateSha;
  report.git.headTreeMatchesCandidate = report.git.headTree === candidateTree;
  report.git.trackedOrUntracked = report.git.status ? report.git.status.split(/\r?\n/).slice(0, 50) : [];
} catch (e) { report.git = { error: String(e.message) }; }

report.runtime = {
  node: run("node", ["-v"]).stdout, npm: run("npm", ["-v"]).stdout, pm2: run("pm2", ["-v"]).stdout,
  checkRuntimeScript: (() => { const r = run("bash", [path.join(repo, "scripts", "check-runtime.sh")]); return { ok: r.ok, code: r.code, output: (r.stdout || "").split(/\r?\n/).slice(0, 8) }; })(),
};

let pm2List = [];
try { pm2List = JSON.parse(run("pm2", ["jlist"], 20000).stdout || "[]"); } catch {}
const pm2Safe = Array.isArray(pm2List) ? pm2List.map((item) => {
  const e = (item && item.pm2_env) || {};
  return { name: item && item.name, pid: item && item.pid, status: e.status, pm_cwd: e.pm_cwd, pm_exec_path: e.pm_exec_path, restarts: e.restart_time, username: e.username, pm_uptime: e.pm_uptime };
}) : [];
report.pm2 = { processes: pm2Safe };

const baseDotEnvPath = path.join(repo, "apps", "api", ".env");
const baseDotEnv = readDotenv(baseDotEnvPath);
const initialApp = pm2List.find((x) => x && x.name === "korrelo-api") || pm2List[0];
const initialPm2Env = {};
if (initialApp && initialApp.pm2_env) {
  const e = initialApp.pm2_env; const nested = (e.env && typeof e.env === "object") ? e.env : {};
  for (const key of ALLOW) {
    const v = Object.prototype.hasOwnProperty.call(e, key) ? e[key] : nested[key];
    if (typeof v === "string" && v.trim()) initialPm2Env[key] = v;
  }
}
let effective = { ...baseDotEnv, ...initialPm2Env };
if (typeof process.env.KORRELO_INSTALL_CONFIG === "string" && process.env.KORRELO_INSTALL_CONFIG.trim()) effective.KORRELO_INSTALL_CONFIG = process.env.KORRELO_INSTALL_CONFIG.trim();
if (typeof process.env.KORRELO_STATE_DIR === "string" && process.env.KORRELO_STATE_DIR.trim()) effective.KORRELO_STATE_DIR = process.env.KORRELO_STATE_DIR.trim();
const stateDirInitial = effective.KORRELO_STATE_DIR ? resolvePath(effective.KORRELO_STATE_DIR, coreCwd) : path.join(HOME, ".korrelo");
const configPath = effective.KORRELO_INSTALL_CONFIG ? resolvePath(effective.KORRELO_INSTALL_CONFIG, coreCwd) : path.join(stateDirInitial, "install-config.json");
let rawConfig = null, configError = null;
try {
  if (fs.existsSync(configPath)) rawConfig = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
} catch (e) { configError = String(e.message); }
let cfg = null;
try { cfg = rawConfig ? extractConfig(rawConfig) : null; } catch (e) { configError = String(e.message); }
const legacyPath = path.join(repo, "apps", "api", "scripts", "rollout", "rollout.config.json");
let legacyCfg = null, legacyRaw = null;
try { legacyRaw = JSON.parse(fs.readFileSync(legacyPath, "utf8").replace(/^\uFEFF/, "")); legacyCfg = extractConfig(legacyRaw); } catch {}
const coreEnvPath = cfg ? resolvePath(cfg.paths && cfg.paths.coreEnvPath, repo) || baseDotEnvPath : baseDotEnvPath;
const dotenvFile = readDotenv(coreEnvPath);
effective = { ...dotenvFile, ...initialPm2Env };
if (typeof process.env.KORRELO_INSTALL_CONFIG === "string" && process.env.KORRELO_INSTALL_CONFIG.trim()) effective.KORRELO_INSTALL_CONFIG = process.env.KORRELO_INSTALL_CONFIG.trim();
if (typeof process.env.KORRELO_STATE_DIR === "string" && process.env.KORRELO_STATE_DIR.trim()) effective.KORRELO_STATE_DIR = process.env.KORRELO_STATE_DIR.trim();
const pm2AppName = cfg && Array.isArray(cfg.pm2Apps) && cfg.pm2Apps[0] ? cfg.pm2Apps[0] : "korrelo-api";
const app = pm2List.find((x) => x && x.name === pm2AppName) || initialApp;
report.pm2.coreApp = app ? { name: app.name, pid: app.pid, status: app.pm2_env && app.pm2_env.status, pm_cwd: app.pm2_env && app.pm2_env.pm_cwd } : null;
let pm2Env = initialPm2Env;
if (app && app.pm2_env) {
  pm2Env = {};
  const e = app.pm2_env; const nested = (e.env && typeof e.env === "object") ? e.env : {};
  for (const key of ALLOW) {
    const v = Object.prototype.hasOwnProperty.call(e, key) ? e[key] : nested[key];
    if (typeof v === "string" && v.trim()) pm2Env[key] = v;
  }
  effective = { ...dotenvFile, ...pm2Env };
  if (typeof process.env.KORRELO_INSTALL_CONFIG === "string" && process.env.KORRELO_INSTALL_CONFIG.trim()) effective.KORRELO_INSTALL_CONFIG = process.env.KORRELO_INSTALL_CONFIG.trim();
  if (typeof process.env.KORRELO_STATE_DIR === "string" && process.env.KORRELO_STATE_DIR.trim()) effective.KORRELO_STATE_DIR = process.env.KORRELO_STATE_DIR.trim();
}
const procEnv = readProcEnv(app ? app.pid : null);
report.pm2.processEnvironReadable = procEnv.readable;
report.pm2.presentEnvKeys = [...new Set([...Object.keys(pm2Env), ...Object.keys(procEnv.values)])].sort();
report.pm2.selectedNonSecretEnv = {
  KORRELO_BUILD_PROFILE: effective.KORRELO_BUILD_PROFILE ?? null,
  KORRELO_BUILD_EXTENDED_AUTHORIZED: effective.KORRELO_BUILD_EXTENDED_AUTHORIZED ? "set" : null,
  KORRELO_BUILDKIT_MEMORY_MB: effective.KORRELO_BUILDKIT_MEMORY_MB ?? null,
  KORRELO_BUILDKIT_CPU_PERCENT: effective.KORRELO_BUILDKIT_CPU_PERCENT ?? null,
  KORRELO_BUILD_AUTO: effective.KORRELO_BUILD_AUTO ?? null,
  KORRELO_BUILD_LOW_MEMORY: effective.KORRELO_BUILD_LOW_MEMORY ?? null,
  KORRELO_AUTO_BUILD_LOW_MEMORY_MB: effective.KORRELO_AUTO_BUILD_LOW_MEMORY_MB ?? null,
  KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB: effective.KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB ?? null,
  KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB: effective.KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB ?? null,
  KORRELO_AUTO_BUILD_V8_POOL_SIZE: effective.KORRELO_AUTO_BUILD_V8_POOL_SIZE ?? null,
  KORRELO_SEQUENTIAL_PROJECTS: effective.KORRELO_SEQUENTIAL_PROJECTS ?? null,
  KORRELO_SEQUENTIAL_BUILD: effective.KORRELO_SEQUENTIAL_BUILD ?? null,
  KORRELO_BUILD_ADMISSION_DISABLED: effective.KORRELO_BUILD_ADMISSION_DISABLED ? "set" : null,
  KORRELO_BUILD_EXCLUSIVE_FILE: effective.KORRELO_BUILD_EXCLUSIVE_FILE ?? null,
  KORRELO_LOCK_DIR: effective.KORRELO_LOCK_DIR ?? null,
  KORRELO_DRAIN_FILE: effective.KORRELO_DRAIN_FILE ?? null,
  KORRELO_STATE_DIR: effective.KORRELO_STATE_DIR ?? null,
};
const profile = effective.KORRELO_BUILD_PROFILE ? String(effective.KORRELO_BUILD_PROFILE).trim().toLowerCase() : null;
const extAuth = /^(1|true|yes|on)$/i.test(String(effective.KORRELO_BUILD_EXTENDED_AUTHORIZED || "").trim());
const mem = effective.KORRELO_BUILDKIT_MEMORY_MB ? String(effective.KORRELO_BUILDKIT_MEMORY_MB).trim() : null;
const cpu = effective.KORRELO_BUILDKIT_CPU_PERCENT ? String(effective.KORRELO_BUILDKIT_CPU_PERCENT).trim() : null;
report.profile = { profile: profile || "economy(default/legacy)", extendedAuthorized: extAuth, memoryMb: mem || "1024(default)", cpuPercent: cpu || "60(default)", economyOk: (!profile || profile === "economy") && !extAuth && (mem === null || mem === "1024") && (cpu === null || cpu === "60") };

const lockDir = resolvePath(effective.KORRELO_LOCK_DIR, coreCwd) || path.join(HOME, ".korrelo");
const drainPath = resolvePath(effective.KORRELO_DRAIN_FILE, coreCwd) || path.join(HOME, ".korrelo", "worker-drain");
const stateDir = resolvePath(effective.KORRELO_STATE_DIR, coreCwd) || path.join(HOME, ".korrelo");
const buildExclusiveFile =
  resolvePath(effective.KORRELO_BUILD_EXCLUSIVE_FILE, coreCwd) || path.join(HOME, ".korrelo", "build-exclusive.json");
let dbPath = null, dbError = null;
try {
  const rawUrl = String(effective.DATABASE_URL || "").trim();
  if (!rawUrl.startsWith("file:")) throw new Error("DATABASE_URL efetivo não é SQLite file:");
  let body = rawUrl.slice(5);
  const qi = body.indexOf("?"); if (qi >= 0) body = body.slice(0, qi);
  if (body.startsWith("//")) body = body.slice(2);
  if (!body) throw new Error("DATABASE_URL SQLite sem caminho");
  let p = decodeURIComponent(body);
  p = path.isAbsolute(p) ? path.normalize(p) : path.resolve(path.dirname(path.join(repo, "apps", "api", "prisma", "schema.prisma")), p);
  try { p = fs.realpathSync.native(p); } catch {}
  const st = fs.statSync(p);
  if (!st.isFile()) throw new Error("caminho SQLite não é arquivo regular");
  const fd = fs.openSync(p, "r"); const hdr = Buffer.alloc(16); const n = fs.readSync(fd, hdr, 0, 16, 0); fs.closeSync(fd);
  if (n !== 16 || hdr.toString("utf8") !== "SQLite format 3\0") throw new Error("cabeçalho SQLite inválido");
  dbPath = p;
} catch (e) { dbError = String(e.message); }
function configuredPath(v, fallback) { return resolvePath(v, repo) || fallback; }
const statusDir = configuredPath(cfg && cfg.paths && cfg.paths.statusDir, path.join(HOME, ".korrelo", "rollouts"));
const coreBackupDir = configuredPath(cfg && cfg.paths && cfg.paths.coreBackupDir, path.join(HOME, "korrelo-backups"));
const artifactBackupDir = configuredPath(cfg && cfg.paths && cfg.paths.artifactBackupDir, path.join(HOME, "korrelo-artifact-backups"));
const selfUpdateLockPath = path.join(HOME, ".korrelo", "self-update.lock");
const workerLockPath = path.join(lockDir, "deploy-worker.lock");

report.config = {
  configPath, exists: fs.existsSync(configPath), error: configError,
  permissions: fs.existsSync(configPath) ? ((fs.statSync(configPath).mode & 0o077) === 0 ? "restricted" : "TOO_OPEN") : null,
  source: cfg ? cfg.mode : "missing",
  protectedContainers: cfg ? cfg.protectedContainers : [],
  healthChecks: (cfg ? cfg.healthChecks : []).map((c) => ({ id: c.id, url: redactUrl(c.url), required: c.required, phases: c.phases, timeoutMs: c.timeoutMs })),
  pm2Apps: cfg ? cfg.pm2Apps : [],
  apiHealthUrl: cfg ? redactUrl(cfg.apiHealthUrl) : null,
  webHealthUrl: cfg ? redactUrl(cfg.webHealthUrl) : null,
  update: cfg && cfg.update ? { channel: cfg.update.channel ?? "stable", trustedTagSigners: Array.isArray(cfg.update.trustedTagSigners) ? cfg.update.trustedTagSigners.length : 0 } : null,
  paths: { coreEnvPath, statusDir, coreBackupDir, artifactBackupDir },
  legacyTracked: legacyCfg ? {
    path: legacyPath, protectedContainers: legacyCfg.protectedContainers,
    healthChecks: legacyCfg.healthChecks.map((c) => ({ id: c.id, url: redactUrl(c.url), required: c.required, phases: c.phases })),
  } : null,
  equivalencePreview: (() => {
    if (!cfg || !legacyCfg) return { ok: false, reason: "config local ou legado ausente" };
    const missingContainers = legacyCfg.protectedContainers.filter((n) => !cfg.protectedContainers.includes(n));
    const localUrls = new Set(cfg.healthChecks.map((c) => c.url));
    const missingChecks = legacyCfg.healthChecks.filter((c) => !localUrls.has(c.url)).map((c) => c.id);
    const hasMesatta = cfg.protectedContainers.some((n) => /mesatta/i.test(n));
    const hasEvolution = cfg.protectedContainers.some((n) => /evolution/i.test(n));
    return { ok: missingContainers.length === 0 && missingChecks.length === 0 && hasMesatta && hasEvolution, missingContainers, missingChecks, hasMesatta, hasEvolution };
  })(),
};
report.paths = {
  coreCwd, coreEnvPath, stateDir, statusDir, lockDir, workerLockPath, selfUpdateLockPath, drainPath,
  databasePath: dbPath, databaseError: dbError,
  coreBackupDir, artifactBackupDir,
  sources: { lockDir: effective.KORRELO_LOCK_DIR ? "env" : "default", drain: effective.KORRELO_DRAIN_FILE ? "env" : "default", stateDir: effective.KORRELO_STATE_DIR ? "env" : "default" },
};
report.locks = {
  worker: inspectLock(workerLockPath, "worker"),
  selfUpdate: inspectLock(selfUpdateLockPath, "self-update"),
};
report.drain = inspectDrain(drainPath);
report.queue = (() => {
  if (!dbPath) return { ok: false, reason: dbError || "SQLite efetivo desconhecido" };
  const q = run("sqlite3", ["-readonly", "-cmd", ".timeout 5000", dbPath, "SELECT status || '|' || COUNT(*) FROM DeployJob WHERE status IN ('queued','running') GROUP BY status ORDER BY status;"], 15000);
  if (!q.ok) return { ok: false, code: q.code, reason: "sqlite3 read-only falhou" };
  const counts = {};
  for (const line of q.stdout.split(/\r?\n/).filter(Boolean)) { const [status, n] = line.split("|"); counts[status] = Number(n); }
  const rows = run("sqlite3", ["-readonly", "-cmd", ".timeout 5000", dbPath, "SELECT id || '|' || projectId || '|' || status || '|' || COALESCE(stage,'') || '|' || attempt FROM DeployJob WHERE status IN ('queued','running') ORDER BY createdAt LIMIT 20;"], 15000);
  const active = rows.ok ? rows.stdout.split(/\r?\n/).filter(Boolean).map((l) => { const [id, projectId, status, stage, attempt] = l.split("|"); return { id, projectId, status, stage, attempt: Number(attempt) }; }) : [];
  const integrity = run("sqlite3", ["-readonly", "-cmd", ".timeout 5000", dbPath, "PRAGMA integrity_check;"], 15000);
  return { ok: true, counts, active, integrityCheck: integrity.ok ? integrity.stdout : null, integrityOk: integrity.ok && integrity.stdout === "ok" };
})();
report.system = {
  hostname: os.hostname(), uid: typeof process.getuid === "function" ? process.getuid() : null,
  cpuCount: os.cpus().length, loadavg: os.loadavg().map((n) => Math.round(n * 100) / 100), cpuBusyPercentSample: sampleCpuMs(400),
  memory: parseMeminfo(), psiMemory: readPressure(),
  diskRepo: diskInfo(repo), diskRoot: diskInfo("/"),
};
try {
  const apiUrl = cfg ? cfg.apiHealthUrl : "http://127.0.0.1:3001/health";
  const webUrl = cfg ? cfg.webHealthUrl : "http://127.0.0.1:3000/";
  report.health = { api: { url: redactUrl(apiUrl), ...curlOk(apiUrl, 6000) }, web: { url: redactUrl(webUrl), ...curlOk(webUrl, 6000) } };
  const allChecks = [...(cfg ? cfg.healthChecks : []), ...((legacyCfg && cfg) ? legacyCfg.healthChecks.filter((lc) => !cfg.healthChecks.some((c) => c.url === lc.url)) : [])];
  report.health.external = allChecks.map((c) => ({ id: c.id, url: redactUrl(c.url), required: c.required, phases: c.phases, ...curlOk(c.url, c.timeoutMs || 8000) }));
  const mesatta = allChecks.find((c) => /mesatta/i.test(c.id) || /mesatta/i.test(c.url));
  report.health.mesattaPublic = mesatta ? { configured: true, id: mesatta.id, url: redactUrl(mesatta.url), ...curlOk(mesatta.url, mesatta.timeoutMs || 8000) } : { configured: false, note: "URL pública do Mesatta não está configurada em healthChecks/*HealthUrl; não inventada pelo diagnóstico" };
} catch (e) { report.health = { error: String(e.message) }; }

const runtimeInfo = { ...report.paths, configPath, protectedContainers: cfg ? cfg.protectedContainers : [], legacyPath, profile: report.profile, pm2AppName, buildExclusiveFile };
fs.writeFileSync(path.join(base, "runtime-info.json"), JSON.stringify(runtimeInfo, null, 2) + "\n", { mode: 0o600 });
fs.chmodSync(path.join(base, "runtime-info.json"), 0o600);
const q = (s) => `'${String(s ?? "").replace(/'/g, `'\\''`)}'`;
const envLines = [
  `export REPO=${q(repo)}`, `export BASE=${q(base)}`, `export CONFIG=${q(configPath)}`,
  `export CANDIDATE_SHA=${q(candidateSha)}`, `export CANDIDATE_TREE=${q(candidateTree)}`,
  `export KORRELO_INSTALL_CONFIG=${q(configPath)}`,
  `export KORRELO_BUILD_EXCLUSIVE_FILE=${q(buildExclusiveFile)}`,
  `export KORRELO_STATE_DIR=${q(stateDir)}`,
  `export KORRELO_LOCK_DIR=${q(lockDir)}`,
  `export KORRELO_DRAIN_FILE=${q(drainPath)}`,
  dbPath ? `export DATABASE_URL=${q(`file:${dbPath}`)}` : "# DATABASE_URL não resolvido pelo diagnóstico",
  `export DB_PATH=${q(dbPath || "")}`, `export WORKER_LOCK_PATH=${q(workerLockPath)}`,
  `export SELF_UPDATE_LOCK_PATH=${q(selfUpdateLockPath)}`, `export DRAIN_PATH=${q(drainPath)}`,
  `export STATE_DIR=${q(stateDir)}`, `export STATUS_DIR=${q(statusDir)}`,
  `export CORE_BACKUP_DIR=${q(coreBackupDir)}`, `export ARTIFACT_BACKUP_DIR=${q(artifactBackupDir)}`,
  `export CORE_ENV_PATH=${q(coreEnvPath)}`,
];
fs.writeFileSync(path.join(base, "runtime-env.sh"), envLines.join("\n") + "\n", { mode: 0o600 });
fs.chmodSync(path.join(base, "runtime-env.sh"), 0o600);
const cap = run("node", [path.join(base, "capture-containers.cjs"), configPath, legacyPath, path.join(base, "containers-before.json")], 30000);
report.containers = cap.ok ? JSON.parse(fs.readFileSync(path.join(base, "containers-before.json"), "utf8")) : { error: "captura de containers falhou", code: cap.code };
console.log(JSON.stringify(report, null, 2));
NODE

node "$BASE/diagnostico.cjs" "$REPO" "$BASE" "$CANDIDATE_SHA" "$CANDIDATE_TREE" > "$BASE/diagnostico.json"
chmod 600 "$BASE/diagnostico.json"
cat "$BASE/diagnostico.json"
echo
echo "DIAGNOSTICO_SOMENTE_LEITURA_OK base=$BASE"

# Extras somente leitura desta entrega: estado do projeto Mesatta e arquivo da
# janela exclusiva residual (sem segredos; sem alterar nada).
(
set -euo pipefail
source "$BASE/runtime-env.sh"
node - "$BASE" <<'NODE'
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");
const base = process.argv[2];
const info = JSON.parse(fs.readFileSync(path.join(base, "runtime-info.json"), "utf8"));
const out = { generatedAt: new Date().toISOString(), readOnly: true, secretsPrinted: false };
const windowPath = info.buildExclusiveFile || path.join(os.homedir(), ".korrelo", "build-exclusive.json");
const wi = { path: windowPath, exists: fs.existsSync(windowPath), readable: false, snapshot: null };
if (wi.exists) {
  try {
    const parsed = JSON.parse(fs.readFileSync(windowPath, "utf8"));
    wi.readable = true;
    wi.snapshot = {
      state: typeof parsed?.state === "string" ? parsed.state : null,
      allowedProjectId: typeof parsed?.allowedProjectId === "string" ? parsed.allowedProjectId : null,
      authorizedJobId: typeof parsed?.authorizedJobId === "string" ? parsed.authorizedJobId : null,
      profile: typeof parsed?.profile === "string" ? parsed.profile : null,
      updatedAt: typeof parsed?.updatedAt === "string" ? parsed.updatedAt : null,
      reason: typeof parsed?.reason === "string" ? parsed.reason.slice(0, 200) : null,
    };
  } catch (e) { wi.error = String(e.message); }
}
out.buildExclusiveWindowFile = wi;
const db = info.databasePath || process.env.DB_PATH;
const projects = [];
if (db && fs.existsSync(db)) {
  const r = cp.spawnSync("sqlite3", [
    "-readonly", "-cmd", ".timeout 5000", "-separator", "|", db,
    "SELECT id, name, COALESCE(containerName,''), COALESCE(assignedPort,''), COALESCE(status,''), COALESCE(lastDeployStatus,''), COALESCE(currentImage,''), COALESCE(previousImage,''), COALESCE(customDomain,''), COALESCE(domainSslStatus,''), COALESCE(skipStagingTest,''), COALESCE(autoDeployEnabled,''), COALESCE(deployBranch,''), COALESCE(productionMemoryLimitMb,''), COALESCE(stagingMemoryLimitMb,''), COALESCE(memoryLimitMb,'') FROM Project WHERE lower(name) LIKE '%mesatta%' OR COALESCE(containerName,'') LIKE '%mesatta%' ORDER BY name LIMIT 10;",
  ], { encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024 });
  if (r.status !== 0) out.projectsError = String(r.stderr || r.error || "sqlite3 falhou").slice(0, 400);
  else {
    for (const line of String(r.stdout || "").split(/\r?\n/).filter(Boolean)) {
      const [id, name, containerName, assignedPort, status, lastDeployStatus, currentImage, previousImage, customDomain, domainSslStatus, skipStagingTest, autoDeployEnabled, deployBranch, productionMemoryLimitMb, stagingMemoryLimitMb, memoryLimitMb] = line.split("|");
      projects.push({ id, name, containerName, assignedPort: Number(assignedPort) || null, status, lastDeployStatus, currentImage, previousImage, customDomain, domainSslStatus, skipStagingTest: skipStagingTest === "1" || skipStagingTest === "true", autoDeployEnabled: autoDeployEnabled === "1" || autoDeployEnabled === "true", deployBranch, productionMemoryLimitMb, stagingMemoryLimitMb, memoryLimitMb });
    }
  }
}
out.mesattaProjects = projects;
const json = JSON.stringify(out, null, 2) + "\n";
fs.writeFileSync(path.join(base, "diagnostico-extra.json"), json, { mode: 0o600 });
fs.chmodSync(path.join(base, "diagnostico-extra.json"), 0o600);
console.log(json);
NODE
)

