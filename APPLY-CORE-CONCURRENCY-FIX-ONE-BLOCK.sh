#!/usr/bin/env bash
# Atualiza SOMENTE o Core Korrelo da VPS: e41edac -> 9e43374 (concurrency fix blue-green).
# Executar como usuario do Core (nao root), em terminal interativo da VPS.
# NAO faz deploy do Mesatta, NAO repete migracao de uploads, NAO toca containers/volumes/bancos.
set -Eeuo pipefail

OPS_BRANCH="ops/concurrency-fix-20261217"
OPS_COMMIT="6560661106780a411f8642aed342f690872c9a1e"
OPS_TREE="e47b2b48e0479c6417ba869d8455c957663198aa"
OPS_SUMS_SHA256="be03e3fca649a3d1c2273f5b3f0b39d482c48574d633901c3b96736d9a736f4b"
CORE_REPO="${KORRELO_REPO:-$HOME/korrelo}"
CORE_CURRENT_SHA="e41edac41069f155dd4022369b1fbdbed1b9b463"
CORE_CURRENT_TREE="7c3cd08acf75764599631f45f0bad227b0e91cf9"
CORE_TARGET_SHA="9e43374b419433c77a904320f88bb31544bc319a"
CORE_TARGET_TREE="b7b3024e5980545109713212fae4d5b678d78db7"
CORE_RELEASE_BRANCH="release/concurrency-fix-20261217"
MESATTA_TARGET_SHA="7093235360308072183feded35f2d8c6527abac1"

abort() { echo; echo "ABORT: $*" >&2; exit 1; }
confirm() {
  local msg="$1" ans=""
  echo
  echo "================================================================"
  echo "$msg"
  echo "================================================================"
  if ! read -r -p "Digite EXATAMENTE 'CONFIRMO' para continuar (qualquer outra coisa aborta): " ans; then
    abort "confirmacao cancelada (EOF)"
  fi
  [ "$ans" = "CONFIRMO" ] || abort "operacao nao confirmada pelo proprietario"
}
run_step() {
  local label="$1"; shift
  echo
  echo "================================================================"
  echo "[$(date -u +%FT%TZ)] $label"
  echo "================================================================"
  "$@"
  echo "[$(date -u +%FT%TZ)] OK: $label"
}
snapshot_docker() {
  local out="$1"
  {
    echo "---containers---"
    docker ps -aq | sort | while IFS= read -r id; do
      [ -n "$id" ] || continue
      docker inspect --format '{{.Id}}|{{.Name}}|{{.Image}}|{{.State.Status}}|{{.State.Running}}|{{.RestartCount}}|{{.HostConfig.Memory}}|{{.HostConfig.MemorySwap}}|{{.HostConfig.RestartPolicy.Name}}|{{range .Mounts}}{{.Type}}:{{.Name}}:{{.Destination}};{{end}}|{{range $k,$v := .NetworkSettings.Networks}}{{$k}}:{{$v.NetworkID}};{{end}}' "$id"
    done
    echo "---images---"
    docker images --format '{{.Repository}}:{{.Tag}}|{{.ID}}|{{.Size}}' | sort
    echo "---volumes---"
    docker volume ls --format '{{.Name}}|{{.Driver}}|{{.Mountpoint}}' | sort
  } > "$out"
  chmod 600 "$out"
}

trap 'rc=$?; echo; echo "!!! ATUALIZACAO INTERROMPIDA (exit=$rc) - NAO REEXECUTAR SEM ANALISAR O ERRO. OPS_ROOT=${OPS_ROOT:-}" >&2' ERR
[ "$(id -u)" -ne 0 ] || abort "execute como usuario do Core (nao root)"
for cmd in git node sqlite3 docker pm2 curl sha256sum; do command -v "$cmd" >/dev/null 2>&1 || abort "comando obrigatorio ausente: $cmd"; done
git -C "$CORE_REPO" rev-parse --is-inside-work-tree >/dev/null 2>&1 || abort "checkout Git do Core nao encontrado em $CORE_REPO"
HEAD_NOW="$(git -C "$CORE_REPO" rev-parse HEAD)"
TREE_NOW="$(git -C "$CORE_REPO" rev-parse 'HEAD^{tree}')"
[ "$HEAD_NOW" = "$CORE_CURRENT_SHA" ] || abort "Core HEAD=$HEAD_NOW; esperado $CORE_CURRENT_SHA"
[ "$TREE_NOW" = "$CORE_CURRENT_TREE" ] || abort "Core tree=$TREE_NOW; esperado $CORE_CURRENT_TREE"
[ -z "$(git -C "$CORE_REPO" status --porcelain --untracked-files=no)" ] || abort "checkout do Core tem alteracoes rastreadas; revise antes"
ORIGIN_URL="$(git -C "$CORE_REPO" remote get-url origin 2>/dev/null || true)"
[ -n "$ORIGIN_URL" ] || abort "remote origin ausente em $CORE_REPO"

