# Build Only — homologação de compilação (2026-12-10)

## Entrega

- Gatilho `build` na fila de deploy.
- `POST /projects/:id/build` (202), protegido pelo `JwtAuthGuard` global.
- `SequentialDeployRunner.prepare({ buildOnly: true })` para após construir e
  verificar a imagem.
- Nenhum staging, promoção, rollback ou healthcheck de produção.
- `currentImage`, `previousImage`, Compose estável, variáveis e estado do
  projeto não são alterados.
- Telemetria da compilação é anexada ao `DeployRecord`.
- Imagem `commit-<sha>-<fingerprint>` permanece disponível para reuso por um
  deploy posterior.
- Build Only recusa tag existente sem identidade comprovada.
- Build Only não usa fallback legado.
- Build Only não executa prune de imagens/cache.

## Segurança

- Respeita `WorkerLock`, fila global, gate de admissão e preflight.
- Usa exclusivamente o BuildKit isolado.
- Limites preservados: 1024 MB RAM, 60% CPU, swap zero, paralelismo 1,
  `restart=no`.
- Watchdog de memória, PSI, swap, disco e OOM inalterado.
- Build Only não pode herdar job comercial aberto, nem um job comercial pode
  herdar um Build Only.
- Job `build` com sucesso não conta como deploy implantado.

## Evidência de laboratório (WSL2/Docker real)

Build via `docker compose build app_staging` com `BUILDX_BUILDER` isolado,
equivalente ao caminho do orquestrador:

| Verificação | Resultado |
|---|---|
| `build_exit` | **0** |
| Containers de staging criados | **nenhum** |
| Container sintético de produção antes/depois | **mesmo ID** |
| Produção sintética em execução | **true** |
| Imagem construída | `sha256:fde79828...04340df` |
| Tamanho | **784.802.869 bytes** |
| Imagem executável sem rebuild | **image-ok** |

Telemetria real do builder de 1 GB (medições anteriores no mesmo laboratório):

- `memory.current` máximo: **1.074.040.832 B (~1024,2 MiB)**.
- `memory.peak` do cgroup: **1.074.401.280 B (~1024,5 MiB)**.
- `memory.events.oom_kill`: **0**.
- PSI builder: `some` **2,48%**, `full` **2,46%**.
- PSI host: `some` **3,26%**, `full` **2,66%**.
- OOM sintético: build falhou com `ResourceExhausted`, builder
  `OOMKilled=true`, produção sintética intacta (`running=true`, 36 amostras de
  vida).

## Testes

- API: suíte completa.
- Web: suíte completa.
- TypeScript, ESLint e build completos.
- Testes específicos:
  - runner Build Only não chama `startStaging`;
  - use case não altera imagens, Compose ou estado do projeto;
  - fila recusa concorrência com job comercial;
  - Build Only aprovado não bloqueia deploy real do mesmo commit;
  - tag existente sem identidade é recusada;
  - reuso de imagem comprovada sem rebuild.
