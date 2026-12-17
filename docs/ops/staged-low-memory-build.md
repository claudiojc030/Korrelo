# Build de baixa memória em etapas cacheáveis

Checkpoint opt-in para builds de baixa memória: o projeto declara alvos
intermediários do Dockerfile em `.korrelo-build.json` e o Korrelo executa cada
alvo em uma invocação Buildx própria, com cache persistente no builder
isolado. Sem o manifesto, o caminho legado (`buildCandidate`) permanece igual.

## Manifesto

Arquivo na raiz do checkout do projeto:

```json
{
  "version": 1,
  "lowMemory": {
    "staged": true,
    "stages": [
      { "name": "compile", "target": "lowmem-compile" },
      { "name": "generate", "target": "lowmem-generate" },
      { "name": "lint", "target": "lowmem-lint" },
      { "name": "typecheck", "target": "lowmem-typecheck" }
    ],
    "finalTarget": "runner"
  }
}
```

Regras de leitura (`domain/low-memory-staged-build.ts`):

- arquivo ausente, ou `lowMemory.staged !== true` → não opta por etapas;
- arquivo presente e inválido → falha fechada antes de qualquer build/container;
- `version` precisa ser `1`;
- 1..12 etapas, nomes `^[a-z0-9][a-z0-9-]{0,31}$`, targets
  `^[a-z0-9][a-z0-9._-]{0,63}$` (case-insensitive), sem nomes/targets duplicados;
- `finalTarget` é opcional; ausente usa o alvo default do Dockerfile.

O `DeployProjectUseCase` só lê o manifesto quando o plano de build é
`lowMemory`; o manifesto em si nunca é executado, apenas lista nomes/targets.
O cache é *content-addressed* no BuildKit: conteúdo do commit, dependências,
Dockerfile, `.dockerignore` e build args efetivos determinam as camadas. O
manifesto não inventa fingerprint nem reaproveita cache de outra configuração.

## Execução por etapas

`SequentialDeployRunner.runStagedLowMemoryBuild` executa, em ordem:

1. para cada etapa declarada: `docker buildx build --builder <isolado>
   --progress=plain --target <target> --output type=cacheonly`;
2. para a imagem final: `--target <finalTarget> --tag <imagem> --load`;
3. entre etapas e ao final: libera o container do builder com
   `docker buildx rm --force --keep-state`, preservando o volume de cache;
4. antes de cada etapa após a primeira: reavalia o preflight do host e só
   continua com recursos seguros;
5. cada etapa tem seu próprio watchdog e telemetria, com logs
   `[build-stage] name=... phase=cacheonly|final target=... status=started|completed|cancelled|failed elapsedMs=...`;
6. falha/cancelamento persiste o log parcial (via `SequentialDeployError.buildLog`)
   no `DeployRecord`; a etapa exata aparece no erro e no log.

Cancelamento do watchdog remove só o builder (`--keep-state`), nunca produção,
volumes comerciais ou daemon; o cache concluído permanece no volume e é
reaproveitado na retomada. Se o comando de uma etapa terminar depois do
disparo do watchdog, a etapa ainda é marcada como cancelada e não promove
staging/produção (o runner aguarda o cancelamento e lança o erro da etapa).

`DockerComposeOrchestrator.buildLowMemoryStage` monta `KORRELO_BUILD_LOW_MEMORY=1`,
`KORRELO_BUILD_NODE_OPTIONS` e labels de projeto/commit/fingerprint. O nome do
builder e os limites continuam vindo do plano/watchdog existentes; nenhum
limite ou heap novo é alterado por este caminho.

## Limpeza por job

`pruneUnusedBuildArtifacts` não chama mais `docker image prune` nem
`docker builder prune` globais. Ele apenas enforça o teto do cache do builder
isolado (`KORRELO_BUILDKIT_CACHE_MAX`, padrão `2GB`) via
`buildx prune --builder <nome> --max-used-space <teto> --force --timeout 60s`.
Se o container do builder não existir, o método o recria com
`--keep-state` apenas para alcançar o volume de cache, aplica o teto e libera o
container novamente. Imagens, volumes e containers de produção/rollback não são
tocados.

## Evidência de laboratório (2026-12-17)

Ambiente descartável WSL2 Ubuntu 24.04: **1 vCPU, 3919 MB RAM, 2048 MB swap**,
`vm.swappiness=10`, seis serviços HTTP proximos à ocupação de swap de produção
(≈470–500 MB), containers com limites de memória/swap e headroom equivalente
aos serviços comerciais. Core compilado real (`feat/staged-lowmemory-build`)
executado em `node:22-bookworm-slim` com Docker do host; nenhuma mudança em
produção. Logs em `/home/korrelo_homolog/staged-lab-20261217/logs/`.

### Build frio + incremental (Mesatta commit `63d4c81a…`)

