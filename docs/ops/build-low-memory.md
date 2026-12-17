# Build de baixa memória (1 vCPU / 4 GB RAM)

## Objetivo

Permitir que o build real do Mesatta (Next.js 15.5.28) rode no host de
**1 vCPU / 4 GB RAM / 2 GB swap** com os serviços comerciais ativos, sem
aumentar a VPS, sem executor externo e sem afrouxar watchdog, margens ou
proteções.

O plano automático padrão continua igual ao entregue em `486be34`: sem
medição, Next.js usa fallback conservador de 5376 MB e bloqueia hosts que não
comportam esse plano. Em host bloqueado por RAM/CPU, o Korrelo tenta então o
plano de baixa memória **somente para stacks com evidência de laboratório**
(hoje `Next.js`).

## Precedência e controles

| Configuração | Efeito |
|---|---|
| `KORRELO_BUILD_LOW_MEMORY=1` | força o plano de baixa memória (host precisa comportar 1024 MB builder + 512 MB de margem/aux = 1536 MB de `MemAvailable`) |
| `KORRELO_BUILD_LOW_MEMORY=0` | desabilita o fallback; mantém o bloqueio/recomendação do plano padrão |
| sem variável | usa o padrão e cai para baixa memória quando o plano padrão não cabe (RAM ou CPU) em Next.js |
| perfil explícito (`KORRELO_BUILD_PROFILE` / `KORRELO_BUILDKIT_MEMORY_MB`) | modo explícito continua intocado |

Constantes do plano de baixa memória (`build-resource-plan.ts`):

- builder: **1024 MB**, CPU **60%** de um núcleo (`maxParallelism=1`, `pids=256`);
- heap Node do build: **576 MB**
  (`NODE_OPTIONS=--max-old-space-size=576 --max-semi-space-size=2 --v8-pool-size=1`);
- requisito de host: `max(piso 1200, max(1024+256, headroom produção)+256) = 1536 MB` de `MemAvailable` antes do build;
- piso do watchdog contínuo (inalterado): `max(builderRequirementMb, 1200) = 1280 MB`.

O modo explícito antigo, o cálculo de margem, o watchdog e a política de disco
não foram alterados.

## O que o Korrelo passa ao projeto

Para projetos **sem Dockerfile customizado**, o `NodeDockerfileGenerator` gera,
no estágio `builder`:

```dockerfile
ARG KORRELO_BUILD_LOW_MEMORY=1
ARG KORRELO_BUILD_NODE_OPTIONS="--max-old-space-size=576 --max-semi-space-size=2 --v8-pool-size=1"
ENV NODE_OPTIONS="${KORRELO_BUILD_NODE_OPTIONS}"
ENV KORRELO_BUILD_LOW_MEMORY="${KORRELO_BUILD_LOW_MEMORY}"
```

e o `DockerComposeFileBuilder` envia `KORRELO_BUILD_LOW_MEMORY: "1"` e
`KORRELO_BUILD_NODE_OPTIONS` em `build.args`. Projetos com Dockerfile próprio
(Mesatta) recebem os mesmos `build.args` via compose; o Dockerfile do projeto
precisa declarar os `ARG`/`ENV` para consumi-los (mudança Mesatta preparada
separadamente para aprovação).

`KORRELO_BUILD_LOW_MEMORY=1` é um contrato opt-in do projeto: sem o tratamento
condicional no `next.config`/script de build do projeto, o Next continua com o
comportamento padrão e pode estourar o heap de 576 MB. O projeto precisa
honrar a variável (ex.: `next.config.ts` e `scripts/build-lowmem.mjs`).
O planejador precisa ser injetado no `DeployProjectUseCase` com
`@Inject(BuildResourcePlannerService)`: sem isso o campo opcional fica `null`,
o `buildPlan` não é aplicado e os `build.args` de baixa memória não chegam ao
compose (regressão coberta por `deploy-project.di.spec.ts`).

