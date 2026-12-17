# Build isolado e watchdog (Smart Deploy V3)

## Objetivo

Impedir que um build de projeto comprometa a VPS que hospeda Mesatta, MongoDB,
Evolution API, PostgreSQL, Redis e o próprio Korrelo.

## Builder dedicado

O SequentialDeployRunner usa um builder Buildx `docker-container` separado do
daemon de produção. O Compose recebe `BUILDX_BUILDER` e roda o build no builder
limitado.

## Limites padrão

Para novos deploys em modo automático, memória e CPU vêm do plano calculado
(`docs/ops/build-auto-sizing.md`); os valores abaixo continuam valendo no modo
explícito/legado:

- memória: `KORRELO_BUILDKIT_MEMORY_MB` ou perfil explícito (Economy 1024 MB /
  Extended 1280 MB)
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
- PSI de memória do host
- PSI de CPU (sustentado)
- disco livre
- cgroup do builder: `memory.current`, `memory.peak`, `memory.max`, `memory.events`, `memory.pressure`, `cpu.stat`

`load1` é registrado como diagnóstico, não como gatilho: em 1 vCPU ele sobe
naturalmente com build e I/O.

CPU no watchdog usa apenas PSI `full`, com janela sustentada. `some` conta
qualquer tarefa esperando CPU, incluindo as do próprio builder limitado a 60%,
e por isso é diagnóstico; numa VPS de 1 vCPU ele fica alto em build legítimo.
`full` só sobe quando todas as tarefas ficam paradas por CPU:

- `full avg10 > 5%`;
- 10 amostras consecutivas de 2 s (~20 s), maior que a janela `avg10` de 10 s;
- um `full = 0` zera a contagem (recuperação).

PSI de memória é **global**. O watchdog compara host e cgroup para não matar
build legítimo cujo reclaim está confinado ao builder:

- `some avg10 > 10%` ou `full avg10 > 5%` inicia a janela;
- cancela após 6 amostras se houver corroboração do host:
  - `MemAvailable` perto do piso (`piso + 256 MB`), ou
  - queda de `MemAvailable >= 200 MB` dentro da janela, ou
  - atividade de swap acima do limite, ou
  - OOM no cgroup do builder;
- PSI global alto **sem** corroboração e com builder pressionado é registrado
  como contenção interna e não cancela;
- PSI `full` crítico persistente (>5% por 30 amostras, ~60 s) cancela mesmo sem
  corroboração, alinhado ao critério operacional de 1 minuto;
- OOM no builder (`memory.events.oom`/`oom_kill`) cancela imediatamente e falha
  o build de forma controlada.

`MemAvailable` abaixo do piso, swap e disco continuam com gatilho rápido.

### Telemetria por build

Cada build registra no log do deploy:

- duração e número de amostras;
- menor `MemAvailable`, picos de PSI do host;
- pico de memória do builder (`memory.peak`), limite (`memory.max`);
- `oom`/`oom_kill` do cgroup;
- picos de PSI do builder;
- throttling de CPU (`nr_throttled`, `throttled_usec`);
- motivo do cancelamento.

A linha `[build] telemetria: {...}` é persistida no `DeployRecord` junto com o
log do build.

### Orçamento do build

- O preflight usa o limite REAL do builder (`KORRELO_BUILDKIT_MEMORY_MB`) somado
  a recursos auxiliares (`KORRELO_BUILD_AUX_MEMORY_MB`, padrão 256 MB).
- O heap do build vem do limite do builder (`KORRELO_BUILD_HEAP_RATIO`, padrão
  0.75), nunca do limite de staging.
- `KORRELO_BUILD_MEMORY_REQUIREMENT_MB` pode elevar o requisito, nunca reduzi-lo
  abaixo do builder + auxiliares.

Variáveis:

- `KORRELO_BUILD_WATCHDOG_INTERVAL_MS`
- `KORRELO_BUILD_WATCHDOG_BREACHES`
- `KORRELO_BUILD_WATCHDOG_MEM_MB`
- `KORRELO_BUILD_WATCHDOG_CPU_PSI_FULL_MAX`
- `KORRELO_BUILD_WATCHDOG_CPU_BREACHES`
- `KORRELO_BUILD_WATCHDOG_MEMORY_PSI_SOME_MAX`
- `KORRELO_BUILD_WATCHDOG_MEMORY_PSI_FULL_MAX`
- `KORRELO_BUILD_WATCHDOG_MEMORY_BREACHES`
- `KORRELO_BUILD_WATCHDOG_MEMORY_CRITICAL_BREACHES`
- `KORRELO_BUILD_WATCHDOG_MEMORY_GUARD_MB`
- `KORRELO_BUILD_WATCHDOG_MEMORY_TREND_DROP_MB`
- `KORRELO_BUILD_WATCHDOG_BUILDER_RATIO`
- `KORRELO_BUILD_AUX_MEMORY_MB`
- `KORRELO_BUILD_HEAP_RATIO`
- `KORRELO_BUILD_PROFILE` (`economy` padrão, `extended` exige autorização)
- `KORRELO_BUILD_EXTENDED_AUTHORIZED`
- `KORRELO_BUILDKIT_PIDS_LIMIT`

## Build Only

O modo `POST /projects/:id/build` compila e verifica a imagem sem staging e sem
promoção. Detalhes em `docs/ops/build-only.md`.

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
  --max-used-space 2GB --force --timeout 60s`. Remove apenas cache do builder
  dedicado; se o container do builder não existir, ele é recriado com
  `--keep-state` só para alcançar o volume de cache e liberado em seguida.
- Nunca executa `docker system prune`, `docker image prune -a`, remoção de
  volume comercial ou remoção de imagem `commit-*` em uso.
- Builds com manifesto `.korrelo-build.json` usam etapas cacheáveis
  (`--output type=cacheonly` → `--load`) e liberam o builder com `--keep-state`
  entre etapas; ver `docs/ops/staged-low-memory-build.md`.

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
