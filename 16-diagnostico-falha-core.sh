#!/usr/bin/env bash
# Diagnóstico seguro/read-only pós-falha do rollout do Core. Não remove drain/lock,
# não altera Git, não toca containers de projetos.
set -euo pipefail
BASE="${KORRELO_OPS_BASE:-$(ls -1dt "$HOME"/korrelo-release-ops-* 2>/dev/null | head -n1 || true)}"
[ -n "$BASE" ] && [ -f "$BASE/runtime-env.sh" ] || { echo "ABORT: execute primeiro o 01-diagnostico.sh" >&2; exit 1; }
# shellcheck source=/dev/null
source "$BASE/runtime-env.sh"
STAGING="$(cat "$BASE/staging-path" 2>/dev/null || true)"
LAST="$STATUS_DIR/last.json"
echo "--- rollout status (last.json) ---"
if [ -f "$LAST" ]; then
  node - "$LAST" <<'NODE'
const fs = require("node:fs");
const s = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
console.log(JSON.stringify({
  status: s.status, stage: s.stage, error: s.error, backupPath: s.backupPath,
  recoveryRequired: s.recoveryRequired, recoveryStatus: s.recoveryStatus,
  manualRecovery: s.manualRecovery, projectIntegrityCheck: s.projectIntegrityCheck,
  rollback: s.rollback, dependencySnapshot: s.dependencySnapshot?.root ?? null,
}, null, 2));
NODE
else
  echo "last.json ausente em $LAST"
fi
echo "--- caminhos ---"
echo "HEAD=$(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo '?') branch=$(git -C "$REPO" branch --show-current 2>/dev/null || echo '?')"
echo "git status:"; git -C "$REPO" status --short || true
echo "DB_PATH=$DB_PATH"
echo "WORKER_LOCK_PATH=$WORKER_LOCK_PATH"
echo "SELF_UPDATE_LOCK_PATH=$SELF_UPDATE_LOCK_PATH"
echo "DRAIN_PATH=$DRAIN_PATH"
for p in "$DRAIN_PATH" "$WORKER_LOCK_PATH" "$SELF_UPDATE_LOCK_PATH"; do [ -e "$p" ] && ls -ld "$p" || true; done
echo "--- backups recentes ---"
ls -lt "$CORE_BACKUP_DIR" 2>/dev/null | head -n 10 || true
ls -ld "$ARTIFACT_BACKUP_DIR"/deps-* 2>/dev/null || true
echo "--- containers protegidos agora (comparar com $BASE/containers-before.json) ---"
if [ -f "$BASE/capture-containers.cjs" ]; then
  LEGACY_FOR_CAPTURE="$BASE/config-backup/rollout.config.legacy.json"
  [ -f "$LEGACY_FOR_CAPTURE" ] || LEGACY_FOR_CAPTURE="$REPO/apps/api/scripts/rollout/rollout.config.json"
  node "$BASE/capture-containers.cjs" "$CONFIG" "$LEGACY_FOR_CAPTURE" "$BASE/containers-now.json" 2>/dev/null || true
fi
echo "--- log recente do apply ---"
tail -n 120 "$BASE/rollout-apply.log" 2>/dev/null || true
echo "--- instruções ---"
echo "1) Se status=completed ou rollback.ok=true: não remova drain/lock manualmente; valide health/login/projetos/containers e corrija a causa antes de tentar novamente."
echo "2) Se RECOVERY_REQUIRED/recovery_deferred: drain persistente mantido; NÃO remova drain/lock com processo vivo. Siga docs/ops/recovery-guide.md."
echo "3) Se precisar restaurar dependências do snapshot: use o procedimento de docs/ops/recovery-guide.md com o snapshot indicado em last.json (sem rebuild se possível)."
echo "4) SQLite do Core NUNCA é restaurado automaticamente; só manualmente com backup validado se houver divergência comprovada."