## Evidência de laboratório (Mesatta real)

Commit base real: `ad14c059a457f0418b12eb54f91df931928ee402`. Host descartável
WSL2 com `processors=1`, `memory=4GB`, `swap=2GB` (`nproc=1`,
`MemTotal≈3919 MB`, `SwapTotal=2048 MB`). Amostras de cgroup v2 a cada 1 s.
Scripts e resultados em `/home/korrelo_homolog/lowmem-lab` e cópia durável em
`C:\Users\Trabalho\korrelo-preservation\mesatta-auto-build-lab-20261216`.

### Plano padrão (contexto)

Com o `next.config.ts` original, o build em 1 CPU estourou a RAM: em
3584 MB + swap o kernel matou o Node com `anon-rss≈3.5 GB` durante a
compilação Webpack do servidor.

### Reduções testadas (build frio, 1 vCPU)

| Variante | Builder | Resultado | Duração | Pico cgroup / observação |
|---|---:|---|---:|---|
| `lowmem-c` cache padrão + `webpackMemoryOptimizations` + build worker | 2048 MB | heap OOM no compile | ~75 s | cgroup ~1831 MB |
| `lowmem-d` cache filesystem `maxMemoryGenerations=0` | 2048 MB | heap OOM no compile | ~73 s | cgroup ~1734 MB |
| `lowmem-e` cache Webpack desligado | 2048 MB | compile ok; falhou em checks | 81 s compile | cgroup ~2006 MB |
| `lowmem-f` cache off + checks fora do Next + `serverExternalPackages` | 2048 MB | sucesso | 115 s | cgroup 1632 MB; worker server 1212 MB |
| `lowmem-g` idem f + heap 768 | 1536 MB | sucesso | 127 s | cgroup tocou 1536 MB; worker server 1094 MB |
| `lowmem-i` cache off + heap 640 | 1024 MB | heap OOM | ~68 s | anon ~923 MB |
| `lowmem-j` cache off + Sentry webpack off + external packages | 1024 MB | compile ok; falhou na geração estática | 78 s compile | cgroup bateu 1024 MB (anon 968 MB) |
| `lowmem-k2` `experimental.workerThreads` | 1024 MB | rejeitado: `DataCloneError` no config | 64 s compile | anon 884 MB; incompatível |
| Next `--turbopack` | 2048 MB | rejeitado: SIGKILL | 80 s | cgroup 2048 MB |
| **`lowmem-ext2`** igual split2 + `concatenateModules=false` + `serverMinification=false` + lista ampliada de `serverExternalPackages` (mongoose, socket.io, react-pdf, @factible, sharp, dotenv, tailwind-merge) | **1024 MB** | **sucesso** | **111 s** | **cgroup pico 929 MB, anon 772 MB, swap 0** |
| **`lowmem-ext4`** ext2 + desliga tree-shaking/usedExports/innerGraph/sideEffects e externaliza `@sentry/nextjs` | **1024 MB** | **sucesso** | **100 s** | **cgroup pico 906 MB, anon 724 MB, swap 0** |
| `lowmem-ext4-608` mesmo ext4 com heap 608 | 1024 MB | sucesso | 99 s | anon 726 MB (pico passou a ser a geração estática) |
| **`lowmem-ext6`** ext4 com heap **576** e semi-space **2 MB** | **1024 MB** | **sucesso** | **115 s** | **cgroup pico 847 MB, anon 668 MB, swap 0, PSI mem some 0.36/full 0.22** |
| `lowmem-ext3` ext4 sem desligar tree-shaking | 1024 MB | sucesso | 98 s | anon 760 MB, cgroup 898 MB |
| `lowmem-noworker` `webpackBuildWorker=false` | 1024 MB | rejeitado: heap OOM com 640 | 66 s | anon 787 MB |
| `lowmem-ext2-512/576` heap 512/576 | 1024 MB | rejeitado: heap OOM no compile | 42–56 s | precisa de ~640 MB de heap |
| `lowmem-ext5` `workerThreads` na fase generate | 1024 MB | rejeitado: `DataCloneError` (config do Next não clonável) | 101 s | — |
| **`lowmem-split2`** `next build --experimental-build-mode compile` + `generate` separados, cache off, Sentry webpack off, external packages, heap 640 | **1024 MB** | **sucesso** | **117 s** | **cgroup pico 943 MB, anon 878 MB, swap 0, OOM 0** |
| **`lowmem-final-npm`** script proposto inicial (compile + generate + lint), heap 640 | **1024 MB** | **sucesso** | **139 s** | **anon 870 MB, file cache 361 MB, OOM 0, swap 0; host `MemAvailable` mínimo 2466 MB** |
| `lowmem-lint` `next lint` separado (heap 768) | 1024 MB | sucesso | 27 s | anon 453 MB, file 275 MB, cgroup pico 760 MB |

