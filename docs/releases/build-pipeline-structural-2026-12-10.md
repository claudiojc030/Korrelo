# Pipeline de build — correção estrutural (2026-12-10)

## O que mudou

- Watchdog lê o cgroup do builder (`memory.current`, `memory.peak`,
  `memory.max`, `memory.events`, `memory.pressure`, `cpu.stat`) além do host.
- PSI global não cancela sozinho quando a pressão está confinada ao builder.
- Cancelamento continua em: `MemAvailable` abaixo do piso, swap acima do
  limite, disco abaixo do mínimo, OOM no builder, PSI global corroborado por
  queda de memória/swap e PSI `full` crítico persistente por ~60 s.
- Telemetria por build é anexada ao log do deploy:
  `[build] telemetria: {...}`.
- Preflight do build usa o limite REAL do builder + recursos auxiliares, não
  mais `1024` fixo.
- Heap do Dockerfile Node vem do limite do build, não do staging.
- Dockerfile gerado define `NEXT_TELEMETRY_DISABLED=1` e `CI=1`.
- Limites do builder permanecem: **1024 MB RAM, swap zero, 60% de CPU,
  paralelismo 1, restart=no**.

## Evidência de laboratório (WSL2, Docker real)

Host do laboratório: 1 vCPU, 3919 MB RAM, sem swap.

### Build Next.js representativo com builder de 1 GB

- Imagem: Next.js 15.1.6, App Router, 20 rotas, `/` com 80 componentes.
- Dockerfile multi-stage equivalente ao gerado pelo Korrelo.
- `NODE_OPTIONS=--max-old-space-size=768`, `NEXT_TELEMETRY_DISABLED=1`,
  typecheck e lint do Next **mantidos**.
- Resultado: **build concluído com sucesso**.
- `memory.peak`: **1.080.647.680 bytes (~1030,6 MiB)**.
- `memory.max`: **1.073.741.824 bytes (1024 MiB)**.
- `memory.events.max`: **8963** (reclaim/throttle no limite, sem OOM).
- `memory.events.oom` / `oom_kill`: **0**.
- PSI do host: `some` máximo **0,91%**, `full` máximo **0,40%**.
- `MemAvailable` mínimo observado: **3.028.340 KB (~2,89 GiB)**.
- CPU: `nr_periods=585`, `nr_throttled=291`, `throttled_usec=13.035.534`
  (~13 s throttled).
- Exportação da imagem: ~29 s adicionais.

Segunda execução, sem cache de camadas, com amostragem do PSI do builder:

- `memory.current` máximo: **1.074.040.832 bytes (~1024,2 MiB)**.
- `memory.peak` do cgroup: **1.074.401.280 bytes (~1024,5 MiB)**.
- `memory.events.max`: **22.398**.
- `memory.events.oom_kill`: **0**.
- PSI do builder: `some` máximo **2,48%**, `full` máximo **2,46%**.
- PSI do host: `some` máximo **3,26%**, `full` máximo **2,66%**.
- `MemAvailable` mínimo: **2.863.396 KB (~2,73 GiB)**.
- CPU: `nr_throttled=845`, `throttled_usec=34.053.660` (~34 s throttled).

Leitura: o build representativo **cou** em 1 GB, mas no limite: houve reclaim
intenso e throttling de CPU. O host permaneceu com folga e PSI baixo. Isso não
prova que o Dockerfile real do Mesatta cabe; o build do Mesatta precisa da
mesma medição.

A telemetria separa o pico amostrado do build (`memory.current`) do pico
histórico do cgroup (`memory.peak`). `memory.peak` não é zerado entre builds no
mesmo builder; por isso o watchdog usa `memory.current` e a telemetria registra
os dois valores.

### OOM dentro do builder

Build sintético alocando memória até estourar o cgroup de 1 GB:

- Build falhou com `ResourceExhausted: cannot allocate memory` (exit 102).
- Container do builder: `OOMKilled=true`.
- Container sintético de produção: `running=true`, `OOMKilled=false`,
  `restarts=0`, 36 amostras de vida durante o teste.
- Host antes: `MemAvailable=2.938 MB`; depois: `MemAvailable=2.963 MB`.
- Nenhum serviço comercial foi tocado; o teste foi local.

## Limitações

- O build de laboratório é representativo, não é o Dockerfile real do Mesatta.
- Se o Mesatta tiver Dockerfile próprio, o heap do build não é controlado pelo
  gerador do Korrelo; o limite de 1 GB do cgroup continua valendo.
- `memory.peak` pode exceder `memory.max` por uma pequena margem durante
  reclaim; o sinal de OOM continua sendo `memory.events.oom_kill`.
- Kernel sem PSI de CPU/memória: o watchdog cai para os sinais disponíveis.
- O laboratório não tinha swap; a VPS comercial tem 2 GB de swap.
