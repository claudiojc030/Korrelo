# Dimensionamento automático do build (Resource Manager V1)

## Objetivo

Ao clicar em **Deploy** no painel, o Korrelo calcula sozinho os recursos do
builder isolado a partir de evidência real do projeto e do host, sem depender de
perfis fixos Economy (1024 MB) / Extended (1280 MB) nem de executor externo
(GitHub Actions, WSL2 ou VPS separada).

O mesmo cálculo decide:

- **executar** quando o host comporta o build (o deploy segue o fluxo normal);
- **bloquear preventivamente** quando o host não comporta, sem tocar em
  containers, volumes ou produção, exibindo diagnóstico e recomendação de
  infraestrutura no painel e no job.

## Precedência

| Configuração | Modo | Comportamento |
|---|---|---|
| `KORRELO_BUILD_AUTO=1` | `auto` | força o plano automático mesmo com variáveis legadas presentes |
| sem `KORRELO_BUILD_PROFILE` e sem `KORRELO_BUILDKIT_MEMORY_MB` | `auto` | padrão para instalações novas |
| `KORRELO_BUILD_PROFILE=economy\|extended` | `explicit-profile` | preserva o perfil explícito antigo (Extended continua exigindo `KORRELO_BUILD_EXTENDED_AUTHORIZED=1`) |
| `KORRELO_BUILDKIT_MEMORY_MB=<MB>` sem `KORRELO_BUILD_PROFILE` | `explicit-legacy` | preserva o override legado de operador |

Em modo explícito o Korrelo **não altera** silenciosamente o limite escolhido.
Se o histórico provar que o limite explícito é insuficiente, o painel mostra
`review_explicit_profile` com a instrução para remover o override legado ou
definir `KORRELO_BUILD_AUTO=1`.

## Como o plano é calculado

1. **Observações reais** (somente leitura):
   - linhas `[build] telemetria: {...}` dos últimos 20 `DeployRecord`s do
     projeto (`peakMemoryMb`, `anonPeakMb`, limite do builder, desfecho,
     diagnóstico);
   - perfis de laboratório válidos já existentes (`ResourceProfileService`).
2. **Memória do builder**:
   - build bem-sucedido com pico próximo do limite (>= 85%) → mantém o limite
     comprovado (não reduz com base em medição censurada);
   - build bem-sucedido com pico abaixo disso → pico × 1,25, arredondado para
     degraus de 256 MB;
   - falha anterior com `builder_memory_saturation`/`builder_oom` → limite
     falho + 256 MB como piso;
   - sem medição → fallback conservador por framework (Next.js: **5376 MB**).
3. **CPU**: em 1 vCPU mantém 60% de um núcleo; em 2 vCPU usa 100%; em máquinas
   maiores usa até 2 núcleos (200%), sempre preservando um núcleo para a
   produção e sujeito ao watchdog/PSI existente. O teto legado de 95% de um
   núcleo permanece inalterado para perfis explícitos.
4. **Host** (mesma fórmula do preflight, sem afrouxar margens):
   `MemAvailable exigido = max(piso 1200 MB, max(builder + 256 MB auxiliares,
   headroom da produção) + 256 MB de margem + staging)`. O pipeline sequencial
   não soma staging na fase de build; staging é avaliado na própria fase.
5. **Bloqueio preventivo**: falta de RAM, CPU mínima da stack (Next.js: 2
   vCPUs) ou disco gera `blocked=true`, diagnóstico (`host_memory_insufficient`,
   `host_cpu_insufficient`, `host_disk_insufficient`) e recomendação com a
   memória total mínima estimada da VPS (`usedByOtherWorkloads + requiredHostMemory`).

O cálculo é puro (`domain/build-resource-plan.ts`) e não executa Docker, não
altera o host e não persiste decisão; o `BuildResourcePlannerService` apenas lê
host, histórico e perfis.

## Diagnóstico e recomendação no painel

- `GET /monitoring/resource-profiles` devolve `buildPlan` além dos perfis.
- O card **Build e staging** mostra plano selecionado, diagnóstico e
  recomendação de infraestrutura.
- O dry-run de deploy (`DeployButton`) mostra o mesmo plano antes de enfileirar.
- O job de deploy e seus logs registram `[build-plan]` e `[build] diagnóstico`.
- Falha real de build continua distinguindo saturação do limite do builder
  (`builder_memory_saturation`/`builder_oom`) de pressão real do host
  (`host_memory_pressure`), explicando qual infraestrutura precisa melhorar.

