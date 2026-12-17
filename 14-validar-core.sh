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
const picked = {};
if (app && app.pm2_env) {
  const e = app.pm2_env; const nested = e.env && typeof e.env === "object" ? e.env : {};
  for (const key of ["KORRELO_BUILD_PROFILE", "KORRELO_BUILD_EXTENDED_AUTHORIZED", "KORRELO_BUILDKIT_MEMORY_MB", "KORRELO_BUILDKIT_CPU_PERCENT"]) {
    const v = Object.prototype.hasOwnProperty.call(e, key) ? e[key] : nested[key];
    if (typeof v === "string" && v.trim()) picked[key] = v;
  }
}
const eff = { ...envFile, ...picked };
const profRaw = eff.KORRELO_BUILD_PROFILE ? String(eff.KORRELO_BUILD_PROFILE).trim().toLowerCase() : null;
const extAuth = /^(1|true|yes|on)$/i.test(String(eff.KORRELO_BUILD_EXTENDED_AUTHORIZED || "").trim());
const memVal = eff.KORRELO_BUILDKIT_MEMORY_MB ? String(eff.KORRELO_BUILDKIT_MEMORY_MB).trim() : "1024";
const cpuVal = eff.KORRELO_BUILDKIT_CPU_PERCENT ? String(eff.KORRELO_BUILDKIT_CPU_PERCENT).trim() : "60";
if ((profRaw && profRaw !== "economy") || extAuth || memVal !== "1024" || cpuVal !== "60") {
  failures.push(`perfil efetivo não é Economy 1024/60: profile=${profRaw || "default"} extended=${extAuth} memory=${memVal} cpu=${cpuVal}`);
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
