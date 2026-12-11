# Perfis de build e cache (Fase 1)

## Perfis

| Perfil | Memória | CPU | Ativação |
|---|---:|---:|---|
| Economia (padrão) | 1024 MB | 60% | automático |
| Ampliado | 1280 MB | 60% | explícita |

O perfil Ampliado exige as duas variáveis:

```env
KORRELO_BUILD_PROFILE=extended
KORRELO_BUILD_EXTENDED_AUTHORIZED=1
```

Sem a autorização, o build falha fechado e não inicia. O perfil não substitui
o preflight: memória, swap, PSI, disco e reservas da produção continuam sendo
avaliados.

`KORRELO_BUILDKIT_MEMORY_MB` continua sendo um override explícito de operador.
O default sem override é **1024 MB**, nunca calculado para cima.

## Admissão

- A fila passa o requisito real do perfil ao preflight.
- O runner reavalia a fase de build com o pico da produção.
- Falta de margem rejeita o build; não reduz a produção.
- O perfil Ampliado continua sujeito ao mesmo watchdog e limites de host.

## Cache

- Cache do builder é preservado após falha, cancelamento e Build Only.
- A limpeza só ocorre após promoção bem-sucedida ou staging-only aprovado.
- Teto de cache: `KORRELO_BUILDKIT_CACHE_MAX` (default `2GB`).
- O prune continua restrito ao builder isolado; nunca toca imagens de produção.

## Processos

- `KORRELO_BUILDKIT_PIDS_LIMIT` (default 256) é aplicado ao container do
  builder via `docker update --pids-limit`.
- `max-parallelism=1` permanece o padrão.
- Um build por vez na VPS.

## Diagnóstico

A telemetria registra `diagnosis`:

- `builder_memory_saturation`
- `builder_oom`
- `host_memory_pressure`
- `disk_pressure`
- `telemetry_unavailable`
- `none` / `unknown`

O watchdog e os thresholds não foram alterados.