OPS_ROOT="$(mktemp -d "$HOME/korrelo-ops-concurrency-fix-20261217-XXXXXX")"
chmod 700 "$OPS_ROOT"
OPS_DIR="$OPS_ROOT/repo"
git clone --depth 1 --single-branch --branch "$OPS_BRANCH" "$ORIGIN_URL" "$OPS_DIR" >/dev/null 2>&1 || abort "falha ao baixar branch operacional $OPS_BRANCH"
test "$(git -C "$OPS_DIR" rev-parse HEAD)" = "$OPS_COMMIT" || abort "commit operacional diverge de $OPS_COMMIT"
test "$(git -C "$OPS_DIR" rev-parse 'HEAD^{tree}')" = "$OPS_TREE" || abort "tree operacional diverge de $OPS_TREE"
test "$(sha256sum "$OPS_DIR/SHA256SUMS.txt" | awk '{print $1}')" = "$OPS_SUMS_SHA256" || abort "SHA-256 de SHA256SUMS.txt diverge"
( cd "$OPS_DIR" && sha256sum -c SHA256SUMS.txt >/dev/null ) || abort "checksum SHA-256 dos scripts operacionais falhou"
echo "OPS_SCRIPTS_OK root=$OPS_ROOT"
export KORRELO_REPO="$CORE_REPO"
export KORRELO_OPS_SCRIPTS="$OPS_DIR"
export KORRELO_CORE_BRANCH="$CORE_RELEASE_BRANCH"

echo "[$(date -u +%FT%TZ)] 01 Diagnostico somente leitura"
DIAG_LOG="$OPS_ROOT/01-diagnostico.log"
if ! bash "$OPS_DIR/01-diagnostico.sh" > "$DIAG_LOG" 2>&1; then
  tail -80 "$DIAG_LOG" >&2
  abort "diagnostico falhou; veja $DIAG_LOG"
fi
BASE="$(ls -1dt "$HOME"/korrelo-release-ops-* 2>/dev/null | head -n1 || true)"
[ -n "$BASE" ] && [ -d "$BASE" ] && [ -f "$BASE/runtime-env.sh" ] && [ -f "$BASE/diagnostico.json" ] && [ -f "$BASE/diagnostico-extra.json" ] || abort "arquivos BASE do diagnostico ausentes"
chmod 700 "$BASE" 2>/dev/null || true
export KORRELO_OPS_BASE="$BASE"
echo "BASE=$BASE"

