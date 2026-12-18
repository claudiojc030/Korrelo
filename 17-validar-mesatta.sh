#!/usr/bin/env bash
# Validação pós-deploy do Mesatta (somente leitura). Executar após o job terminar.
# Uso: bash 17-validar-mesatta.sh [MESATTA_PATCH_SHA]
set -euo pipefail
OPS="${KORRELO_OPS_SCRIPTS:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
BASE="${KORRELO_OPS_BASE:-$(ls -1dt "$HOME"/korrelo-release-ops-* 2>/dev/null | head -n1 || true)}"
[ -n "$BASE" ] && [ -f "$BASE/runtime-env.sh" ] || { echo "ABORT: execute primeiro o 01-diagnostico.sh" >&2; exit 1; }
# shellcheck source=/dev/null
source "$BASE/runtime-env.sh"
MESATTA_SHA="${1:-${MESATTA_PATCH_SHA:-7093235360308072183feded35f2d8c6527abac1}}"
case "$MESATTA_SHA" in
  *[!0-9a-fA-F]*|"") echo "ABORT: SHA do patch Mesatta inválido: $MESATTA_SHA" >&2; exit 2;;
esac
[ "${#MESATTA_SHA}" -eq 40 ] || { echo "ABORT: SHA do patch Mesatta precisa 40 hex" >&2; exit 2; }
if [ -z "${MESATTA_PROJECT_ID:-}" ] && [ -n "${DB_PATH:-}" ] && [ -f "$DB_PATH" ]; then
  MESATTA_PROJECT_ID="$(sqlite3 -readonly -cmd '.timeout 5000' "$DB_PATH" "SELECT id FROM Project WHERE lower(name) LIKE '%mesatta%' OR COALESCE(containerName,'') LIKE '%mesatta%' ORDER BY name LIMIT 1;" 2>/dev/null || true)"
fi
export BASE MESATTA_PROJECT_ID="${MESATTA_PROJECT_ID:-}"
read -r -p "Usuário admin do Korrelo: " KORRELO_ADMIN_USER
read -r -s -p "Senha admin (não será exibida): " KORRELO_ADMIN_PASS
echo
read -r -s -p "Código 2FA (Enter se desativado; TOTP ou backup code): " KORRELO_ADMIN_TOTP
echo
printf '%s\n%s\n%s\n' "$KORRELO_ADMIN_USER" "$KORRELO_ADMIN_PASS" "$KORRELO_ADMIN_TOTP" | node "$OPS/17-validar-mesatta.cjs" "$MESATTA_SHA" "${2:-}"
unset KORRELO_ADMIN_USER KORRELO_ADMIN_PASS KORRELO_ADMIN_TOTP