## Evidência de laboratório (Mesatta real)

Commit medido: `ad14c059a457f0418b12eb54f91df931928ee402`, build frio
(`cache=cold`), imagem real de produção, host descartável WSL2 x86_64/cgroup v2.
Relatórios preservados em `/home/korrelo_homolog/korrelo-profile-reports` e
cópia durável em `C:\Users\Trabalho\korrelo-preservation\mesatta-auto-build-lab-20261216`
(`reports/`, `logs/`, `README.md`).

Validação real do próprio código novo com Docker 29.10.1/BuildKit v0.39.1:
`IsolatedBuildKitBuilder.ensure({ memoryMb: 1536, cpuPercent: 200 })` criou o
builder `korrelo-buildkit-v3-1536m-200p-1j`, o `docker inspect` comprovou
memória, `cpu-quota=200000` e `pids-limit=256`, e `cancel()` removeu o builder
com verificação (`verified=true`). Log em
`mesatta-auto-build-lab-20261216/logs/real-docker-builder-check.log`.

| Limite do builder | CPUs | Resultado | Duração | Cgroup |
|---:|---:|---|---:|---|
| 5120 MB | 8 | falha (`exit=102`, OOM em `next build`) | 260 s | `oom_killed=true`, pico 5121 MB |
| 5376 MB | 8 | sucesso | 238 s | pico 5377 MB, sem OOM |
| 5632 MB | 8 | sucesso | 253 s | pico 5633 MB, sem OOM |
| 6144 MB | 8 | sucesso | 213 s | pico 6145 MB, sem OOM |
| 8192 MB | 8 | sucesso (referência) | 211 s | pico 3739 MB, sem OOM |
| 5376 MB | 2 | sucesso | 343 s | pico 5377 MB, sem OOM |

Staging isolado do mesmo commit (container iniciado manualmente no
laboratório, com Mongo efêmero e `DB_HEALTH_INTERVAL_MS=5000` para o watchdog
do Mesatta conectar):

| Limite | Resultado |
|---:|---|
| 512 MB | falha: heap do Node estoura no bootstrap (`exit=134`, JS heap out of memory) |
| 768 MB | saúde OK em ~13 s, uso ~607 MiB, pico de cgroup 768 MiB |
| 1024 MB | saúde OK em ~11 s, uso ~505 MiB, pico de cgroup 780 MiB |

O health check do laboratório só passa depois que o watchdog do Mesatta
reconecta o Mongo; por isso a validação manual usa `DB_HEALTH_INTERVAL_MS=5000`.
O harness de perfil completo registrou `buildOutcome=success` em 2 vCPUs, mas o
probe HTTP dele na porta 18080 não alcançou o staging durante a janela; a
validação de staging acima foi feita em execução isolada na porta 18085.
Limite de staging abaixo de 768 MB não é seguro para este commit.

## Recomendação de VPS (com serviços comerciais existentes)

- **Builder**: mínimo provado **5376 MB**; 5120 MB falha.
- **Memória livre exigida no host**: `5376 + 256 aux + 256 margem = 5888 MB`
  de `MemAvailable` antes do build (fase de build do pipeline sequencial).
- **VPS mínima calculada pelo painel**:
  `RAM total >= (RAM total - MemAvailable) + 5888 MB`, arredondada para o
  próximo tamanho comercial. O valor exato depende do consumo real dos
  serviços comerciais (MongoDB, Evolution, PostgreSQL, Redis, Mesatta, Korrelo
  e SO) medido no momento do deploy.
- Com consumo de fundo em torno de 2,0–2,3 GB, **8 GB de RAM** é o menor tamanho
  comercial que passa pela fórmula, mas com pouca folga (~0,3 GB além do
  requisito). **16 GB de RAM** é o alvo seguro recomendado para absorver picos
  do cache do Docker/BuildKit e evitar cancelamento pelo watchdog.
- **CPU**: **2 vCPUs** é o mínimo provado para Next.js: o mesmo build frio de
  Mesatta em 5376 MB concluiu em **342,7 s** com 2 vCPUs (contra 238 s com 8
  vCPUs), sem OOM; 1 vCPU é bloqueado preventivamente pelo plano. O build usa
  até 2 núcleos no modo automático e preserva 1 núcleo para a produção.
