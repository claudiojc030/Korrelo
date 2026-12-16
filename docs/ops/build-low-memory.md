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

### Limitação importante: checagem de tipos (`tsc`) não cabe no builder de 1024 MB

Medições reais de `tsc --noEmit` (TypeScript 5.9.3 do lockfile, 1 vCPU,
container isolado):

| Variante | Heap | Resultado |
|---|---:|---|
| `tsc` tsconfig completo | 512/640/768/896/1024/1280/1536 MB | heap OOM em todas; em 1536 MB chegou a ~1,58 GB de anon antes do OOM |
| `tsc` só `src/` (sem testes, scripts, configs, `.next/types`) | 896 / 1024 / 1280 MB | heap OOM em todas; em 1280 MB ficou >1,3 GB de RSS |
| `tsc` só `src/models` (75 arquivos) | 512 MB | heap OOM |
| TypeScript 5.5.4 (teste de regressão de versão) | 896 MB | mesmo OOM |
| `@typescript/native-preview` (`tsgo`) | — | ~1,4 GB em 6 s; morto antes de concluir |

O projeto tem ~3.350 arquivos no programa (9xx de aplicação + ~1.970 `.d.ts`
de dependências, com tipos pesados de Mongoose/Sentry/Next); o typecheck
completo precisa de mais de 1,5 GB de heap. Isso não cabe em um builder de
1024 MB e, se o builder fosse aumentado para 1536/2048 MB, o piso do watchdog
(`builder+256`) passaria de 1792/2304 MB e seria cancelado com os serviços
comerciais vivos em 4 GB — ou seja, não há configuração segura com o watchdog
atual para rodar `tsc` dentro do builder no host de 4 GB.

**Decisão pendente de aprovação:** o patch Mesatta proposto (fora do repositório
Mesatta, em `korrelo-preservation/mesatta-low-memory-proposal-20261216`)
mantém o build normal (`next build`) com typecheck/lint completos e, somente
com `KORRELO_BUILD_LOW_MEMORY=1`, desliga o typecheck embutido do Next e roda
`next lint` em passo próprio. Antes de aprovar, é preciso decidir onde a
checagem de tipos será exigida (por exemplo, no fluxo de desenvolvimento/CI do
projeto) ou aceitar explicitamente essa redução no build de baixa memória.

## Patch Mesatta preparado (não aplicado ao repositório Mesatta)

Artefatos em `C:\Users\Trabalho\korrelo-preservation\mesatta-low-memory-proposal-20261216`:

- `patch.diff` — diff contra `ad14c059a457f0418b12eb54f91df931928ee402`;
- `files/next.config.ts` — opções condicionais em `KORRELO_BUILD_LOW_MEMORY=1`;
- `files/Dockerfile` — `ARG`/`ENV` e escolha `npm run build:lowmem` vs `npm run build`;
- `files/package.json` + `files/scripts/build-lowmem.mjs` — sequência
  compile → generate → lint (e limpeza de `.next` antes de começar).

Em builds normais (`KORRELO_BUILD_LOW_MEMORY` ausente/0), o Dockerfile executa
`npm run build` (`next build`) exatamente como antes, sem pular checagens.

## Validação completa no laboratório

Host descartável WSL2 real: **1 vCPU / 4 GB RAM / 2 GB swap** (`nproc=1`,
`MemTotal≈3919 MB`, `SwapTotal=2048 MB`). Serviços protegidos vivos durante os
builds: Mesatta real em produção (`/health/ready`), MongoDB real, Korrelo API
(com socket Docker) e simulador de ballast equivalente aos demais serviços
comerciais (~140 MB; total de containers ~0,85–0,95 GB; `MemAvailable` ocioso
~2,55–2,59 GB). O Korrelo API rodou em rede do host para alcançar as portas
`127.0.0.1` de staging/produção exatamente como o health checker espera; os
limites do projeto (produção 1024 MB, staging 1024 MB), watchdog, margens e
proteções não foram alterados.

### Build frio real e promoção (commit `e15f5e43a80c…`)

