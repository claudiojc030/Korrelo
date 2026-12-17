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
# A atualização deve preservar o ambiente homologado de baixo consumo:
# Economy legado 1024/60 + Auto/LowMemory 1280/576/2/1 + allowlist do Mesatta,
# sem perfil explícito/Extended, kill-switch global ou admissão desligada.
MESATTA_PROJECT_ID="$(sqlite3 -readonly -cmd '.timeout 5000' "$DB_PATH" "SELECT id FROM Project WHERE lower(name) LIKE '%mesatta%' OR COALESCE(containerName,'') LIKE '%mesatta%' ORDER BY name LIMIT 1;")"
[ -n "$MESATTA_PROJECT_ID" ] || { echo "ABORT: projeto Mesatta não encontrado no SQLite" >&2; exit 1; }
export MESATTA_PROJECT_ID
PM2_APP="$(node -e 'const i=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(i.pm2AppName||"korrelo-api")' "$BASE/runtime-info.json")"
PID="$(pm2 pid "$PM2_APP" | head -1 | tr -d '[:space:]' || true)"
[ -n "$PID" ] && [ -r "/proc/$PID/environ" ] || { echo "ABORT: environ do Core ilegível" >&2; exit 1; }
node - "$PID" "$MESATTA_PROJECT_ID" <<'NODE'
"use strict";
const fs = require("node:fs");
const [pid, projectId] = process.argv.slice(2);
const env = new Map();
for (const e of fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
  if (!e) continue;
  const i = e.indexOf("=");
  if (i > 0) env.set(e.slice(0, i), e.slice(i + 1));
}
const failures = [];
const profile = env.get("KORRELO_BUILD_PROFILE") || "";
const ext = env.get("KORRELO_BUILD_EXTENDED_AUTHORIZED") || "";
if (profile && profile !== "economy") failures.push(`perfil explícito atual: ${profile}`);
if (/^(1|true|yes|on)$/i.test(ext)) failures.push("KORRELO_BUILD_EXTENDED_AUTHORIZED ativo");
if ((env.get("KORRELO_BUILDKIT_MEMORY_MB") || "") !== "1024") failures.push("KORRELO_BUILDKIT_MEMORY_MB != 1024 (legado Economy)");
if ((env.get("KORRELO_BUILDKIT_CPU_PERCENT") || "") !== "60") failures.push("KORRELO_BUILDKIT_CPU_PERCENT != 60");
if ((env.get("KORRELO_BUILD_AUTO") || "") !== "1") failures.push("KORRELO_BUILD_AUTO != 1");
if ((env.get("KORRELO_BUILD_LOW_MEMORY") || "") !== "1") failures.push("KORRELO_BUILD_LOW_MEMORY != 1");
if ((env.get("KORRELO_AUTO_BUILD_LOW_MEMORY_MB") || "") !== "1280") failures.push("KORRELO_AUTO_BUILD_LOW_MEMORY_MB != 1280");
if ((env.get("KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB") || "") !== "576") failures.push("KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB != 576");
if ((env.get("KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB") || "") !== "2") failures.push("KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB != 2");
if ((env.get("KORRELO_AUTO_BUILD_V8_POOL_SIZE") || "") !== "1") failures.push("KORRELO_AUTO_BUILD_V8_POOL_SIZE != 1");
const allowlist = String(env.get("KORRELO_SEQUENTIAL_PROJECTS") || "").split(",").map((x) => x.trim()).filter(Boolean);
if (!allowlist.includes(projectId)) failures.push("KORRELO_SEQUENTIAL_PROJECTS não contém o projeto Mesatta");
if (env.has("KORRELO_SEQUENTIAL_BUILD")) failures.push("KORRELO_SEQUENTIAL_BUILD presente (usar allowlist)");
if (env.has("KORRELO_BUILD_ADMISSION_DISABLED")) failures.push("KORRELO_BUILD_ADMISSION_DISABLED presente");
if (failures.length) {
  console.error("ABORT: ambiente do Core fora do padrão homologado: " + failures.join("; "));
  process.exit(1);
}
console.log("AMBIENTE_AUTO_LOWMEM_1280_PRESERVADO_OK");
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