- **Disco**: manter a política existente (`evaluateBuildDiskPolicy`); o
  laboratório usou ~11,3 GB de estimativa para build frio + cache + exportação
  + reserva.

## Migração de instalações existentes

Instalações antigas que ainda tenham `KORRELO_BUILDKIT_MEMORY_MB=1024` ou
`KORRELO_BUILD_PROFILE=economy/extended` continuam em modo explícito. Para
ativar o dimensionamento automático **sem editar o código**:

1. Fazer backup do ambiente atual do Core (procedimento padrão de rollout).
2. Remover `KORRELO_BUILDKIT_MEMORY_MB`, `KORRELO_BUILD_PROFILE` e
   `KORRELO_BUILD_EXTENDED_AUTHORIZED` do processo do Core **ou** definir
   `KORRELO_BUILD_AUTO=1` (esta variável vence os overrides legados, mantendo-os
   documentados para rollback).
3. Reiniciar apenas o Core pelo procedimento operacional aprovado (sem
   `pm2 save` não autorizado, sem tocar em containers comerciais).
4. Abrir o painel do projeto e conferir o card **Build e staging**: deve
   mostrar o plano automático (`5376 MB` no primeiro build do Next.js) e o
   diagnóstico do host.
5. Clicar em **Deploy**. Se o host for insuficiente, o painel bloqueia antes de
   qualquer build e mostra a recomendação de RAM/CPU/disco.

`KORRELO_BUILDKIT_CPU_PERCENT` continua válido no modo legado; no modo
automático o CPU vem do plano (até 2 núcleos). `KORRELO_AUTO_BUILD_*` permite
ajustes explícitos de fallback/margem para manutenção avançada, sempre
documentados na evidência do plano.

## Modo de baixa memória (1 vCPU / 4 GB)

Em host bloqueado por RAM/CPU (por exemplo 1 vCPU / 4 GB com serviços
comerciais ativos), o modo automático tenta um plano de baixa memória para
`Next.js` antes de bloquear: builder **1024 MB**, CPU 60% de 1 núcleo, heap
Node **576 MB** e `--max-semi-space-size=2 --v8-pool-size=1`, exigindo
**1536 MB** de `MemAvailable` (fórmula e piso do watchdog inalterados).
`KORRELO_BUILD_LOW_MEMORY=1` força o modo; `=0` desabilita o fallback e mantém
o bloqueio/recomendação padrão. Perfis explícitos continuam intocados.

O Korrelo passa KORRELO_BUILD_LOW_MEMORY=1 e KORRELO_BUILD_NODE_OPTIONS via
uild.args do compose e ARG/ENV no Dockerfile gerado. O projeto precisa
honrar essa variável (contrato opt-in); o patch Mesatta correspondente está
preparado separadamente para aprovação em
korrelo-preservation/mesatta-low-memory-proposal-20261216 e ainda **não foi
aplicado** ao repositório Mesatta. O build de baixa memória preserva lint e
typecheck completo em camadas (scripts/typecheck-lowmem.mjs), incluindo
.next/types; técnicas e evidências estão em docs/ops/build-low-memory.md.

Validação completa no laboratório descartável 1 vCPU / 4 GB / 2 GB swap com
serviços protegidos vivos: build frio do Mesatta real com o patch passou
(typecheck em camadas exit=0; anon máximo 878 MB), promoção blue-green sem
nenhum probe não-2xx; build quente com o script definitivo passou em 502,8 s
(anon máximo 810 MB, swap 0, sem OOM/cancelamento); falha antes do switch
manteve a produção intacta; falha depois do switch fez rollback de tráfego com
0 probes não-2xx. A promoção/rollback sem downtime está documentada em
docs/ops/zero-downtime-deploy.md.

## Limitações e pontos de atenção

- O primeiro deploy de um projeto Next.js sem histórico usa o fallback de
  5376 MB; depois do primeiro build bem-sucedido o Korrelo passa a usar o pico
  real do projeto.
- O plano automático dimensiona o **builder**; o limite de staging continua
  sendo a configuração por projeto. Para Mesatta, staging precisa de pelo menos
  768 MB (recomendado 1024 MB); 512 MB falha no bootstrap.
- Nenhum limite do watchdog, margem de segurança ou política de disco foi
  afrouxado.
- Nada nesta entrega acessa a VPS de produção; a coleta de métricas reais e a
  aplicação do ambiente ficam sob autorização do proprietário.
