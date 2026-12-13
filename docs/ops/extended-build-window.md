# Janela exclusiva de Build Only (perfil Extended supervisionado)

Procedimento operacional para **uma única tentativa de Build Only** com o perfil
Extended (1280 MB / 60% CPU), retornando obrigatoriamente ao perfil Economy
(1024 MB / 60% CPU).

> Esta janela **não** promove, não publica, não cria staging e não executa
> `pm2 save`. Ela apenas permite que **um** Build Only previamente aprovado
> rode, e mantém toda a fila global bloqueada até a restauração do Economy.

## 1. Modelo de estado

O estado fica em `~/.korrelo/build-exclusive.json` (modo `0600`). Enquanto o
arquivo existir, a fila global não inicia **nenhum** job.

| Estado | Significado | O que pode rodar |
| --- | --- | --- |
| `armed` | Janela criada; nenhum job vinculado | Nada |
| `reserved` | Um Build Only foi criado e vinculado ao `jobId` | Nada |
| `authorized` | Operador aprovou explicitamente aquele `jobId` | Nada |
| `ready` | Operador liberou a execução | Somente o `jobId` autorizado |
| `running` | Worker marcou o início do job autorizado | Somente ele |
| `recovery_required` | Job terminou/falhou/interrompeu, ou operador desistiu | Nada até o release |

Regras garantidas pelo código:

- **Sem TTL.** `updatedAt`/`expiresAt` antigos não liberam a fila.
- **Sem herança.** O worker busca o `jobId` autorizado diretamente; não pega o
  job mais antigo da fila.
- **Uso único.** `reserve` só existe em `armed`; `authorize` exige o `jobId`
  reservado; `ready` exige `authorized`; depois de `running` não há retorno.
- **Admissão bloqueada.** Durante a janela, `enqueue` aceita apenas o Build
  Only do projeto autorizado no estado `armed`; `retry` e `resume` são
  recusados; jobs já enfileirados não iniciam.
- **Restart invalida liberação.** Se o Core reiniciar em `ready` ou `running`,
  o estado vira `recovery_required` e o job não roda sozinho.
- **Release fail-closed.** Só é aceito em `recovery_required`, com o processo
  real em Economy (1024 MB / 60% CPU), admissão liberada, nenhum job
  `running` e o Build Only autorizado fora de `queued`/`running`.

O lock entre processos é um diretório (`build-exclusive.json.lock`) criado com
`mkdir` atômico, e as escritas usam arquivo temporário + `rename`. O banco não
é usado como fonte de autorização; a atomicidade é do filesystem local.

## 2. Endpoints administrativos

Todos usam o `JwtAuthGuard` global (mesmo acesso do painel). Substitua
`$API`, `$TOKEN` e `$PROJECT_ID`.

```bash
# Estado atual
curl -fsS -H "Authorization: Bearer $TOKEN" "$API/deploy-jobs/build-window"

# 1) Armar (fila bloqueada; nenhum build começa)
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"projectId\":\"$PROJECT_ID\",\"reason\":\"extended-supervised\"}" \
  "$API/deploy-jobs/build-window/arm"

# 2) Aprovar o jobId exato retornado pelo Build Only
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"jobId\":\"$JOB_ID\"}" \
  "$API/deploy-jobs/build-window/authorize"

# 3) Liberar a execução (valida Extended real no processo)
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" \
  "$API/deploy-jobs/build-window/ready"

# 4) Desistir antes do término (mantém a fila bloqueada)
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"reason":"operador desistiu"}' \
  "$API/deploy-jobs/build-window/abandon"

# 5) Release após restaurar e validar Economy
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" \
  "$API/deploy-jobs/build-window/release"
```

O Build Only é enfileirado pelo endpoint normal:

```bash
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"commit":"<SHA completo de 40 caracteres>"}' \
  "$API/projects/$PROJECT_ID/build"
```

## 3. Pré-requisitos (NO-GO se qualquer um falhar)

1. `git -C "$REPO" rev-parse HEAD` é a versão aprovada (hoje `b2ba0ed`).
2. `GET /health` responde 200.
3. Não existe `~/.korrelo/build-exclusive.json`.
4. Nenhum `DeployJob` com status `queued` ou `running` (consulta read-only no
   Prisma). Se houver job antigo, cancele antes de armar.
5. O perfil real do processo é Economy: `KORRELO_BUILDKIT_MEMORY_MB=1024`,
   `KORRELO_BUILDKIT_CPU_PERCENT=60`, sem `KORRELO_BUILD_PROFILE=extended`.
6. `KORRELO_AUTO_DEPLOY_DISABLED=1`, admissão liberada
   (`KORRELO_BUILD_ADMISSION_DISABLED` ausente/`0`).
7. `ecosystem.config.js` corresponde ao processo PM2 atual: `pm_cwd`,
   `pm_exec_path`, interpretador e `args`.
8. Gates de host: memória disponível, swap livre, PSI, disco.
9. Mesatta `running` e saudável; apenas observado, nunca alterado.
10. Backup de `/proc/<pid>/environ` criado com `umask 077` e modo `0600`.

