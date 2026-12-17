#!/usr/bin/env bash
# Troca o ambiente do PM2 do Core de forma exata usando backup de /proc/<pid>/environ
# e o helper existente do repositório (delete + start; nunca `pm2 save`).
#
# Uso: bash 03-configurar-env-core.sh economy|auto-lowmem
set -euo pipefail
MODE="${1:-}"
case "$MODE" in economy|auto-lowmem) ;; *) echo "uso: $0 economy|auto-lowmem" >&2; exit 2;; esac

OPS="${KORRELO_OPS_SCRIPTS:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
BASE="${KORRELO_OPS_BASE:-$(ls -1dt "$HOME"/korrelo-release-ops-* 2>/dev/null | head -n1 || true)}"
[ -n "$BASE" ] && [ -f "$BASE/runtime-env.sh" ] || { echo "ABORT: execute primeiro o 01-diagnostico.sh" >&2; exit 1; }
# shellcheck source=/dev/null
source "$BASE/runtime-env.sh"

PM2_APP="$(node -e 'const i=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(i.pm2AppName||"korrelo-api")' "$BASE/runtime-info.json")"
HELPER="$REPO/scripts/ops/korrelo-profile-switch.cjs"
[ -f "$HELPER" ] || { echo "ABORT: helper ausente: $HELPER" >&2; exit 1; }
command -v pm2 >/dev/null 2>&1 || { echo "ABORT: pm2 ausente" >&2; exit 1; }

PID="$(pm2 pid "$PM2_APP" | head -1 | tr -d '[:space:]' || true)"
[ -n "$PID" ] && [ -r "/proc/$PID/environ" ] || { echo "ABORT: processo PM2 $PM2_APP sem PID/environ legível" >&2; exit 1; }

PROJECT_ID="${MESATTA_PROJECT_ID:-}"
if [ "$MODE" = "auto-lowmem" ] && [ -z "$PROJECT_ID" ]; then
  PROJECT_ID="$(sqlite3 -readonly -cmd '.timeout 5000' "$DB_PATH" "SELECT id FROM Project WHERE lower(name) LIKE '%mesatta%' OR COALESCE(containerName,'') LIKE '%mesatta%' ORDER BY name LIMIT 1;")"
fi
if [ "$MODE" = "auto-lowmem" ]; then
  [ -n "$PROJECT_ID" ] || { echo "ABORT: projeto Mesatta não encontrado no banco do Core" >&2; exit 1; }
  echo "MESATTA_PROJECT_ID=$PROJECT_ID"
fi

BACKUP="$BASE/env-${MODE}-$(date +%Y%m%dT%H%M%S).backup"
umask 077
node "$OPS/02-preparar-env-core.cjs" "$MODE" "/proc/$PID/environ" "$BACKUP" "$PROJECT_ID"
chmod 600 "$BACKUP"

node "$HELPER" \
  --backup "$BACKUP" \
  --app "$PM2_APP" \
  --repo "$REPO" \
  --pm2 "$(command -v pm2)" \
  --mode restore

API_HEALTH_URL="${API_HEALTH_URL:-http://127.0.0.1:3001/health}"
code=""
for _ in $(seq 1 30); do
  code="$(curl -sS -m 3 -o /dev/null -w '%{http_code}' "$API_HEALTH_URL" 2>/dev/null || true)"
  [ "$code" = "200" ] && break
  sleep 2
done
[ "$code" = "200" ] || { echo "ABORT: API não respondeu 200 em $API_HEALTH_URL após restart" >&2; exit 1; }

NEWPID="$(pm2 pid "$PM2_APP" | head -1 | tr -d '[:space:]' || true)"
[ -n "$NEWPID" ] && [ -r "/proc/$NEWPID/environ" ] || { echo "ABORT: novo processo sem /proc legível" >&2; exit 1; }

