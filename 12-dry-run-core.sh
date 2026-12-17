#!/usr/bin/env bash
# Dry-run REAL (somente leitura) do rollout nativo contra o checkout de produção.
# Uso: bash 12-dry-run-core.sh
set -euo pipefail
BASE="${KORRELO_OPS_BASE:-$(ls -1dt "$HOME"/korrelo-release-ops-* 2>/dev/null | head -n1 || true)}"
[ -n "$BASE" ] && [ -f "$BASE/runtime-env.sh" ] || { echo "ABORT: execute primeiro o 01-diagnostico.sh" >&2; exit 1; }
# shellcheck source=/dev/null
source "$BASE/runtime-env.sh"
STAGING="$(cat "$BASE/staging-path" 2>/dev/null || true)"
[ -n "$STAGING" ] && [ -d "$STAGING" ] || { echo "ABORT: execute primeiro o 10-preparar-staging-core.sh" >&2; exit 1; }
[ -f "$BASE/protections-verified.json" ] || { echo "ABORT: execute primeiro o 11-preparar-config-protecoes.sh" >&2; exit 1; }
TARGET_SHA="${CANDIDATE_SHA:?CANDIDATE_SHA ausente}"
TARGET_TREE="${CANDIDATE_TREE:?CANDIDATE_TREE ausente}"
RELEASE_BRANCH="${KORRELO_CORE_BRANCH:-release/staged-lowmemory-20261217}"
WINDOW_FILE="${KORRELO_BUILD_EXCLUSIVE_FILE:-$HOME/.korrelo/build-exclusive.json}"
[ ! -e "$WINDOW_FILE" ] || { echo "ABORT: janela exclusiva residual presente em $WINDOW_FILE; encerre pelo endpoint oficial antes (05-fechar-janela-exclusiva.sh)" >&2; exit 1; }
if [ -n "${DB_PATH:-}" ] && [ -f "$DB_PATH" ]; then
  ACTIVE="$(sqlite3 -readonly -cmd '.timeout 5000' "$DB_PATH" "SELECT COUNT(*) FROM DeployJob WHERE status IN ('queued','running');")"
  [ "$ACTIVE" = "0" ] || { echo "ABORT: há $ACTIVE deploy(s) na fila/execução" >&2; exit 1; }
fi
test "$(git -C "$STAGING" rev-parse HEAD)" = "$TARGET_SHA"
test "$(git -C "$STAGING" rev-parse 'HEAD^{tree}')" = "$TARGET_TREE"
if ! git -C "$REPO" cat-file -e "${TARGET_SHA}^{commit}" 2>/dev/null; then
  git -C "$REPO" fetch --no-tags origin "refs/heads/${RELEASE_BRANCH}"
fi
git -C "$REPO" cat-file -e "${TARGET_SHA}^{commit}"
HEAD_NOW="$(git -C "$REPO" rev-parse HEAD)"
[ "$HEAD_NOW" != "$TARGET_SHA" ] || { echo "ABORT: alvo já está no commit candidato $TARGET_SHA; não reaplicar" >&2; exit 1; }
git -C "$REPO" merge-base --is-ancestor "$HEAD_NOW" "$TARGET_SHA" || { echo "ABORT: HEAD atual $HEAD_NOW não é ancestral de $TARGET_SHA; fast-forward recusado" >&2; exit 1; }
HEAD_BEFORE="$HEAD_NOW"
STATUS_BEFORE="$(git -C "$REPO" status --porcelain --untracked-files=no)"
git -C "$REPO" status --porcelain --untracked-files=no > "$BASE/status-before-dry-run.txt"
chmod 600 "$BASE/status-before-dry-run.txt"

set +e
node "$STAGING/apps/api/scripts/rollout/rollout.cjs" \
  --repo-root "$REPO" --target-sha "$TARGET_SHA" 2>&1 | tee "$BASE/rollout-dry-run.log"
RC="${PIPESTATUS[0]}"
set -e
printf '%s\n' "$RC" > "$BASE/dry-run.rc"
chmod 600 "$BASE/dry-run.rc" "$BASE/rollout-dry-run.log"
[ "$RC" -eq 0 ] || { echo "ABORT: dry-run retornou código $RC; ver $BASE/rollout-dry-run.log" >&2; exit 1; }
HEAD_AFTER="$(git -C "$REPO" rev-parse HEAD)"
STATUS_AFTER="$(git -C "$REPO" status --porcelain --untracked-files=no)"
[ "$HEAD_BEFORE" = "$HEAD_AFTER" ] || { echo "ABORT: dry-run alterou HEAD" >&2; exit 1; }
[ "$STATUS_BEFORE" = "$STATUS_AFTER" ] || { echo "ABORT: dry-run alterou working tree rastreado" >&2; exit 1; }
for p in "$WORKER_LOCK_PATH" "$SELF_UPDATE_LOCK_PATH" "$DRAIN_PATH"; do
  [ ! -e "$p" ] || { echo "ABORT: dry-run deixou lock/drain em $p" >&2; exit 1; }
done
grep -q 'DRY-RUN' "$BASE/rollout-dry-run.log" || echo "AVISO: marcador textual DRY-RUN ausente; rc=0 e estado inalterado confirmados"
echo "DRY_RUN_CORE_OK rc=0 log=$BASE/rollout-dry-run.log"