### Backup do ambiente real

```bash
PID="$(pm2 pid korrelo-api | head -1)"
umask 077
BACKUP="$HOME/korrelo-profile-backups/korrelo-api-$(date +%Y%m%dT%H%M%S).env"
mkdir -p "$(dirname "$BACKUP")"
cp "/proc/$PID/environ" "$BACKUP"
chmod 600 "$BACKUP"
stat -c '%a %n' "$BACKUP"
```

O backup contém segredos. Nunca imprima o conteúdo; apague-o após o teste.

## 4. Ativação Extended (sequência exata)

### 4.1 Armar a janela ANTES do restart

```bash
curl ... POST /deploy-jobs/build-window/arm
curl ... GET  /deploy-jobs/build-window
# exigido: {"active":true,"snapshot":{"state":"armed",...}}
```

### 4.2 Reiniciar o Core com Extended (delete + start)

`pm2 restart --update-env` **não remove** variáveis antigas. Use
`delete` + `start` com o ambiente original + overrides.

Helper recomendado (executado no host, sem imprimir valores):

```bash
node "$REPO/scripts/ops/korrelo-profile-switch.cjs" \
  --backup "$BACKUP" \
  --app korrelo-api \
  --repo "$REPO" \
  --pm2 "$(command -v pm2)" \
  --mode extended
```

O helper:

- lê o backup NUL e aplica apenas os overrides do modo;
- compara `pm_cwd`/`pm_exec_path`/interpretador/args com o ecosystem antes de
  qualquer `delete`;
- executa `pm2 delete` seguido de `pm2 start ecosystem.config.js --only
  korrelo-api --update-env`;
- nunca executa `pm2 save` e nunca imprime valores de ambiente.

Não execute `pm2 save`.

### 4.3 Validar o processo real

```bash
NEWPID="$(pm2 pid korrelo-api | head -1)"
tr '\0' '\n' < "/proc/$NEWPID/environ" | grep -E '^KORRELO_(BUILD_PROFILE|BUILD_EXTENDED_AUTHORIZED|BUILDKIT_MEMORY_MB|BUILDKIT_CPU_PERCENT)='
# esperado: extended / 1 / 1280 / 60
curl -fsS "$API/health"
curl -fsS -H "Authorization: Bearer $TOKEN" "$API/deploy-jobs/build-window"
# esperado: state=armed
```

Se qualquer validação falhar, restaure o Economy imediatamente pela seção 6.
A janela permanece, então a fila continua bloqueada.

## 5. Executar o único Build Only

1. Enfileire com `POST /projects/$PROJECT_ID/build`.
2. Guarde o `jobId` retornado.
3. Confirme `GET /deploy-jobs/build-window`:
   - `state=reserved`
   - `authorizedJobId` **igual** ao `jobId`
4. Confirme que o job está `queued`, `trigger=build`, do projeto autorizado.
5. `POST /build-window/authorize` com esse `jobId`; confirme `authorized`.
6. `POST /build-window/ready`; confirme `ready`. O `ready` valida o perfil
   Extended real do processo e recusa se estiver Economy.
7. Acompanhe o job até status terminal (`succeeded`, `failed`, `canceled`,
   `interrupted`). Não enfileire nada mais.

Observação: se o preflight recusar recursos, o `runJob` devolve o job para a
fila e a janela vai para `recovery_required`. Não há segunda tentativa nesta
janela: restaure o Economy, cancele o job pendente e faça o release.

## 6. Restauração obrigatória ao Economy

Isso deve ocorrer **independentemente do resultado** do Build Only.

```bash
# Mesmo backup, agora restaurando o ambiente original (Economy)
node "$REPO/scripts/ops/korrelo-profile-switch.cjs" \
  --backup "$BACKUP" \
  --app korrelo-api \
  --repo "$REPO" \
  --pm2 "$(command -v pm2)" \
  --mode restore
```

O modo `restore` recusa o backup se ele não estiver em 1024 MB / 60% CPU,
sem `KORRELO_BUILD_PROFILE` e sem `KORRELO_BUILD_EXTENDED_AUTHORIZED`.

Se o Core não subir com o ambiente original e for necessário bloquear a
admissão emergencialmente, use o mesmo backup com `--mode blocked`. Isso
mantém a fila bloqueada e permite recuperação posterior.

```bash
node "$REPO/scripts/ops/korrelo-profile-switch.cjs" \
  --backup "$BACKUP" \
  --app korrelo-api \
  --repo "$REPO" \
  --pm2 "$(command -v pm2)" \
  --mode blocked
```

Depois valide o processo real:

```bash
NEWPID="$(pm2 pid korrelo-api | head -1)"
tr '\0' '\n' < "/proc/$NEWPID/environ" | grep -E '^KORRELO_(BUILD_PROFILE|BUILD_EXTENDED_AUTHORIZED|BUILDKIT_MEMORY_MB|BUILDKIT_CPU_PERCENT)='
# esperado: sem BUILD_PROFILE/auth; memória=1024; CPU=60
curl -fsS "$API/health"
```

Só depois disso:

