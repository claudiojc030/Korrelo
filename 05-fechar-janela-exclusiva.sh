#!/usr/bin/env bash
# Executa o encerramento da janela exclusiva residual via endpoint oficial.
# Uso: bash 05-fechar-janela-exclusiva.sh status|fechar [API_BASE]
set -euo pipefail
ACTION="${1:-status}"
case "$ACTION" in status|fechar) ;; *) echo "uso: $0 status|fechar [API_BASE]" >&2; exit 2;; esac
API_BASE_ARG="${2:-}"
OPS="${KORRELO_OPS_SCRIPTS:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
BASE="${KORRELO_OPS_BASE:-$(ls -1dt "$HOME"/korrelo-release-ops-* 2>/dev/null | head -n1 || true)}"
[ -n "$BASE" ] && [ -f "$BASE/runtime-env.sh" ] || { echo "ABORT: execute primeiro o 01-diagnostico.sh" >&2; exit 1; }
# shellcheck source=/dev/null
source "$BASE/runtime-env.sh"
if [ -z "$API_BASE_ARG" ] && [ -f "$BASE/runtime-info.json" ]; then
  API_BASE_ARG="$(node - "$BASE/runtime-info.json" <<'NODE'
const fs = require("node:fs");
try {
  const info = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const cfg = JSON.parse(fs.readFileSync(info.configPath, "utf8"));
  if (typeof cfg.apiHealthUrl === "string") {
    const u = new URL(cfg.apiHealthUrl);
    process.stdout.write(`${u.protocol}//${u.host}`);
  }
} catch {}
NODE
)"
fi
read -r -p "Usuário admin do Korrelo: " KORRELO_ADMIN_USER
read -r -s -p "Senha admin (não será exibida): " KORRELO_ADMIN_PASS
echo
read -r -s -p "Código 2FA (Enter se desativado; TOTP ou backup code): " KORRELO_ADMIN_TOTP
echo
printf '%s\n%s\n%s\n' "$KORRELO_ADMIN_USER" "$KORRELO_ADMIN_PASS" "$KORRELO_ADMIN_TOTP" | node "$OPS/04-fechar-janela-exclusiva.cjs" "$ACTION" "$API_BASE_ARG"
unset KORRELO_ADMIN_USER KORRELO_ADMIN_PASS KORRELO_ADMIN_TOTP
