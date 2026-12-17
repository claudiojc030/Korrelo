#!/usr/bin/env bash
# Validação pós-atualização do Core (exit 0 obrigatório).
# Uso: bash 14-validar-core.sh
set -euo pipefail
BASE="${KORRELO_OPS_BASE:-$(ls -1dt "$HOME"/korrelo-release-ops-* 2>/dev/null | head -n1 || true)}"
[ -n "$BASE" ] && [ -f "$BASE/runtime-env.sh" ] || { echo "ABORT: execute primeiro o 01-diagnostico.sh" >&2; exit 1; }
# shellcheck source=/dev/null
source "$BASE/runtime-env.sh"
STAGING="$(cat "$BASE/staging-path" 2>/dev/null || true)"
[ -n "$STAGING" ] && [ -d "$STAGING" ] || { echo "ABORT: staging ausente" >&2; exit 1; }
export TARGET_SHA="$CANDIDATE_SHA"
export TARGET_TREE="$CANDIDATE_TREE"
cd "$REPO"

cat > "$BASE/validate-after.cjs" <<'NODE'
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");
const [staging, repo, base, targetSha, targetTree] = process.argv.slice(2);
const lib = require(path.join(staging, "apps/api/scripts/rollout/lib/install-config.cjs"));
const loaded = lib.loadInstallConfig({ coreRoot: repo, env: process.env, home: os.homedir() });
const cfg = loaded.config;
const info = JSON.parse(fs.readFileSync(path.join(base, "runtime-info.json"), "utf8"));
const run = (cmd, args, timeout = 15000) => cp.spawnSync(cmd, args, { encoding: "utf8", timeout });
const curl = (url, timeoutMs = 8000) => {
  const sec = Math.max(1, Math.ceil((Number(timeoutMs) || 8000) / 1000));
  const r = run("curl", ["-fsS", "-o", "/dev/null", "--max-time", String(sec), url], sec * 1000 + 5000);
  return r.status === 0 && !r.error;
};
const redact = (raw) => { try { const u = new URL(raw); u.username=""; u.password=""; u.search=""; u.hash=""; return u.toString(); } catch { return "url inválida"; } };
const failures = [];
const coreRuntime = require(path.join(staging, "apps/api/scripts/rollout/lib/core-runtime.cjs"));
const envFile = coreRuntime.readDotenvFile(info.coreEnvPath || path.join(repo, "apps/api/.env"));
let pmList = [];
try { pmList = JSON.parse(run("pm2", ["jlist"], 20000).stdout || "[]"); } catch {}
const appName = (cfg.pm2Apps && cfg.pm2Apps[0]) || "korrelo-api";
const app = pmList.find((x) => x && x.name === appName);
const procEnv = {};
if (app && app.pid) {
  try {
    for (const entry of fs.readFileSync(`/proc/${app.pid}/environ`, "utf8").split("\0")) {
      if (!entry) continue;
      const i = entry.indexOf("=");
      if (i > 0) procEnv[entry.slice(0, i)] = entry.slice(i + 1);
    }
  } catch { /* collected as failure below */ }
} else failures.push("processo PM2 do Core não encontrado após rollout");
if (Object.keys(procEnv).length === 0) failures.push("environ do novo processo PM2 não pôde ser lido");
const eff = { ...envFile, ...procEnv };
const profRaw = eff.KORRELO_BUILD_PROFILE ? String(eff.KORRELO_BUILD_PROFILE).trim().toLowerCase() : null;
const extAuth = /^(1|true|yes|on)$/i.test(String(eff.KORRELO_BUILD_EXTENDED_AUTHORIZED || "").trim());
const memVal = String(eff.KORRELO_BUILDKIT_MEMORY_MB ?? "").trim();
const cpuVal = String(eff.KORRELO_BUILDKIT_CPU_PERCENT ?? "").trim();
if ((profRaw && profRaw !== "economy") || extAuth || memVal !== "1024" || cpuVal !== "60") {
  failures.push(`perfil legado/efetivo inválido: profile=${profRaw || "default"} extended=${extAuth} memory=${memVal} cpu=${cpuVal}`);
}
if (String(eff.KORRELO_BUILD_AUTO ?? "").trim() !== "1") failures.push("KORRELO_BUILD_AUTO != 1 após rollout");
if (String(eff.KORRELO_BUILD_LOW_MEMORY ?? "").trim() !== "1") failures.push("KORRELO_BUILD_LOW_MEMORY != 1 após rollout");
if (String(eff.KORRELO_AUTO_BUILD_LOW_MEMORY_MB ?? "").trim() !== "1280") failures.push("KORRELO_AUTO_BUILD_LOW_MEMORY_MB != 1280 após rollout");
if (String(eff.KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB ?? "").trim() !== "576") failures.push("KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB != 576 após rollout");
if (String(eff.KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB ?? "").trim() !== "2") failures.push("KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB != 2 após rollout");
if (String(eff.KORRELO_AUTO_BUILD_V8_POOL_SIZE ?? "").trim() !== "1") failures.push("KORRELO_AUTO_BUILD_V8_POOL_SIZE != 1 após rollout");
if (Object.prototype.hasOwnProperty.call(eff, "KORRELO_SEQUENTIAL_BUILD") && String(eff.KORRELO_SEQUENTIAL_BUILD ?? "").trim() !== "") failures.push("KORRELO_SEQUENTIAL_BUILD presente após rollout");
if (Object.prototype.hasOwnProperty.call(eff, "KORRELO_BUILD_ADMISSION_DISABLED") && String(eff.KORRELO_BUILD_ADMISSION_DISABLED ?? "").trim() !== "") failures.push("KORRELO_BUILD_ADMISSION_DISABLED presente após rollout");
let projectId = "";
try {
  const db = info.databasePath;
  const q = run("sqlite3", ["-readonly", "-cmd", ".timeout 5000", String(db || ""), "SELECT id FROM Project WHERE lower(name) LIKE '%mesatta%' OR COALESCE(containerName,'') LIKE '%mesatta%' ORDER BY name LIMIT 1;"], 10000);
  projectId = String(q.stdout || "").trim();
} catch {}
if (!projectId) failures.push("projeto Mesatta não resolvido para validar allowlist");
else {
  const allowlist = String(eff.KORRELO_SEQUENTIAL_PROJECTS || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!allowlist.includes(projectId)) failures.push("KORRELO_SEQUENTIAL_PROJECTS não contém o projeto Mesatta após rollout");
}
if (!curl(cfg.apiHealthUrl)) failures.push("API health falhou");
if (!curl(cfg.webHealthUrl)) failures.push("Web health falhou");
const checks = [];
for (const c of cfg.healthChecks) {
  const ok = curl(c.url, c.timeoutMs);
  checks.push({ id: c.id, url: redact(c.url), required: c.required, ok });
  if (c.required && !ok) failures.push(`healthcheck obrigatório falhou: ${c.id}`);
}
const lastFile = path.join(info.statusDir, "last.json");
if (!fs.existsSync(lastFile)) failures.push(`status ausente: ${lastFile}`);
else {
  const s = JSON.parse(fs.readFileSync(lastFile, "utf8"));
  if (s.status !== "completed") failures.push(`rollout status=${s.status} stage=${s.stage} error=${s.error}`);
  if (s.projectIntegrityCheck !== "intacto") failures.push(`projectIntegrityCheck=${s.projectIntegrityCheck}`);
  if (!s.backupPath || !fs.existsSync(s.backupPath)) failures.push("backupPath ausente");
  else {
    const chk = run("sqlite3", ["-readonly", s.backupPath, "PRAGMA integrity_check;"], 10000);
    if (chk.status !== 0 || String(chk.stdout).trim() !== "ok") failures.push("backup do Core inválido");
  }
}
if (fs.existsSync(info.drainPath)) failures.push(`drain ainda presente: ${info.drainPath}`);
for (const [label, p] of [["worker lock", info.workerLockPath], ["self-update lock", info.selfUpdateLockPath]]) {
  if (fs.existsSync(p)) failures.push(`${label} ainda presente: ${p}`);
}
const cap = run("node", [path.join(base, "capture-containers.cjs"), info.configPath, info.legacyPath, path.join(base, "containers-after.json")], 30000);
if (cap.status !== 0) failures.push("captura de containers após update falhou");
else {
  const before = JSON.parse(fs.readFileSync(path.join(base, "containers-before.json"), "utf8"));
  const after = JSON.parse(fs.readFileSync(path.join(base, "containers-after.json"), "utf8"));
  delete before.capturedAt; delete after.capturedAt;
  if (JSON.stringify(before) !== JSON.stringify(after)) failures.push("containers protegidos divergiram");
  console.log("containers:", Object.keys(after.containers).join(", "));
}
console.log(JSON.stringify({ ok: failures.length === 0, failures, healthChecks: checks, backupAndStatus: lastFile, targetSha, targetTree }, null, 2));
if (failures.length) process.exit(1);
NODE

test "$(git -C "$REPO" rev-parse HEAD)" = "$TARGET_SHA"
test -z "$(git -C "$REPO" status --porcelain --untracked-files=no)"
test -z "$(git -C "$REPO" ls-tree -r --name-only HEAD -- .github/workflows)"
test "$(git -C "$REPO" rev-parse 'HEAD^{tree}')" = "$TARGET_TREE"
sha256sum "$CONFIG" > "$BASE/local-config-after.sha256"
diff -u "$BASE/local-config-before.sha256" "$BASE/local-config-after.sha256"
node "$BASE/validate-after.cjs" "$STAGING" "$REPO" "$BASE" "$TARGET_SHA" "$TARGET_TREE"
chmod 600 "$BASE/containers-after.json" 2>/dev/null || true
echo "VALIDACAO_POS_CORE_OK"
