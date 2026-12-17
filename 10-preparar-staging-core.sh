#!/usr/bin/env bash
# Prepara o checkout de staging exclusivo com o código NOVO do rollout (executor),
# sem tocar no checkout de produção. Uso: bash 10-preparar-staging-core.sh
set -euo pipefail
OPS="${KORRELO_OPS_SCRIPTS:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
BASE="${KORRELO_OPS_BASE:-$(ls -1dt "$HOME"/korrelo-release-ops-* 2>/dev/null | head -n1 || true)}"
[ -n "$BASE" ] && [ -f "$BASE/runtime-env.sh" ] || { echo "ABORT: execute primeiro o 01-diagnostico.sh" >&2; exit 1; }
# shellcheck source=/dev/null
source "$BASE/runtime-env.sh"
TARGET_SHA="${CANDIDATE_SHA:?CANDIDATE_SHA ausente}"
TARGET_TREE="${CANDIDATE_TREE:?CANDIDATE_TREE ausente}"
RELEASE_BRANCH="${KORRELO_CORE_BRANCH:-release/staged-lowmemory-20261217}"
[ -e "$BASE/staging-path" ] && { echo "ABORT: staging já preparado em $(cat "$BASE/staging-path"); não reutilizar/remover sem revisão" >&2; exit 1; }

STAGING="$(mktemp -d "$HOME/korrelo-staging-e41edac-XXXXXX")"
chmod 700 "$STAGING"
ORIGIN_URL="$(git -C "$REPO" remote get-url origin)"
[ -n "$ORIGIN_URL" ] || { echo "ABORT: remote origin ausente em $REPO" >&2; exit 1; }
git clone --no-checkout "$ORIGIN_URL" "$STAGING"
if ! git -C "$STAGING" fetch --no-tags origin \
  "refs/heads/${RELEASE_BRANCH}:refs/remotes/origin/${RELEASE_BRANCH}" \
  "refs/heads/main:refs/remotes/origin/main"; then
  echo "ABORT: branch remota ${RELEASE_BRANCH} indisponível; publique o branch de release (sem tag) antes" >&2
  exit 1
fi
git -C "$STAGING" checkout --detach "$TARGET_SHA"
test "$(git -C "$STAGING" rev-parse HEAD)" = "$TARGET_SHA"
test "$(git -C "$STAGING" rev-parse 'HEAD^{tree}')" = "$TARGET_TREE"
test -z "$(git -C "$STAGING" status --porcelain --untracked-files=no)"
test -z "$(git -C "$STAGING" ls-files .github/workflows)"
node --check "$STAGING/apps/api/scripts/rollout/rollout.cjs"
grep -q 'verifyRollbackHealth' "$STAGING/apps/api/scripts/rollout/lib/rollout.cjs"
grep -q 'markDrainRecoveryRequired' "$STAGING/apps/api/scripts/rollout/lib/rollout.cjs"
grep -q 'clearIncrementalBuildCaches' "$STAGING/apps/api/scripts/rollout/lib/rollout.cjs"
grep -q 'ensureDatabases' "$STAGING/apps/api/src/modules/projects/infrastructure/docker-compose-orchestrator.ts"
grep -q 'async startCandidate' "$STAGING/apps/api/src/modules/projects/infrastructure/docker-compose-orchestrator.ts"
grep -q 'async removeCandidate' "$STAGING/apps/api/src/modules/projects/infrastructure/docker-compose-orchestrator.ts"
grep -q 'async inspectProductionContainer' "$STAGING/apps/api/src/modules/projects/infrastructure/docker-compose-orchestrator.ts"
grep -q 'switchPort' "$STAGING/apps/api/src/modules/projects/infrastructure/nginx-certbot-domain-provisioner.ts"
grep -q 'runBlueGreenPromotion' "$STAGING/apps/api/src/modules/projects/application/deploy-project.use-case.ts"
grep -q 'class SequentialDeployRunner' "$STAGING/apps/api/src/modules/projects/application/sequential-deploy.runner.ts"
grep -q 'KORRELO_SEQUENTIAL_PROJECTS' "$STAGING/apps/api/src/modules/projects/application/sequential-deploy.enablement.ts"
grep -q 'async buildLowMemoryStage' "$STAGING/apps/api/src/modules/projects/infrastructure/docker-compose-orchestrator.ts"
grep -q 'async releaseBuildResources' "$STAGING/apps/api/src/modules/projects/infrastructure/docker-compose-orchestrator.ts"
grep -q 'readLowMemoryStagedBuildConfig' "$STAGING/apps/api/src/modules/projects/application/deploy-project.use-case.ts"
grep -q 'lowMemoryStaged' "$STAGING/apps/api/src/modules/projects/application/deploy-project.use-case.ts"
grep -q 'parseLowMemoryStagedBuildManifest' "$STAGING/apps/api/src/modules/projects/domain/low-memory-staged-build.ts"
grep -q 'async pruneCache' "$STAGING/apps/api/src/modules/projects/infrastructure/isolated-buildkit-builder.ts"
printf '%s\n' "$STAGING" > "$BASE/staging-path"
chmod 600 "$BASE/staging-path"
echo "STAGING_CORE_OK=$STAGING"