node - "$BASE" <<'NODE'
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const base = process.argv[2];
const diag = JSON.parse(fs.readFileSync(path.join(base, "diagnostico.json"), "utf8"));
const extra = JSON.parse(fs.readFileSync(path.join(base, "diagnostico-extra.json"), "utf8"));
const failures = [];
if (!diag.queue || diag.queue.ok !== true) failures.push("fila do Core nao pode ser lida");
else {
  if (diag.queue.integrityCheck !== "ok") failures.push(`SQLite do Core integrityCheck=${diag.queue.integrityCheck || "?"}`);
  const counts = diag.queue.counts || {};
  const running = Number(counts.running || 0);
  const queued = Number(counts.queued || 0);
  const active = Array.isArray(diag.queue.active) ? diag.queue.active : [];
  if (running > 0 || active.some((j) => j && j.status === "running")) failures.push("ha DeployJob running; aguarde terminar antes");
  if (queued > 0 || active.some((j) => j && j.status === "queued")) failures.push("ha DeployJob queued; aguarde/cancele pelo painel antes");
  const windowInfo = extra.buildExclusiveWindowFile || {};
  if (windowInfo.exists) {
    if (!windowInfo.readable || !windowInfo.snapshot) failures.push("janela exclusiva presente e ilegivel");
    else if (windowInfo.snapshot.state === "running") failures.push("janela exclusiva em state=running");
  }
}
if (!diag.locks || !diag.locks.worker || diag.locks.worker.exists) failures.push("worker lock presente");
if (!diag.locks || !diag.locks.selfUpdate || diag.locks.selfUpdate.exists) failures.push("self-update lock presente");
if (!diag.drain || diag.drain.exists) failures.push("worker-drain presente");
if (!diag.health || !diag.health.api || diag.health.api.ok !== true) failures.push("health da API do Core nao OK");
if (!diag.health || !diag.health.web || diag.health.web.ok !== true) failures.push("health do Web do Core nao OK");
if (diag.containers && diag.containers.error) failures.push("captura de containers protegidos falhou");
const projects = Array.isArray(extra.mesattaProjects) ? extra.mesattaProjects : [];
if (projects.length !== 1) failures.push(`esperado exatamente 1 projeto Mesatta, encontrado ${projects.length}`);
const project = projects[0] || {};
if (!project.id) failures.push("Mesatta sem projectId");
if (project.autoDeployEnabled === true) failures.push("Mesatta com autoDeployEnabled=true; desative no painel antes");
if (project.skipStagingTest === true) failures.push("Mesatta com skipStagingTest=true (blue-green exige staging)");
if (!project.customDomain) failures.push("Mesatta sem customDomain");
if (project.deployBranch !== "master") failures.push(`Mesatta deployBranch=${project.deployBranch} (esperado master)`);
if (project.lastDeployStatus === "indeterminate") failures.push("Mesatta em lastDeployStatus=indeterminate; reconciliar antes");
const stagingLimit = Number(project.stagingMemoryLimitMb);
if (!Number.isFinite(stagingLimit) || stagingLimit < 768) failures.push(`Mesatta stagingMemoryLimitMb=${project.stagingMemoryLimitMb ?? "null"} (<768)`);
if (failures.length) {
  console.error("NO-GO no diagnostico:\n - " + failures.join("\n - "));
  process.exit(1);
}
console.log(JSON.stringify({
  diagnosticGate: "OK",
  mesattaProjectId: project.id,
  mesattaDeployBranch: project.deployBranch,
  stagingMemoryLimitMb: project.stagingMemoryLimitMb,
  currentImage: project.currentImage,
  protectedContainers: diag.config ? diag.config.protectedContainers : [],
  queue: diag.queue.counts,
}, null, 2));
NODE
export MESATTA_PROJECT_ID="$(node -e 'const fs=require("node:fs"); const e=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(String((e.mesattaProjects[0]||{}).id||""));' "$BASE/diagnostico-extra.json")"
[ -n "$MESATTA_PROJECT_ID" ] || abort "MESATTA_PROJECT_ID nao resolvido"

snapshot_docker "$OPS_ROOT/docker-before.txt"
echo "DOCKER_SNAPSHOT_BEFORE=$OPS_ROOT/docker-before.txt"

core_env_ok() {
  local pm2_app pid
  pm2_app="$(node -e 'const i=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(i.pm2AppName||"korrelo-api")' "$BASE/runtime-info.json")"
  pid="$(pm2 pid "$pm2_app" | head -1 | tr -d '[:space:]' || true)"
  [ -n "$pid" ] && [ -r "/proc/$pid/environ" ] || return 1
  node - "$pid" "$MESATTA_PROJECT_ID" <<'NODE'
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
if (profile && profile !== "economy") failures.push(`perfil atual ${profile}`);
if (/^(1|true|yes|on)$/i.test(ext)) failures.push("Extended autorizado");
if ((env.get("KORRELO_BUILDKIT_MEMORY_MB") || "") !== "1024") failures.push("KORRELO_BUILDKIT_MEMORY_MB != 1024");
if ((env.get("KORRELO_BUILDKIT_CPU_PERCENT") || "") !== "60") failures.push("KORRELO_BUILDKIT_CPU_PERCENT != 60");
if ((env.get("KORRELO_BUILD_AUTO") || "") !== "1") failures.push("KORRELO_BUILD_AUTO != 1");
if ((env.get("KORRELO_BUILD_LOW_MEMORY") || "") !== "1") failures.push("KORRELO_BUILD_LOW_MEMORY != 1");
if ((env.get("KORRELO_AUTO_BUILD_LOW_MEMORY_MB") || "") !== "1280") failures.push("KORRELO_AUTO_BUILD_LOW_MEMORY_MB != 1280");
if ((env.get("KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB") || "") !== "576") failures.push("KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB != 576");
if ((env.get("KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB") || "") !== "2") failures.push("KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB != 2");
if ((env.get("KORRELO_AUTO_BUILD_V8_POOL_SIZE") || "") !== "1") failures.push("KORRELO_AUTO_BUILD_V8_POOL_SIZE != 1");
const allowlist = String(env.get("KORRELO_SEQUENTIAL_PROJECTS") || "").split(",").map((x) => x.trim()).filter(Boolean);
if (!allowlist.includes(projectId)) failures.push("KORRELO_SEQUENTIAL_PROJECTS sem o projeto Mesatta");
if (env.has("KORRELO_SEQUENTIAL_BUILD")) failures.push("KORRELO_SEQUENTIAL_BUILD presente");
if (env.has("KORRELO_BUILD_ADMISSION_DISABLED")) failures.push("KORRELO_BUILD_ADMISSION_DISABLED presente");
if (failures.length) {
  console.error("ENV_CORE_FORA_DO_PADRAO: " + failures.join("; "));
  process.exit(1);
}
console.log("AMBIENTE_AUTO_LOWMEM_1280_OK");
NODE
}
if ! core_env_ok; then
  confirm "O ambiente do Core nao esta no padrao homologado (Auto+LowMemory 1280/576/2/1 + allowlist Mesatta + legado 1024/60). Vou gravar esse ambiente usando 03-configurar-env-core.sh (backup 0600 de /proc/<pid>/environ + helper existente), reiniciando SOMENTE o PM2 do Core. Nenhum container/volume/banco comercial sera tocado."
  run_step "Configurar ambiente do Core auto-lowmem" bash "$OPS_DIR/03-configurar-env-core.sh" auto-lowmem
  core_env_ok || abort "ambiente do Core nao comprovado apos configuracao"