- **Frio**: sucesso em **693,4 s**; etapas `compile=240,6 s`,
  `generate=24,3 s`, `lint=35,8 s`, `typecheck=248,0 s`, `image=86,6 s`.
  Builder: pico **1280 MB**, anon 838 MB, file 1055 MB, OOM/OOM-kill 0.
  Host: `MemAvailable` mínimo **1687 MB**, swap em uso máx. 536 MB, PSI
  memória máx. 14,0/11,83; 666 amostras, **0 probes não-200** nos seis
  serviços.
- **Incremental** (mesmo commit/deps/config): sucesso em **94,1 s** (inclui
  esperas de preflight); etapas `compile=4,2 s`, `generate=4,6 s`,
  `lint=3,4 s`, `typecheck=3,3 s`, `image=19,7 s` com camadas `CACHED` no
  volume preservado; builder pico 200 MB; serviços 100% 200.

### Cancelamento + retomada

- **Cancelamento durante compile fresco** (variante de fonte nova, commit
  `b2c3d4e5…`): watchdog cancelou a etapa `compile` em ~71 s; erro registrou
  `name=compile status=cancelled`, log parcial persistido
  (`buildLogLength=7328`), container do builder removido, volume
  `buildx_buildkit_korrelo-buildkit-v3-1280m-60p-1j0_state` preservado, imagem
  não criada, serviços 100% 200.
- **Retomada**: sucesso em **601,6 s** com o cache persistente, imagem
  `sha256:fc9a81f6…`; volume de cache 4,4 GB antes do prune; builder pico
  1138 MB, host `MemAvailable` mínimo 1944 MB, swap máx. 511 MB, OOM 0;
  serviços 100% 200.

### Erro TypeScript real (negativo)

Variante com `__korrelo_lab_type_error2.ts` (commit `c3d4e5f6…`): cancelamento
em compile, retomada executou compile/generate/lint/typecheck e falhou em
`typecheck` em **324,5 s** com
`TS2322 __korrelo_lab_type_error2.ts:1:14 Type 'string' is not assignable to type 'number'`.
Nenhuma tag/imagem foi criada; log de 113,6 KB preservado; builder pico
1173 MB; host `MemAvailable` mínimo 2011 MB; serviços 100% 200.

### Deploy completo Core + blue-green + banco/uploads + rollback

Pelo Core API real (`POST /projects/:id/deploy`) no commit de laboratório
`ed046b12…` (árvore idêntica ao snapshot staged), com produção Mesatta real,
Mongo real compartilhado, quatro modelos de serviços comerciais e nginx real:

- job `succeeded`; build sequencial completou em **648,5 s** (nova
  `.dockerignore` invalidou o cache e forçou compile fresco), estágios
  `compile=176,4 s`, `generate=28,7 s`, `lint=40,3 s`,
  `typecheck=249,4 s`, `image=49,5 s`; builder pico 1280 MB, anon 788 MB,
  file 964 MB, OOM 0; host `MemAvailable` mínimo 1679 MB; serviços/nginx 200.
- staging aprovado no health; **blue-green**: candidato em `18082` aprovado,
  nginx trocado `18080→18082`, container antigo parado/removido, canônico novo
  em `18080` aprovado, nginx devolvido `18082→18080`, candidato removido;
  `lastDeployStatus=succeeded`, `currentImage` novo, `previousImage` anterior.
- **upload** marcador `deployproof-before` preservado no volume e dentro do
  container novo; **Mongo** mesmo container/volume/ID e documento marcador
  preservado; imagem nova labels de projeto/commit/fingerprint conferidos.
- **cleanup**: `pruneUnusedBuildArtifacts` registrou prune global desativado;
  cache do builder isolado foi podado para **2,0 GB** (teto padrão); a lista
  global de imagens só ganhou a tag nova, sem remoção de imagens/volumes
  existentes.
- **rollback** via `DockerComposeOrchestrator.rollback` do Core (compose
  baseline + imagem anterior): container restaurado para a imagem anterior,
  `/health/ready` 200 direto e via nginx, marcador de upload e documento Mongo
  preservados, serviços 100% 200.

Limites honestos do laboratório: o host WSL não reproduziu o disco quase cheio
da VPS (VHD esparso, 6–20% usado); o `SSL_CERT_FILE` do container harness foi
apontado para o CA do host apenas para corrigir a cadeia TLS do laboratório
(sem alteração de código de produção); a retomada após cancelamento de um
`compile` fresco recomeça a etapa RUN não concluída, reaproveitando as camadas
de dependências já em cache, pois o BuildKit só grava a camada concluída.

## Operação

- O caminho em etapas exige `KORRELO_SEQUENTIAL_BUILD=1` (ou
  `KORRELO_SEQUENTIAL_PROJECTS`) como o pipeline sequencial normal.
- O cache do builder deve ser monitorado por volume; para reduzir o teto use
  `KORRELO_BUILDKIT_CACHE_MAX` (valor é repassado ao `buildx prune
  --max-used-space`). Nunca usar prune global no host comercial.
- Rollback de aplicação não desfaz migração de banco; a coexistência
  compartilha Mongo/banco e uploads conforme `docs/ops/zero-downtime-deploy.md`.
- Publicar/aplicar em produção somente após revisão e autorização separadas;
  o laboratório não tocou a VPS comercial.