node - "$NEWPID" "$MODE" "$PROJECT_ID" <<'NODE'
"use strict";
const fs = require("node:fs");
const [pid, mode, projectId] = process.argv.slice(2);
const raw = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
const env = new Map();
for (const entry of raw.split("\0")) {
  if (!entry) continue;
  const eq = entry.indexOf("=");
  if (eq > 0) env.set(entry.slice(0, eq), entry.slice(eq + 1));
}
const checks = {
  memory: env.get("KORRELO_BUILDKIT_MEMORY_MB") ?? null,
  cpu: env.get("KORRELO_BUILDKIT_CPU_PERCENT") ?? null,
  profile: env.get("KORRELO_BUILD_PROFILE") ? "present" : "absent",
  extendedAuthorized: env.get("KORRELO_BUILD_EXTENDED_AUTHORIZED") ? "present" : "absent",
  auto: env.get("KORRELO_BUILD_AUTO") ?? "absent",
  lowMemory: env.get("KORRELO_BUILD_LOW_MEMORY") ?? "absent",
  lowMemoryMb: env.get("KORRELO_AUTO_BUILD_LOW_MEMORY_MB") ?? "absent",
  lowMemoryHeapMb: env.get("KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB") ?? "absent",
  lowMemorySemiSpaceMb: env.get("KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB") ?? "absent",
  v8PoolSize: env.get("KORRELO_AUTO_BUILD_V8_POOL_SIZE") ?? "absent",
  sequentialProjects: env.get("KORRELO_SEQUENTIAL_PROJECTS") ?? "absent",
  sequentialBuild: env.has("KORRELO_SEQUENTIAL_BUILD") ? "present" : "absent",
  admissionDisabled: env.has("KORRELO_BUILD_ADMISSION_DISABLED") ? "present" : "absent",
};
const failures = [];
if (checks.memory !== "1024") failures.push("KORRELO_BUILDKIT_MEMORY_MB != 1024");
if (checks.cpu !== "60") failures.push("KORRELO_BUILDKIT_CPU_PERCENT != 60");
if (checks.profile !== "absent") failures.push("KORRELO_BUILD_PROFILE presente");
if (checks.extendedAuthorized !== "absent") failures.push("KORRELO_BUILD_EXTENDED_AUTHORIZED presente");
if (checks.admissionDisabled !== "absent") failures.push("KORRELO_BUILD_ADMISSION_DISABLED presente");
if (mode === "economy") {
  if (checks.auto !== "absent") failures.push("KORRELO_BUILD_AUTO presente no modo economy");
  if (checks.lowMemory !== "absent") failures.push("KORRELO_BUILD_LOW_MEMORY presente no modo economy");
  if (checks.lowMemoryMb !== "absent") failures.push("KORRELO_AUTO_BUILD_LOW_MEMORY_MB presente no modo economy");
  if (checks.lowMemoryHeapMb !== "absent") failures.push("KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB presente no modo economy");
  if (checks.lowMemorySemiSpaceMb !== "absent") failures.push("KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB presente no modo economy");
  if (checks.v8PoolSize !== "absent") failures.push("KORRELO_AUTO_BUILD_V8_POOL_SIZE presente no modo economy");
}
if (mode === "auto-lowmem") {
  if (checks.auto !== "1") failures.push("KORRELO_BUILD_AUTO != 1");
  if (checks.lowMemory !== "1") failures.push("KORRELO_BUILD_LOW_MEMORY != 1");
  if (checks.lowMemoryMb !== "1280") failures.push("KORRELO_AUTO_BUILD_LOW_MEMORY_MB != 1280");
  if (checks.lowMemoryHeapMb !== "576") failures.push("KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB != 576");
  if (checks.lowMemorySemiSpaceMb !== "2") failures.push("KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB != 2");
  if (checks.v8PoolSize !== "1") failures.push("KORRELO_AUTO_BUILD_V8_POOL_SIZE != 1");
  if (checks.sequentialProjects !== "absent" && !checks.sequentialProjects.split(",").map((s) => s.trim()).includes(projectId)) {
    failures.push("KORRELO_SEQUENTIAL_PROJECTS não contém o projeto Mesatta");
  }
  if (checks.sequentialProjects === "absent") failures.push("KORRELO_SEQUENTIAL_PROJECTS ausente");
  if (checks.sequentialBuild !== "absent") failures.push("KORRELO_SEQUENTIAL_BUILD presente (usar allowlist por projeto)");
}
console.log(JSON.stringify({ pid: Number(pid), mode, checks, ok: failures.length === 0 }, null, 2));
if (failures.length) {
  console.error("FALHAS:", failures.join("; "));
  process.exit(1);
}
NODE
echo "ENV_CORE_CONFIGURADO_OK mode=$MODE backup=$BACKUP"