O que fez diferença real:

1. **Separar `compile` e `generate`** (modos experimentais do Next 15.5.28):
   o processo de compilação sai antes da geração estática; elimina a
   sobreposição de pai + dois workers de `isPageStatic`/`exportPages`.
2. **Cache Webpack desligado** no build de baixa memória: o cache em memória
   (mesmo com `maxMemoryGenerations=0`) segurava objetos grandes demais.
3. **`serverExternalPackages`** ampliado no modo de baixa memória: os
   pacotes de produção já presentes no runner (`bcryptjs`, `qrcode`,
   `node-forge`, `xlsx`, `nodemailer`, `imapflow`, `mailparser`, `web-push`,
   `pem`, `otplib`, `jsbarcode`, `jszip`, `mongoose`, `socket.io`,
   `socket.io-client`, `@react-pdf/renderer`, `@factible/cfe`,
   `@factible/validar`, `tailwind-merge`, `dotenv`, `sharp`, `@sentry/nextjs`)
   somados aos dois já existentes (`node-sped-nfe`, `xmllint-wasm`).
   `next-auth` **não** é externalizado (import ESM `next/server` sem extensão
   falha no Node em runtime); permanece empacotado.
4. **Sentry**: `sourcemaps.disable` (os `.map` já eram removidos no
   Dockerfile) e `webpack.disableSentryConfig`; o runtime/Sentry continua no
   bundle.
5. **`experimental.cpus=1` / concorrência estática 1 / minPage 1000** e
   `webpackBuildWorker` explícito (o `webpack` custom desligaria o worker por
   padrão); `serverMinification:false` e, no webpack de baixa memória,
   `cache=false`, `concatenateModules=false`, `usedExports=false`,
   `providedExports=false`, `innerGraph=false`, `sideEffects=false`. Isso
   reduz o pico do compile para ~724 MB de anon; o bundle fica um pouco maior
   apenas nesse modo.
6. **Lint e checagem de tipos fora do processo do Next**: o Next rodava
   typecheck/lint depois do compile, somando memória ao pico. O lint foi
   movido para um passo separado (`next lint`, 453 MB anon) e passa com folga.

### Checagem de tipos sem pular validação (typecheck em camadas)

O build normal (`next build`) continua com typecheck e lint completos. No modo
de baixa memória o Next não roda essas checagens dentro do processo de compile,
mas o `scripts/build-lowmem.mjs` executa **lint e typecheck separados**; o
typecheck não foi removido nem afrouxado.

Abordagens rejeitadas por medição real (TypeScript 5.9.3 do lockfile, 1 vCPU):

| Variante | Resultado |
|---|---|
| `tsc --noEmit` do tsconfig completo (512–1536 MB heap) | heap OOM em todas; em 1536 MB passou de 1,5 GB de anon |
| `tsc` só de `src/` (896–1280 MB) | heap OOM em todas |
| `@typescript/native-preview` (`tsgo` com `GOMEMLIMIT=600MiB`) | exit 137, 249 s, anon máximo 1011 MB, PSI 27,77/23,23 |
| lotes grandes em um único processo / ordem não topológica | ~19 min ou pico acima do builder |

