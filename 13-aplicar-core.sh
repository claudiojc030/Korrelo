#!/usr/bin/env bash
# Aplica a atualização do Core pelo executor nativo (backup SQLite, migrations,
# builds sequenciais, PM2 somente do Core, rollback automático em falha).
# Uso: bash 13-aplicar-core.sh
set -euo pipefail
BASE="${KORRELO_OPS_BASE:-$(ls -1dt "$HOME"/korrelo-release-ops-* 2>/dev/null | head -n1 || true)}"
[ -n "$BASE" ] && [ -f "$BASE/runtime-env.sh" ] || { echo "ABORT: execute primeiro o 01-diagnostico.sh" >&2; exit 1; }
# shellcheck source=/dev/null
source "$BASE/runtime-env.sh"
STAGING="$(cat "$BASE/staging-path" 2>/dev/null || true)"
[ -n "$STAGING" ] && [ -d "$STAGING" ] || { echo "ABORT: staging ausente" >&2; exit 1; }
TARGET_SHA="${CANDIDATE_SHA:?CANDIDATE_SHA ausente}"
TARGET_TREE="${CANDIDATE_TREE:?CANDIDATE_TREE ausente}"
WINDOW_FILE="${KORRELO_BUILD_EXCLUSIVE_FILE:-$HOME/.korrelo/build-exclusive.json}"
[ ! -e "$WINDOW_FILE" ] || { echo "ABORT: janela exclusiva residual presente em $WINDOW_FILE" >&2; exit 1; }
test "$(git -C "$STAGING" rev-parse HEAD)" = "$TARGET_SHA"
test "$(git -C "$STAGING" rev-parse 'HEAD^{tree}')" = "$TARGET_TREE"
[ -f "$BASE/dry-run.rc" ] && [ "$(cat "$BASE/dry-run.rc")" = "0" ] || { echo "ABORT: dry-run não aprovado por código de saída" >&2; exit 1; }
[ "$(node -e 'const s=require(process.argv[1]); process.stdout.write(String(s.ok))' "$BASE/protections-verified.json")" = "true" ] || { echo "ABORT: proteções não verificadas" >&2; exit 1; }
for p in "$WORKER_LOCK_PATH" "$SELF_UPDATE_LOCK_PATH" "$DRAIN_PATH"; do
  [ ! -e "$p" ] || { echo "ABORT: lock/drain presente em $p" >&2; exit 1; }
done
# A atualização deve ocorrer em Economy 1024/60, sem profile/Extended.
PM2_APP="$(node -e 'const i=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(i.pm2AppName||"korrelo-api")' "$BASE/runtime-info.json")"
PID="$(pm2 pid "$PM2_APP" | head -1 | tr -d '[:space:]' || true)"
[ -n "$PID" ] && [ -r "/proc/$PID/environ" ] || { echo "ABORT: environ do Core ilegível" >&2; exit 1; }
node - "$PID" <<'NODE'
"use strict";
const fs = require("node:fs");
const pid = process.argv[2];
const env = new Map();
for (const e of fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
  if (!e) continue;
  const i = e.indexOf("=");
  if (i > 0) env.set(e.slice(0, i), e.slice(i + 1));
}
const profile = env.get("KORRELO_BUILD_PROFILE") || "";
const ext = env.get("KORRELO_BUILD_EXTENDED_AUTHORIZED") || "";
const mem = env.get("KORRELO_BUILDKIT_MEMORY_MB") || "1024";
const cpu = env.get("KORRELO_BUILDKIT_CPU_PERCENT") || "60";
if (profile && profile !== "economy") { console.error(`ABORT: perfil atual ${profile}; esperado Economy`); process.exit(1); }
if (/^(1|true|yes|on)$/i.test(ext)) { console.error("ABORT: Extended ainda autorizado no processo"); process.exit(1); }
if (mem !== "1024" || cpu !== "60") { console.error(`ABORT: processo atual ${mem}MB/${cpu}% (esperado 1024/60)`); process.exit(1); }
console.log("PERFIL_ECONOMY_OK");
NODE

set +e
node "$STAGING/apps/api/scripts/rollout/rollout.cjs" \
  --repo-root "$REPO" --apply --target-sha "$TARGET_SHA" 2>&1 | tee "$BASE/rollout-apply.log"
RC="${PIPESTATUS[0]}"
set -e
printf '%s\n' "$RC" > "$BASE/apply.rc"
chmod 600 "$BASE/apply.rc" "$BASE/rollout-apply.log"
if [ "$RC" -ne 0 ]; then
  echo "APPLY_FALHOU rc=$RC — NÃO remover drain/lock; executar procedimento de recuperação" >&2
  exit "$RC"
fi
test "$(git -C "$REPO" rev-parse HEAD)" = "$TARGET_SHA"
test "$(git -C "$REPO" rev-parse 'HEAD^{tree}')" = "$TARGET_TREE"
echo "APPLY_CORE_OK rc=0 — validar com 14-validar-core.sh"