- Imagem Mesatta real compilada com o plano automático de baixa memória
  (`builder 1024 MB / 60% CPU / heap Node 576 MB / semi-space 2 MB / v8-pool 1`),
  `build.args` `KORRELO_BUILD_LOW_MEMORY=1` e `KORRELO_BUILD_NODE_OPTIONS`
  conferidos no compose do job e no log do builder.
- **Build frio concluído** no pipeline sequencial em **286,8 s** (sem OOM do
  builder, sem cancelamento do watchdog). Métricas da janela do build
  (`logs/run-cold-build-e15f5e43.csv`): pico de anon do builder **732 MB**,
  pico de file/page-cache 825 MB, cgroup batendo 1024 MB por cache
  reclamável (não por anon), `MemAvailable` mínimo **1764 MB**, swap usada
  máxima 19 MB, swap I/O máximo 458 páginas/s, PSI memória máximo
  `some=9,92 / full=7,70` (picos breves; não houve 6 amostras consecutivas
  corroboradas pelo host, então o watchdog não cancelou). Serviços protegidos na janela do build: **0 probes não-2xx**
  (Mesatta máx. 7,3 ms / sim 6,2 ms / API 128,9 ms).
- A promoção inicial falhou **antes de tocar produção** porque o laboratório
  ainda não tinha `MONGODB_URI` no ambiente do projeto; após semear o env var
  no projeto, o mesmo commit reutilizou a imagem já construída
  (“build será pulado”), passou no staging e **promoveu** para produção. O
  health de produção passou; o container de teste foi removido. Durante a
  recriação do container de produção, 14 probes da própria Mesatta ficaram
  não-2xx (~14 s de startup do Next); sim/API permaneceram 100% 200.

### Cache quente + falha de produção + rollback (commit de laboratório `b794d688…`)

- Segundo build no mesmo host/builder, com cache do builder preservado
  (`--keep-state`) e dependências/layers reutilizados: **269,2 s**. Métricas
  da janela (`logs/run-warm-rollback-b794d688.csv`): anon máximo **760 MB**,
  `MemAvailable` mínimo **1720 MB**, swap máxima 33 MB, swap I/O 457 páginas/s,
  PSI memória breve `some=13,54 / full=11,82` apenas no início do carregamento
  de contexto (3 amostras corroboradas, abaixo das 6 exigidas; normalizou em
  seguida). **0 OOM e 0 cancelamentos do watchdog**. Serviços protegidos
  durante o build: **0 probes não-2xx** (Mesatta máx. 10,2 ms / sim 13,4 ms /
  API 16,1 ms).
- O commit de laboratório (fora da proposta Mesatta) faz `/health/ready`
  responder 503 somente em produção, mantendo 2xx em staging
  (`KORRELO_DEPLOY_ENV=staging`). O staging passou; a promoção subiu a imagem
  nova; o health de produção falhou após o timeout configurado (120 s) e o
  **rollback restaurou automaticamente a imagem anterior
  `commit-e15f5e43…`**, que voltou a responder 200/healthy. Estado final do
  projeto: `lastDeployStatus=rolled-back`, `currentImage` =
  `commit-e15f5e43…`, `previousImage` = baseline `commit-ad14c059…`. Após o
  rollback, 157 amostras consecutivas ficaram 100% 200 (latências < 10 ms).
  Durante a falha intencional de produção, sim/API ficaram 100% 200; a
  Mesatta ficou indisponível por ~126 s + startup até o rollback (comportamento
  esperado do teste de falha/rollback).

### Limites desta validação

- A checagem de tipos (`tsc --noEmit`) continua fora do builder de 1024 MB e
  depende de aprovação explícita (ver seção acima); o lint roda separado e
  passou no build.
- O watchdog manteve a telemetria de cgroup do builder indisponível dentro do
  container da API no WSL (namespace de PID), usando os sinais do host
  (`MemAvailable`, swap, PSI) como proteção conservadora; nenhum limite foi
  afrouxado. O laboratório usou um host descartável e não acessou produção.
- Logs preservados em
  `/home/korrelo_homolog/korrelo-lowmem-validation/logs/` (`run-cold-build-e15f5e43.csv`,
  `run-promotion-e15f5e43.csv`, `run-warm-rollback-b794d688.csv`).