```bash
curl ... POST /deploy-jobs/build-window/release
curl ... GET  /deploy-jobs/build-window   # active=false
curl ... GET  /deploy-jobs/stats          # fila retomada
```

O release **recusa** se:

- o processo real não estiver em Economy 1024/60;
- `KORRELO_BUILD_ADMISSION_DISABLED` ainda estiver ativo;
- houver job `running`;
- o Build Only autorizado ainda estiver `queued`/`running`. Nesse caso cancele
  o job e repita o release.

Builder Extended, se existir, só deve ser removido por nome exato e depois do
release, com `docker buildx rm --force --keep-state <nome>`. Nunca use prune
global.

## 7. Recuperação manual (API indisponível ou estado ilegível)

O sistema é fail-closed. **Não apague arquivos sem antes garantir o Economy.**

1. Verifique se o Core está de pé: `pm2 describe korrelo-api`, `/health`.
2. Se o PM2 estiver em estado desconhecido, restaure com o helper `restore` e o
   backup original.
3. Valide o ambiente real em `/proc/<pid>/environ` (1024/60, sem Extended).
4. Confirme no banco que não há `DeployJob` `running`.
5. Se o Core estiver saudável, use a API:
   - `POST /build-window/abandon` se ainda não estiver em `recovery_required`;
   - `POST /build-window/release`.
6. Somente se o arquivo estiver ilegível ou o lock estiver stale:
   - confirme que nenhum processo do Core está escrevendo;
   - mova `~/.korrelo/build-exclusive.json` e `.lock` para
     `~/.korrelo/audit/build-exclusive-<timestamp>/` (não delete sem cópia);
   - registre o conteúdo movido no relatório;
   - reinicie o Core apenas se necessário;
   - confirme que a fila voltou e que o perfil é Economy.

Se houver build Docker órfão após um restart, ele deve ser identificado e
encerrado antes do release. O release do código só verifica jobs no banco; a
verificação de containers/buildx é manual e obrigatória.

## 8. Matriz de falhas

| Falha | Estado da trava | Ação |
| --- | --- | --- |
| Antes de armar | inexistente | Nada a restaurar |
| Depois de armar, antes do restart | `armed` | Restaurar Economy (se necessário), `abandon`, `release` |
| Durante o swap do PM2 | arquivo persiste | Restaurar PM2 com backup; validar; `abandon`/`release` |
| Extended ativo, antes do Build Only | `armed`/`reserved`/`authorized` | Restaurar Economy; `abandon`; `release` |
| Durante o Build Only | `running` | Esperar ou reiniciar; restart vira `recovery_required` |
| Queda de conexão do operador | persiste | Reconectar e consultar `GET /build-window` |
| Restart inesperado do Core | `ready`/`running` → `recovery_required` | Restaurar Economy; `release` |
| Falha na restauração do PM2 | trava mantida | Corrigir PM2; se necessário iniciar com `KORRELO_BUILD_ADMISSION_DISABLED=1`; nunca liberar a fila |
| JSON inválido / lock stale | fila bloqueada | Recuperação manual da seção 7 |

## 9. Critérios objetivos de GO / NO-GO

**GO** somente se todos forem verdadeiros:

- versão aprovada e health OK;
- nenhuma janela existente e nenhum job `queued`/`running`;
- PM2 atual idêntico ao `ecosystem.config.js`;
- perfil real Economy 1024 MB / 60% CPU;
- backup `0600` criado e legível;
- gates de memória/swap/PSI/disco atendidos;
- Mesatta running/saudável e intocado;
- janela `armed` antes do restart;
- após o restart: `/proc/<pid>/environ` Extended correto e janela ainda `armed`;
- Build Only enfileirado, `jobId` confirmado e autorização única;
- `ready` aceito com Extended real;
- restauração Economy validada no `/proc` antes do release;
- release aceito e fila retomada.

**NO-GO** se:

- a fila não puder ser consultada;
- houver job ativo ou janela anterior não resolvida;
- o ecosystem divergir do processo;
- o Core não voltar saudável;
- o ambiente real divergir do esperado;
- a restauração Economy falhar;
- houver build/container órfão sem verificação;
- qualquer etapa exigir `pm2 save` para "funcionar".

## 10. Riscos residuais e limites

1. A exclusividade usa filesystem local (lock por `mkdir`). Não é suportado
   filesystem de rede/`NFS`; o Core é single-host.
2. Não há transação de banco para a autorização. A atomicidade é do arquivo;
   o banco guarda o job, não a autorização.
3. `pm2 delete` + `start` causa indisponibilidade curta do Core.
4. Sem `pm2 save`, um reboot durante o teste volta ao dump anterior (Economy).
5. O builder Extended é provisionado/validado no primeiro `ensure()` do Build
   Only; não há CLI para pré-provisionar.
6. O release valida o processo da API, não o PM2 dump nem containers Docker.
   A checagem de Docker/buildx órfão é manual.
7. Nenhum teste desta alteração foi executado na VPS, contra o Mesatta ou com
   build comercial. Os testes de concorrência e de máquina de estados foram
   locais/laboratório.
8. O backup de ambiente contém segredos e deve ser apagado após o teste.
