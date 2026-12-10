# Build isolado e watchdog (Smart Deploy V3)

## Objetivo

Impedir que um build de projeto comprometa a VPS que hospeda Mesatta, MongoDB,
Evolution API, PostgreSQL, Redis e o próprio Korrelo.

## Builder dedicado

O SequentialDeployRunner usa um builder Buildx `docker-container` separado do
daemon de produção. O Compose recebe `BUILDX_BUILDER` e roda o build no builder
limitado.

Limites padrão:

- memória: `min(1536 MB, max(512 MB, 25% da RAM total))`, ajustável em
  `KORRELO_BUILDKIT_MEMORY_MB`
- CPU: `KORRELO_BUILDKIT_CPU_PERCENT=70` de um núcleo
- cpuset: omitido por padrão; use `KORRELO_BUILDKIT_CPUSET` apenas se quiser
  fixar CPUs específicas
- paralelismo BuildKit: `KORRELO_BUILDKIT_MAX_PARALLELISM=1`
- `memory-swap` igual à memória: swap efetivo zero no builder
- `restart-policy=no`
- `default-load=true`
- `cpu-shares=256` (produção tem prioridade relativa)

O builder é criado/reutilizado com nome determinístico. Se o container do
builder não comprovar os limites reais via `docker inspect`, ele é recriado; se
ainda assim não comprovar, o build falha fechado.

Nunca reconfigura, reinicia ou limita o `docker.service` de produção.

## Cancelamento

O watchdog remove **apenas** o builder Buildx (`docker buildx rm --force
--keep-state`) e, se necessário, remove **apenas** o container
`buildx_buildkit_<builder>0`. Não executa `docker restart`, prune de containers,
volume, rede ou banco.

## Watchdog

Amostra a cada 2 s, durante o build:

- `MemAvailable`
- atividade de swap
- PSI de memória
- PSI de CPU (sustentado)
- disco livre

`load1` é registrado como diagnóstico, não como gatilho: em 1 vCPU ele sobe
naturalmente com build e I/O.

CPU no watchdog usa apenas PSI `full`, com janela sustentada. `some` conta
qualquer tarefa esperando CPU, incluindo as do próprio builder limitado a 60%,
e por isso é diagnóstico; numa VPS de 1 vCPU ele fica alto em build legítimo.
`full` só sobe quando todas as tarefas ficam paradas por CPU:

- `full avg10 > 5%`;
- 10 amostras consecutivas de 2 s (~20 s), maior que a janela `avg10` de 10 s;
- um `full = 0` zera a contagem (recuperação).

PSI de memória do host no watchdog usa limites próprios, separados do
preflight, e exige janela sustentada:

- `some avg10 > 10%` ou `full avg10 > 5%`;
- 6 amostras consecutivas de 2 s (~12 s), mais longas que a janela avg10 de 10 s;
- `MemAvailable` e atividade de swap continuam com gatilho mais rápido. O
  preflight de admissão segue conservador; não foi afrouxado.

`MemAvailable`, swap e disco disparam após amostras consecutivas críticas. A
imagem incompleta não é promovida: o runner lança erro antes de
staging/promoção.

Variáveis:

- `KORRELO_BUILD_WATCHDOG_INTERVAL_MS`
- `KORRELO_BUILD_WATCHDOG_BREACHES`
- `KORRELO_BUILD_WATCHDOG_MEM_MB`
- `KORRELO_BUILD_WATCHDOG_CPU_PSI_FULL_MAX`
- `KORRELO_BUILD_WATCHDOG_CPU_BREACHES`
- `KORRELO_BUILD_WATCHDOG_MEMORY_PSI_SOME_MAX`
- `KORRELO_BUILD_WATCHDOG_MEMORY_PSI_FULL_MAX`
- `KORRELO_BUILD_WATCHDOG_MEMORY_BREACHES`

## Auto-deploy

- Por projeto: `autoDeployEnabled=false`.
- Kill switch global: `KORRELO_AUTO_DEPLOY_DISABLED=1|true|yes`.
- Gate de admissão durante upgrade/canário: `KORRELO_BUILD_ADMISSION_DISABLED=1`.
  Webhooks/manuais podem enfileirar, mas o job é criado **pausado**; nenhum
  build começa até um `resume` explícito. Remover a variável no mesmo processo
  não executa os jobs antigos.

Jobs `interrupted` continuam exigindo retry manual; o boot não os reexecuta.

## Cache do builder

- Teto padrão: `KORRELO_BUILDKIT_CACHE_MAX=2GB`.
- O cleanup do deploy executa `docker buildx prune --builder <nome>
  --max-used-space 2GB --force`. Remove apenas cache do builder dedicado.
- Nunca executa `docker system prune`, `docker image prune -a`, remoção de
  volume comercial ou remoção de imagem `commit-*` em uso.
- Se o builder não existir, o GC é um no-op seguro.

## Rollout seguro

1. Aplicar em ambiente descartável com Docker real.
2. Criar builder e confirmar `docker inspect buildx_buildkit_<nome>0` com
   memória, CPU, restart e cpuset corretos.
3. Rodar build sintético com alocação acima do limite e confirmar que o build
   falha e o host permanece responsivo.
4. Rodar watchdog com pressão sintética e confirmar que só o builder é
   removido.
5. Confirmar containers sintéticos de produção, volumes e bancos intactos.
6. Só depois atualizar a VPS comercial.

## Limitação desta entrega

A validação feita no repositório é unitária e de integração com executores
simulados. O ambiente local não possui Docker, então o estresse com Docker real
em host descartável ainda é obrigatório antes do GO de produção.
