# Fase 1 — perfis de build, cache e diagnóstico (2026-12-11)

## Implementado

- Perfil Econômico: 1024 MB / 60% (padrão).
- Perfil Ampliado: 1280 MB / 60%, somente com autorização explícita.
- Perfil inválido ou ampliado não autorizado falha fechado.
- Requisito real do perfil enviado ao preflight da fila.
- `pids.max` do builder (default 256) aplicado e verificado.
- Cache preservado após falha/cancelamento/Build Only; limpeza só após
  promoção ou staging-only aprovado.
- Diagnóstico classificado na telemetria:
  `builder_memory_saturation`, `builder_oom`, `host_memory_pressure`,
  `disk_pressure`, `telemetry_unavailable`, `none`, `unknown`.
- Limites, watchdog, staging, promoção, rollback e Build Only preservados.

## Benchmark de laboratório (WSL2, 1 vCPU, ~4 GB, produção sintética)

| Configuração | Duração | Pico builder | PSI builder full | MemAvailable mín. | Latência p99 | Erros |
|---|---:|---:|---:|---:|---:|---:|
| 1024 / 60% | 157,3 s | 1026 MB | 16,4% | 2264 MB | 7 ms | 0 |
| 1280 / 60% | 133,1 s | 1280 MB | 0,58% | 2262 MB | 7 ms | 0 |
| 1536 / 60% | 141,7 s | 1536 MB | 0,54% | 2411 MB | 7 ms | 0 |
| 1024 / 80% | 116,6 s | 1024 MB | 23,1% | 2309 MB | 8 ms | 0 |
| Custom 1024 / 60% | 131,1 s | 1024 MB | 9,7% | 2193 MB | 6 ms | 0 |
| pids=128 + parallel=2 | 134,5 s | 1024 MB | 0,83% | 2306 MB | 6 ms | 0 |
| Cache quente | 3,8 s | 1024 MB | 8,9% | 2784 MB | 11 ms | 0 |
| OOM confinado | 6,8 s | 1024 MB | 1,1% | 2301 MB | 10 ms | 0 |

Produção sintética permaneceu `running`, sem OOM e sem erros HTTP em todos os
testes. `dockerd` + `containerd` ficaram em ~130–165 MB; não são o gargalo.

## Limitações

- Uma execução por configuração; variância de laboratório.
- WSL sem swap.
- App Next representativo, não Mesatta.
- 1280 MB não está autorizado na VPS comercial por este documento.