fi

run_step "Preparar checkout de staging do Core (sem tocar no alvo)" bash "$OPS_DIR/10-preparar-staging-core.sh"
run_step "Preparar/validar config local de protecoes" bash "$OPS_DIR/11-preparar-config-protecoes.sh"
run_step "Dry-run real do rollout do Core (somente leitura no alvo)" bash "$OPS_DIR/12-dry-run-core.sh"

confirm "Vou aplicar a atualizacao do Core de $CORE_CURRENT_SHA para $CORE_TARGET_SHA ($CORE_TARGET_TREE). O executor nativo fara backup consistente do SQLite, checagem de migrations (nenhuma nova), builds do Core, restart SOMENTE do PM2 do Core e rollback automatico em falha. Containers comerciais, Canary, bancos, volumes, imagens de rollback e configs ficarao intocados. Prosseguir?"
run_step "Aplicar atualizacao do Core" bash "$OPS_DIR/13-aplicar-core.sh"
run_step "Validar Core pos-atualizacao" bash "$OPS_DIR/14-validar-core.sh"

snapshot_docker "$OPS_ROOT/docker-after.txt"
if ! diff -u "$OPS_ROOT/docker-before.txt" "$OPS_ROOT/docker-after.txt" > "$OPS_ROOT/docker-diff.txt"; then
  cat "$OPS_ROOT/docker-diff.txt" >&2
  abort "containers/imagens/volumes Docker mudaram durante a atualizacao do Core; NAO prossiga para o Mesatta"
fi
echo "DOCKER_SNAPSHOT_INTACTO_OK containers/imagens/volumes identicos"
[ "$(git -C "$CORE_REPO" rev-parse HEAD)" = "$CORE_TARGET_SHA" ] || abort "Core HEAD final diverge do alvo"
[ "$(git -C "$CORE_REPO" rev-parse 'HEAD^{tree}')" = "$CORE_TARGET_TREE" ] || abort "Core tree final diverge do alvo"

echo
echo "================================================================"
echo "CORE_CONCURRENCY_FIX_UPDATE_OK"
echo "================================================================"
echo "BASE=$BASE"
echo "OPS_ROOT=$OPS_ROOT"
echo "OPS_DIR=$OPS_DIR"
echo "CORE_HEAD=$(git -C "$CORE_REPO" rev-parse HEAD) TREE=$(git -C "$CORE_REPO" rev-parse 'HEAD^{tree}')"
echo
echo "PROXIMOS PASSOS (somente depois deste OK):"
echo "1) No PC local, publique o Mesatta em master com o comando exato do runbook (commit $MESATTA_TARGET_SHA)."
echo "2) Na VPS, rode o preflight final:"
echo "   bash \"$OPS_DIR/15-preflight-mesatta.sh\" $MESATTA_TARGET_SHA"
echo "3) Se imprimir PREFLIGHT_MESATTA_OK, abra o painel Korrelo > Mesatta > Deploy manual de producao, confirme o commit 709323536030 e clique UMA vez."
echo "4) Depois do job terminar succeeded, valide:"
echo "   bash \"$OPS_DIR/17-validar-mesatta.sh\" $MESATTA_TARGET_SHA"
echo
echo "NAO executar 06-migrar-uploads (migracao ja concluida)."