A solução adotada é `scripts/typecheck-lowmem.mjs` (Node com
`--max-old-space-size=768 --max-semi-space-size=2 --v8-pool-size=1`,
`--expose-gc`):

1. copia os fontes do contexto de build para um shadow temporário (symlink para
   `node_modules` e `.next/types` copiado);
2. monta o grafo de importações locais e ordena os componentes fortemente
   conectados em ordem topológica (dependências primeiro);
3. compila em lotes (padrão 20 arquivos, ajustável por `MESATTA_TYPECHECK_BATCH`)
   emitindo `.d.ts` e substituindo no shadow cada fonte já validada pela sua
   declaração — cada arquivo é typechecked (sintaxe, semântica, opções e
   globais) exatamente na sua camada;
4. arquivos com augmentations globais (`declare global/module`, setups de
   teste) são compilados primeiro e reinjetados em todas as camadas e na
   verificação final;
5. ao final valida **todo** o `.next/types` gerado pelo Next (inclusive o
   `validator.ts` de todas as rotas) contra as declarações emitidas.

Só diagnósticos de portabilidade de emissão de declaração
(`TS2742/4023/4025/4058/4060/4022/9006`) são ignorados; quando uma declaração
não pode ser emitida por esse motivo, o arquivo-fonte é mantido no shadow e
continua sendo validado nas camadas seguintes (2 declarações nesse caso no
Mesatta). Qualquer erro real de sintaxe, tipo, opção ou global faz o build
falhar (teste negativo com `TS2322`: ver evidência abaixo).

Medições:

| Medição | Resultado |
|---|---|
| protótipo isolado em container 1024 MB (`lote<=20`) | 212 s, anon máximo 763 MB, pico cgroup 825 MB, swap 0, PSI 0,18/0,00, 1360 fontes (incluindo testes) + 472 tipos Next |
| build frio real no builder 1024 MB / 60% CPU | typecheck `exit=0` em **257,2 s** (48 camadas, 938 fontes + 4 ambientes + 449 tipos Next, 2 portabilidades); builder anon máximo **878 MB**, OOM 0 |
| build quente final (script definitivo) | typecheck `exit=0` em **252,8 s** (48 camadas, 938 fontes + 4 ambientes + 453 tipos Next, 2 portabilidades); builder anon máximo **810 MB**, OOM 0 |
| negativo `TS2322` | `exit=1` em 1 s com `TS2322 src/bad.ts:1:14 Type 'string' is not assignable to type 'number'` (container 1024 MB, pico 143 MB) |

No contexto Docker do Mesatta o `.dockerignore` exclui `desktop`, `*.md`,
configs de teste e `**/*.test.ts(x)` — a mesma visão que o `next build` normal
tem dentro do Docker. Por isso o build valida 938 fontes de aplicação (mais 4
arquivos de ambiente e os tipos gerados pelo Next), não os testes excluídos do
contexto.

## Patch Mesatta preparado (não aplicado ao repositório Mesatta)

Artefatos em `C:\Users\Trabalho\korrelo-preservation\mesatta-low-memory-proposal-20261216`:

- `patch.diff` — diff contra `ad14c059a457f0418b12eb54f91df931928ee402`;
- `files/next.config.ts` — opções condicionais em `KORRELO_BUILD_LOW_MEMORY=1`;
- `files/Dockerfile` — `ARG`/`ENV` e escolha `npm run build:lowmem` vs `npm run build`;
- `files/package.json` + `files/scripts/build-lowmem.mjs` — sequência
  compile → generate → lint → typecheck (e limpeza de `.next` antes de começar);
