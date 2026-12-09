# Rascunho — atualização de segurança operacional de builds

Status: **NÃO PUBLICAR AINDA**. Validado com Docker real em WSL2 descartável.
Ainda recomendado repetir em VM Linux/host descartável antes do rollout amplo.

## Release notes (rascunho)

- Builds de projeto passam a usar um builder BuildKit dedicado, isolado do
  daemon que hospeda as aplicações comerciais.
- Limites reais de memória, CPU, swap, prioridade e paralelismo no builder.
- Watchdog contínuo durante o build com cancelamento restrito ao builder.
- Falha na criação do builder bloqueia o build; aplicações existentes não são
  reiniciadas nem paradas.
- Auto-deploy global pode ser desligado com `KORRELO_AUTO_DEPLOY_DISABLED=1`.
- Jobs interrompidos continuam exigindo retry manual.
- Limpeza de builder órfão no startup do Core, preservando cache.

## Aviso para administradores

Esta atualização altera o caminho de build, não o caminho de runtime das
aplicações. O Docker daemon de produção não é reiniciado nem reconfigurado.

Antes de atualizar:

1. Faça backup verificado do banco do Core (SQLite).
2. Confirme espaço livre para o builder e cache.
3. Confirme Docker Engine, Compose v2 e Buildx funcionando.
4. Mantenha auto-deploy desligado durante a janela de atualização.
5. Não atualize junto com deploy de projeto.

Se o builder isolado não puder ser criado, os builds ficam bloqueados. As
aplicações comerciais continuam rodando com a versão atual.

## Matriz de compatibilidade (validada no laboratório WSL2)

| Componente | Requisito | Status |
|---|---|---|
| Docker Engine | 29.10.1 + Buildx + driver `docker-container` | Validado em WSL2 |
| Docker Compose | v5.8.1 com suporte a `BUILDX_BUILDER` | Validado em WSL2 |
| Buildx | v0.39.1; driver opts `memory`, `memory-swap`, `cpu-quota`, `cpu-shares`, `restart-policy`, `default-load` | Validado em WSL2 |
| BuildKit | v0.35.1 | Validado em WSL2 |
| Linux | kernel 6.18.58.1 WSL2, cgroup v2 | Validado em WSL2 |
| VM Linux completa | kernel/cgroup de VPS | Ainda recomendado antes do rollout amplo |

Evidências: `docs/releases/lab-evidence-2026-12-09.md`.

## Pré-requisitos de recurso

- Mínimo absoluto: 2 GB RAM, 1 vCPU.
- Recomendado: 4 GB RAM, 1–2 vCPU.
- Builder padrão: `min(1536 MB, max(512 MB, 25% da RAM total))`.
- CPU padrão: 70% de um núcleo.
- Swap do builder: zero efetivo (`memory-swap == memory`).
- Disco: pelo menos 30 GB livres; 40–50 GB recomendado para cache e imagens.
- `max-parallelism=1` por padrão.

## Configuração segura para instalações pequenas

```env
KORRELO_BUILDKIT_MEMORY_MB=1024
KORRELO_BUILDKIT_CPU_PERCENT=60
KORRELO_BUILDKIT_MAX_PARALLELISM=1
KORRELO_BUILD_WATCHDOG_MEM_MB=1200
KORRELO_AUTO_DEPLOY_DISABLED=1
```

Use `KORRELO_AUTO_DEPLOY_DISABLED=1` até a validação real do ambiente e do
build sintético.

## Procedimento de atualização (sem reiniciar aplicações comerciais)

1. Backup do SQLite do Core.
2. Colocar o worker de deploy em drain.
3. Parar somente os processos do Core Korrelo (API/Web), nunca Docker, Mesatta,
   Evolution, bancos ou containers de projeto.
4. Publicar o novo Core.
5. Subir o Core e validar `/health`, login e painel.
6. Verificar que nenhum container de projeto mudou de ID, imagem, restart ou
   health.
7. Manter auto-deploy desligado.
8. Executar um build sintético controlado antes do primeiro deploy real.

## Rollback do Core

1. Parar somente o Core.
2. Restaurar a versão/SHA anterior do Core e o backup do SQLite quando aplicável.
3. Subir o Core.
4. Validar `/health` e login.
5. Confirmar que containers comerciais continuam com ID/imagem/health iguais.
6. Não executar `docker compose down`, prune ou restart global.

## Teste de upgrade de instalação anterior

No laboratório:

1. Instalar a versão anterior do Core.
2. Criar projeto sintético com container saudável e imagem atual.
3. Atualizar o Core para esta versão.
4. Confirmar que o container sintético não foi reiniciado nem recriado.
5. Executar build sintético no builder isolado.
6. Confirmar fingerprint, imagem, staging, promoção e rollback.
7. Reverter o Core e confirmar que nada comercial foi tocado.

## Quando o builder não puder ser criado

- O build falha antes de qualquer container de produção.
- Nenhuma imagem em uso é sobrescrita.
- Nenhum Compose estável é publicado.
- O Core permanece online; o problema é reportado no job/log.
- Não há fallback para o builder padrão do daemon de produção.
