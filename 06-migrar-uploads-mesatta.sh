#!/usr/bin/env bash
# Migração única e sem downtime dos uploads do Mesatta para o volume persistente
# já montado pelo Korrelo em /app/uploads. Não reinicia nem para o container.
#
# Uso: bash 06-migrar-uploads-mesatta.sh status|apply
#   status -> somente leitura (não altera container, volume nem compose)
#   apply  -> aplica a migração (idempotente; preserva arquivos sem sobrescrita)
set -euo pipefail
MODE="${1:-status}"
case "$MODE" in status|apply) ;; *) echo "uso: $0 status|apply" >&2; exit 2;; esac

OPS="${KORRELO_OPS_SCRIPTS:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
BASE="${KORRELO_OPS_BASE:-$(ls -1dt "$HOME"/korrelo-release-ops-* 2>/dev/null | head -n1 || true)}"
[ -n "$BASE" ] && [ -f "$BASE/runtime-env.sh" ] || { echo "ABORT: execute primeiro o 01-diagnostico.sh" >&2; exit 1; }
# shellcheck source=/dev/null
source "$BASE/runtime-env.sh"
NODE_BIN="${NODE_BIN:-node}"
command -v "$NODE_BIN" >/dev/null 2>&1 || { echo "ABORT: node ausente" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || { echo "ABORT: docker ausente" >&2; exit 1; }

if [ -z "${MESATTA_CONTAINER_NAME:-}" ]; then
  [ -n "${DB_PATH:-}" ] && [ -f "$DB_PATH" ] || { echo "ABORT: SQLite do Core não resolvido" >&2; exit 1; }
  if [ -z "${MESATTA_PROJECT_ID:-}" ]; then
    MESATTA_PROJECT_ID="$(sqlite3 -readonly -cmd '.timeout 5000' "$DB_PATH" "SELECT id FROM Project WHERE lower(name) LIKE '%mesatta%' OR COALESCE(containerName,'') LIKE '%mesatta%' ORDER BY name LIMIT 1;")"
  fi
  [ -n "$MESATTA_PROJECT_ID" ] || { echo "ABORT: projeto Mesatta não encontrado no SQLite do Core" >&2; exit 1; }
  MESATTA_CONTAINER_NAME="$(sqlite3 -readonly -cmd '.timeout 5000' "$DB_PATH" "SELECT COALESCE(containerName,'') FROM Project WHERE id='$MESATTA_PROJECT_ID';")"
  [ -n "$MESATTA_CONTAINER_NAME" ] || { echo "ABORT: containerName do Mesatta ausente no Core" >&2; exit 1; }
fi
export MESATTA_CONTAINER_NAME

if [ "$MODE" = "apply" ]; then
  [ -n "${DB_PATH:-}" ] && [ -f "$DB_PATH" ] || { echo "ABORT: SQLite do Core não resolvido" >&2; exit 1; }
  ACTIVE="$(sqlite3 -readonly -cmd '.timeout 5000' "$DB_PATH" "SELECT COUNT(*) FROM DeployJob WHERE status IN ('queued','running');")"
  [ "$ACTIVE" = "0" ] || { echo "ABORT: há $ACTIVE deploy(s) na fila/execução; aguarde/cancele antes da migração" >&2; exit 1; }
  WINDOW_FILE="${KORRELO_BUILD_EXCLUSIVE_FILE:-$HOME/.korrelo/build-exclusive.json}"
  [ ! -e "$WINDOW_FILE" ] || { echo "ABORT: janela exclusiva ativa em $WINDOW_FILE; encerre antes da migração" >&2; exit 1; }
fi

export BASE
"$NODE_BIN" "$OPS/06-migrar-uploads-mesatta.cjs" "$MODE" --container "$MESATTA_CONTAINER_NAME"
if [ "$MODE" = "apply" ]; then
  echo "MIGRACAO_UPLOADS_MESATTA_OK"
else
  echo "STATUS_UPLOADS_MESATTA_OK"
fi