- `files/scripts/typecheck-lowmem.mjs` — typecheck completo em camadas;
- `apply-mesatta-lowmem-proposal.py` — aplica os arquivos acima em uma cópia do
  commit base (valida que `next.config.ts` ainda não está patcheado).

Em builds normais (`KORRELO_BUILD_LOW_MEMORY` ausente/0), o Dockerfile executa
`npm run build` (`next build`) exatamente como antes, sem pular checagens.

## Checkpoints em etapas cacheáveis (2026-12-17)

O Mesatta passou a expor alvos intermediários no Dockerfile e um manifesto
`.korrelo-build.json` (commit local `63d4c81a…`). O Korrelo executa cada alvo
com `--output type=cacheonly`, libera o builder com `--keep-state` entre
etapas, reavalia o host e persiste logs/etapa exata em cancelamento/falha; a
imagem final usa `--load`. O cache do builder isolado tem teto de 2 GB no
cleanup por job e nenhum prune global de imagens/builder é executado. Detalhes,
contrato do manifesto e evidência completa (frio, incremental, cancelado e
retomado, erro TS2322, deploy blue-green real com Mongo/uploads/rollback):
`docs/ops/staged-low-memory-build.md`.

## Validação completa no laboratório

Host descartável WSL2 real: **1 vCPU / 4 GB RAM / 2 GB swap** (`nproc=1`,
`MemTotal≈3919 MB`, `/swapfile` de 2048 MB). Serviços protegidos vivos durante
os builds: Mesatta real em produção (`/health/ready` via nginx no domínio
`mesatta.lab`), MongoDB real, Korrelo API (com socket Docker e sudo shim para
reload do nginx) e simulador de ballast equivalente aos demais serviços
comerciais (~140 MB). O Korrelo API rodou em rede do host para alcançar as
portas `127.0.0.1` de staging/produção/candidato exatamente como o health
checker espera; os limites do projeto (produção 1024 MB, staging 1024 MB),
watchdog, margens e proteções não foram alterados em nenhuma etapa.

O nginx real 1.24 atendia `mesatta.lab` na porta 80 fazendo proxy para
`127.0.0.1:18080`; cada amostra do monitor fazia probe HTTP real nesse domínio
(porta 80), além de sim e API.

### Build frio + promoção blue-green (commit `f757797a…`, typecheck em camadas)

Nota de ambiente: durante essa janela o `/swapfile` de 2 GB ainda estava
inativo (`SwapTotal=0`); ou seja, o build passou em condição de memória **mais
restritiva** que o host de 2 GB de swap. As janelas seguintes rodaram com o
swap de 2048 MB ativo.

- **Build frio concluído**: `[build-lowmem] compile exit=0 em 188,4 s`,
  `generate 21,4 s`, `lint 32,3 s`, `typecheck exit=0 em 257,2 s` (OOM do Node
  zero; builder OOM/OOM-kill 0). Duração do job: build sequencial
  **693,9 s** + espera de recursos (load) 49 s; deploy total **846,0 s**
  incluindo staging/promoção.
- Métricas da janela (`logs/final-cold-f757797a.csv`, 823 amostras/887 s):
  builder anon máximo **878 MB**, file/page-cache máximo 829 MB, cgroup
  corrente batendo 1024 MB de cache reclamável, `MemAvailable` mínimo
  **1483 MB**, swap 0 MB e swap I/O 0, PSI memória máximo nos samples
  `some=22,5 / full=12,8` (pico breve durante compile; watchdog não cancelou;
  telemetria de cgroup indisponível no namespace WSL como antes, usando sinais
  do host). Serviços protegidos: **0 probes não-2xx** — Mesatta 823/823 200
  (avg 3,16 ms, p95 6,60 ms, máx 43,8 ms), sim 823/823 (avg 1,13 ms, máx
  8,5 ms), API 823/823 (avg 2,99 ms, p95 5,80 ms, máx 34,0 ms).
