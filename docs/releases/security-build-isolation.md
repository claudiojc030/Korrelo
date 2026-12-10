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
- Detecção de Docker Engine, Compose, Buildx e cgroup v2; incompatibilidade
  bloqueia o build com mensagem explícita.
- GC do cache exclusivo do builder com teto de 2 GB; nunca toca em imagens de
  produção ou volumes comerciais.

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

## Configuração efetiva dos bloqueios no PM2

O `ecosystem.config.js` não define estas variáveis; o PM2 herda o ambiente do
shell no `start/restart --update-env` e o `pm2 save` grava no dump.

Antes do upgrade, no shell do operador:

```bash
export KORRELO_BUILD_ADMISSION_DISABLED=1
export KORRELO_AUTO_DEPLOY_DISABLED=1
pm2 restart ecosystem.config.js --update-env
pm2 save
```

Verificação (somente leitura):

```bash
pm2 env korrelo-api | grep -E 'KORRELO_BUILD_ADMISSION_DISABLED|KORRELO_AUTO_DEPLOY_DISABLED'
# ou:
tr '\0' '\n' < /proc/$(pm2 pid korrelo-api)/environ | grep KORRELO
```

O self-update detached herda o ambiente do processo da API; ainda assim,
confirme os dois valores depois do restart. Se o `pm2 save` não for executado,
um reboot pode perder as variáveis. Alternativa: definir as variáveis no
`ecosystem.config.js` da instalação, com revisão do operador.

**Importante:** o gate de admissão cria novos jobs como **pausados**. Remover
`KORRELO_BUILD_ADMISSION_DISABLED` não executa jobs antigos; é necessário
`resume` explícito de cada job.

## Plano de canário (VPS comercial)

### Antes de tocar no Core

Somente leitura:

1. Registrar SHA atual do Core e imagem/tag.
2. Registrar `docker ps`, `docker inspect` de Mesatta, Evolution, bancos e Redis:
   ID, imagem, StartedAt, RestartCount, health, redes, portas, volumes.
3. Verificar `MemAvailable`, swap, PSI, load e disco.
4. Confirmar backup verificado do SQLite.
5. Confirmar Docker Engine, Compose, Buildx e cgroup v2.
6. Configurar `KORRELO_BUILD_ADMISSION_DISABLED=1` e auto-deploy desligado.

### Atualização

1. Drenar o worker.
2. Parar somente API/Web do Korrelo.
3. Publicar o Core novo.
4. Subir somente o Core.
5. Validar `/health`, login, painel e monitoramento.
6. Repetir `docker inspect` dos containers comerciais e comparar com a linha de
   base. Nenhum container de projeto pode ter sido reiniciado.

### Canário exclusivo sem liberar a fila

1. Subir o Core com `KORRELO_BUILD_ADMISSION_DISABLED=1`; o startup pausa
   todos os jobs já enfileirados.
2. Confirmar que jobs comerciais aparecem pausados e **não** estão em
   `running`.
3. Remover `KORRELO_BUILD_ADMISSION_DISABLED` e reiniciar somente o Core. Com o
   gate removido, jobs pré-existentes continuam pausados pelo startup.
4. Criar/enfileirar **somente** o projeto sintético de canário.
5. O worker executa apenas o job novo; jobs comerciais antigos seguem pausados.
6. Para liberar um job comercial, usar `resume` explícito, um por vez.

Nunca remova o gate com jobs comerciais não pausados em execução.

### Primeiro build controlado

Somente após autorização separada:

1. Remover `KORRELO_BUILD_ADMISSION_DISABLED`.
2. Executar um projeto sintético ou o projeto canário em janela de manutenção.
3. Confirmar no log: builder isolado, limites de 1024 MB/70%, cgroup v2.
4. Confirmar watchdog ativo durante o build.
5. Acompanhar memória, CPU, PSI e disco.
6. Confirmar staging, promoção e rollback.
7. Manter auto-deploy desligado até o canário concluir.

### Critérios de abortar imediatamente

- Mesatta/Evolution/bancos mudarem ID, imagem, restart ou health.
- `MemAvailable` cair abaixo de 1,2 GB ou PSI full passar de 0,01.
- CPU do host ficar saturada por mais de 60 s sem resposta do painel.
- Builder ultrapassar os limites comprovados ou não for cancelável.
- Qualquer container comercial for recriado ou reiniciado.
- Health do Core ou do projeto canário falhar.
- Build iniciar sem o builder isolado comprovado.

## Rollback do Core

Esta release P0 **não adiciona migrations**. O rollback de código para o SHA
anterior pode manter o SQLite atual; restaurar backup antigo só é necessário se
houver corrupção/incompatibilidade comprovada, nunca por padrão.

1. Manter `KORRELO_BUILD_ADMISSION_DISABLED=1` durante o rollback.
2. Parar somente o Core.
3. Restaurar SHA/imagem anterior. O SQLite atual pode ser mantido porque não há
   migration nova nesta release.
4. Se houver suspeita de corrupção, restaurar o backup verificado e validar
   com `sqlite3 dev.db "PRAGMA integrity_check;"`.
5. Subir o Core.
6. Validar `/health`, login e painel.
7. Confirmar containers comerciais com os mesmos IDs/imagens/health da linha
   de base.
8. Não executar `docker compose down`, prune, restart do daemon ou remoção de
   volumes.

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
