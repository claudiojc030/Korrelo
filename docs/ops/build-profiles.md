# Perfis de build e cache (Fase 1)

## Perfis

| Perfil | Memória | CPU | Ativação |
|---|---:|---:|---|
| Automático (padrão) | calculado (Next.js: 5376 MB sem histórico) | até 2 núcleos | padrão sem override |
| Economia | 1024 MB | 60% | explícito / legado |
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
Sem nenhum override (`KORRELO_BUILD_AUTO` ausente, sem perfil e sem memória
explícita), o padrão agora é o **dimensionamento automático** descrito em
[`build-auto-sizing.md`](./build-auto-sizing.md). `KORRELO_BUILD_AUTO=1` força o
modo automático mesmo quando variáveis legadas existem no ambiente.

### Conflito entre perfil e memória explícita

- Sem `KORRELO_BUILD_PROFILE`: o override explícito de memória é preservado
  como **legacy override** (compatibilidade).
- Com `KORRELO_BUILD_PROFILE=economy`: a memória explícita precisa ser 1024 MB.
- Com `KORRELO_BUILD_PROFILE=extended`: a memória explícita precisa ser 1280 MB.
- Qualquer divergência falha fechado antes do build, com mensagem explícita.

### Ciclo de vida do builder

- `ensure()` revalida o builder a cada compilação; se ele foi removido
  externamente, o cache é invalidado e o builder é recriado/validado.
- Builder dos outros perfis do Korrelo é removido por nome explícito, com
  `--keep-state`, ao validar o perfil atual.
- A limpeza nunca usa prune global e nunca toca imagens/containers comerciais.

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

## Ativação supervisionada do Ampliado

A troca temporária para Extended exige a janela exclusiva de Build Only,
`delete` + `start` exato no PM2 e retorno obrigatório ao Economy antes de
liberar a fila. Procedimento completo em
[`extended-build-window.md`](./extended-build-window.md).