- **Promoção blue-green real**: candidato subiu em `127.0.0.1:18082` com a
  imagem `commit-f757797af412-15ed16cf2366`; o container antigo continuou em
  `18080`; após healthcheck 2xx do candidato o nginx trocou
  `18080 → 18082` (reload real), o container antigo foi parado/removido, o
  canônico novo subiu em `18080` e passou no healthcheck; o nginx voltou
  `18082 → 18080` e o candidato foi removido. `lastDeployStatus=succeeded`,
  `currentImage=commit-f757797af412…`, `previousImage=commit-e15f5e43a80c…`.
  O log do job registra `promoção blue-green concluída sem downtime`; os
  probes públicos de `mesatta.lab` ficaram 100% 200 durante toda a troca.

### Falha antes da troca de tráfego (candidato reprovado, `b794d688…`)

- Imagem antiga de laboratório reutilizada (build pulado) cujo `/health/ready`
  retorna 503 fora do staging (`KORRELO_DEPLOY_ENV=staging`). Staging passou;
  o candidato de produção subiu em `18082`, foi reprovado no healthcheck de
  produção (120 s) e foi removido. `nginx` nunca saiu de `18080`, o container
  `commit-f757797a…` continuou atendendo, `currentImage` não mudou,
  `lastDeployStatus=failed` e o erro registrado foi
  “Candidato de produção reprovado antes de alterar o tráfego… A versão atual
  continua atendendo normalmente.” (sem rollback de imagem).
- Métricas (`logs/final-pre-switch-failure-b794d688.csv`, 167 amostras/176 s):
  Mesatta **167/167 200** (avg 2,74 ms, p95 4,80 ms, máx 10,0 ms), sim
  167/167 (avg 1,13 ms), API 167/167 (avg 2,67 ms). `MemAvailable` mínimo
  1868 MB, PSI memória máximo 0,7/0,2.

### Build quente com cache + promoção blue-green (commit `854017e5…`, script final)

- Segunda tentativa com `/swapfile` 2048 MB ativa: o primeiro retry dessa
  janela foi cancelado corretamente pelo watchdog ao detectar PSI
  `some=31,25/full=17,18` com `MemAvailable=1424 MB` durante o compile — a
  proteção funcionou e nenhum container de produção foi tocado (janela
  arquivada em `logs/final-warm-cancelled-B.csv`, status `failed`,
  `productionAffected=false`). Com o swap ativo, o retry concluiu com
  segurança.
- **Build quente concluído** em **502,8 s** (compile 175,9 s, generate 21,9 s,
  lint 33,4 s, typecheck 252,8 s; `exit=0` em todos). Métricas da janela
  (`logs/final-warm-854017e5.csv`, 632 amostras/663 s): builder anon máximo
  **810 MB**, file máximo 890 MB, pico cgroup 1024 MB, OOM 0; telemetria do
  runner: `outcome=completed`, `minMemAvailableMb=1550`,
  `maxMemoryPsiSome=7,27`, `maxMemoryPsiFull=5,61`, `maxSwapActivityPages=0`.
  Monitor: `MemAvailable` mínimo **1556 MB**, swap usada 0 MB, swap I/O máximo
  3 páginas/s. Serviços protegidos: **0 probes não-2xx** — Mesatta 632/632 200
  (avg 3,47 ms, p95 6,70 ms, máx 175,3 ms em um probe durante a troca), sim
  632/632 (avg 1,12 ms), API 632/632 (avg 2,78 ms, p95 5,70 ms).
- **Promoção blue-green real**: candidato em `18082` aprovado, nginx
  `18080 → 18082`, antigo removido, canônico novo `commit-854017e5ba75-ff405e1e22f9`
  aprovado em `18080`, nginx `18082 → 18080`, candidato removido.
  `lastDeployStatus=succeeded`; `previousImage=commit-f757797af412…`.

### Rollback depois do switch de tráfego (commit de laboratório `0507c500…`)

Gate somente de laboratório (fora da proposta Mesatta): o primeiro hostname de
produção (candidato) grava um marcador no volume `uploads-data` e passa no
health; o container canônico novo, com outro hostname e o mesmo volume, falha
em `/health/ready` (503) depois que o nginx já foi trocado para o candidato.

- O gate de laboratório (fora da proposta Mesatta) exigiu apenas ajustar a permissão do volume descartável de uploads (o usuário `node` do container precisa escrever o marcador). A imagem C já construída foi reutilizada no retry (build pulado).
- **Candidato aprovado** (23:16:42, ~17 s), nginx trocado `18080 → 18082`,
  container antigo removido e canônico novo iniciado. O canônico novo falhou no
  healthcheck (503 por 120 s); a partir de 23:18:44 o Korrelo executou o
  rollback: removeu o canônico parcial, restaurou a imagem anterior
  `commit-854017e5…` pelo compose estável, confirmou o healthcheck e devolveu
  o nginx `18082 → 18080`; às 23:19:01 o rollback foi concluído e o candidato
  removido. O deploy inteiro levou **184,3 s** (incluindo os 120 s de timeout
  do canônico).
- Estado final: `lastDeployStatus=rolled-back`,
  `currentImage=commit-854017e5ba75-ff405e1e22f9`,
  `previousImage=commit-f757797af412…`, container de produção `healthy` em
  `18080`, nginx em `18080`, nenhum container candidato/staging remanescente.
- Métricas da janela (`logs/final-post-switch-rollback-0507c500.csv`, 187
  amostras/197 s): **0 probes não-2xx** em todos os serviços — Mesatta
  **187/187 200** (avg 3,51 ms, p95 6,60 ms, máx 52,2 ms), sim 187/187
  (avg 1,05 ms), API 187/187 (avg 2,49 ms, p95 4,90 ms, máx 11,8 ms).
  `MemAvailable` mínimo 1880 MB, swap usada 0 MB, swap I/O máximo 2 páginas/s,
  PSI memória máximo 1,2/0,5. O candidato continuou atendendo o domínio público
  durante todo o timeout do canônico e a restauração da versão anterior.

### Limites desta validação

- O typecheck em camadas preserva a validação de tipos/lint no build de baixa
  memória, mas não executa `tsc --noEmit` sobre testes/desktop excluídos do
  contexto Docker (mesma visão do `next build` normal dentro do Docker). Ele é
  específico do patch Mesatta (`scripts/typecheck-lowmem.mjs`); o Korrelo
  continua passando `KORRELO_BUILD_LOW_MEMORY=1` como contrato opt-in.
- A promoção blue-green exige domínio + nginx + pipeline sequencial + staging
  e container anterior em execução; sem isso o fluxo legado é usado. Ele
  compartilha banco/volumes entre versões durante a coexistência — migrações
  no startup e estado de instância única seguem as premissas documentadas em
  `docs/ops/zero-downtime-deploy.md`; o rollback de tráfego não desfaz
  migrações de banco.
- O watchdog manteve a telemetria de cgroup do builder indisponível dentro do
  container da API no WSL (namespace de PID), usando os sinais do host
  (`MemAvailable`, swap, PSI) como proteção conservadora; nenhum limite foi
  afrouxado (o cancelamento do primeiro retry quente é prova disso). O
  laboratório usou um host descartável e não acessou produção.
- Logs preservados em
  `/home/korrelo_homolog/korrelo-lowmem-validation/logs/` e cópia em
  `C:\Users\Trabalho\korrelo-preservation\mesatta-low-memory-proposal-20261216\validation`:
  `final-cold-f757797a.csv`, `final-pre-switch-failure-b794d688.csv`,
  `final-warm-cancelled-B.csv`, `final-warm-854017e5.csv`, janela de rollback
  e respectivos `*-summary.txt`.
