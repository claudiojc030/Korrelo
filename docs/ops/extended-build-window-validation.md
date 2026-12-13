# Validação da janela exclusiva de Build Only

Data: 2026-12-12
Escopo: correções de exclusividade, persistência sem TTL e recuperação segura.
Nenhuma VPS, Mesatta, build comercial ou `pm2 save` foi tocado.

## 1. Alterações implementadas

- `apps/api/src/modules/projects/infrastructure/build-exclusive-window.ts`
  - arquivo persistente `~/.korrelo/build-exclusive.json` (modo `0600`);
  - estados `armed` → `reserved` → `authorized` → `ready` → `running` →
    `recovery_required`;
  - lock atômico por `mkdir` e escrita por arquivo temporário + `rename`;
  - **sem TTL**: timestamps antigos não liberam a fila;
  - release somente em `recovery_required`.
- `deploy-queue.service.ts`
  - admissão bloqueada durante a janela;
  - `reserve` + `bindJob` vinculam o `jobId` ao Build Only;
  - o worker busca **diretamente** o `jobId` autorizado, sem herdar o job mais
    antigo;
  - `retry`/`resume` recusados durante a janela;
  - restart em `ready`/`running` vira `recovery_required`;
  - `arm` usa o mesmo `WorkerLock` do worker, eliminando a janela entre a
    checagem da fila e a criação da trava;
  - `release` valida o perfil real do processo, admissão, job `running` e o
    Build Only autorizado.
- `deploy-jobs.controller.ts`
  - endpoints `GET/POST /deploy-jobs/build-window/{arm,authorize,ready,abandon,release}`.
- `scripts/ops/korrelo-profile-switch.cjs`
  - `delete` + `start` com o ambiente original;
  - valida `pm_cwd`, `pm_exec_path`, interpretador e `args` contra o
    `ecosystem.config.js`;
  - nunca executa `pm2 save`.
- `docs/ops/extended-build-window.md`
  - procedimento definitivo, matriz de falhas e GO/NO-GO.

## 2. Testes automatizados

| Verificação | Resultado |
| --- | --- |
| `npx tsc -p apps/api/tsconfig.json --noEmit` | OK |
| ESLint nos arquivos alterados | OK |
| Jest `build-exclusive-window` + `deploy-queue.service` | **53/53 passed** |
| Suíte completa da API | 138 suites passed, 1 suite failed pré-existente |
| Testes da suíte completa | 1456 passed, 1 failed, 1 skipped |

A única falha da suíte completa é
`rollout-bootstrap.spec.ts` (caminho de shell no Windows), sem relação com a
fila ou com a janela exclusiva. As 53 asserções da fila/janela passaram.

Cobertura relevante:

- trava não expira com `updatedAt`/`expiresAt` antigos;
- segundo Build Only é recusado;
- autorização exige o `jobId` reservado;
- `ready` sem Extended é recusado; release sem Economy é recusado;
- job antigo na fila não roda durante a janela;
- restart em `ready` invalida a execução;
- `retry`/`resume` bloqueados;
- lock ocupado impede `arm`;
- JSON inválido permanece fail-closed.

## 3. Concorrência real de processos

Teste fora do Jest, com **8 processos Node independentes** disputando o mesmo
arquivo de janela em um diretório temporário:

```text
{
  "winners": 1,
  "losers": 7,
  "state": "reserved"
}
```

Conclusão: o `mkdir` do lock é atômico entre processos; apenas um pedido
consegue reservar a janela. O banco **não** participa da autorização, então não
há “consulta seguida de update” para a exclusividade. A atomicidade é do
filesystem local; isso é uma limitação documentada, não uma transação SQL.

## 4. PM2 real (container de laboratório)

O laboratório usado foi `pm2-lab` (container Docker isolado, Node 22, PM2),
sem relação com o Core de produção.

### 4.1 `restart --update-env` não remove variáveis

```text
--- restart --update-env com Extended no ambiente do comando ---
KORRELO_BUILDKIT_MEMORY_MB=1280
KORRELO_BUILD_EXTENDED_AUTHORIZED=1
KORRELO_BUILD_PROFILE=extended
KORRELO_TEST_EXTRA=old
KORRELO_TEST_ORIGINAL=keep

--- restart --update-env SEM Extended no ambiente do comando ---
KORRELO_BUILDKIT_MEMORY_MB=1280
KORRELO_BUILD_EXTENDED_AUTHORIZED=1
KORRELO_BUILD_PROFILE=extended
KORRELO_TEST_EXTRA=old
KORRELO_TEST_ORIGINAL=keep
```

Conclusão: `restart --update-env` **não** é rollback exato; as variáveis
Extended permanecem.

### 4.2 `delete` + `start` com o ambiente original

```text
--- delete + start com ambiente original ---
KORRELO_TEST_EXTRA=old
KORRELO_TEST_ORIGINAL=keep
```

`pm2 jlist` depois do restart:

```json
{
  "cwd": "/app",
  "exec": "/app/app.js",
  "interp": "node"
}
```

Conclusão: o `delete` + `start ecosystem.config.js --only lab --update-env`
removeu `KORRELO_BUILD_PROFILE`, `KORRELO_BUILD_EXTENDED_AUTHORIZED` e
`KORRELO_BUILDKIT_MEMORY_MB`, preservando o ambiente original e o
cwd/script/interpretador.

### 4.3 Script operacional (`korrelo-profile-switch.cjs`)

O próprio script foi executado no laboratório:

```text
--- extended ---
KORRELO_BUILDKIT_CPU_PERCENT=60
KORRELO_BUILDKIT_MEMORY_MB=1280
KORRELO_BUILD_EXTENDED_AUTHORIZED=1
KORRELO_BUILD_PROFILE=extended
KORRELO_TEST_EXTRA=old
KORRELO_TEST_ORIGINAL=keep

--- restore ---
KORRELO_BUILDKIT_CPU_PERCENT=60
KORRELO_BUILDKIT_MEMORY_MB=1024
KORRELO_TEST_EXTRA=old
KORRELO_TEST_ORIGINAL=keep
```

Teste de recusa: backup sem `KORRELO_BUILDKIT_CPU_PERCENT`:

```text
exit=1
backup não está em CPU 60 (valor=ausente)
app_continua_online
```

Conclusão: o script falha **antes** do `delete`, e o processo antigo continua
rodando. Nenhum valor de segredo foi impresso.

## 5. Matriz dos cenários obrigatórios

| # | Cenário | Evidência | Status |
|---|---|---|---|
| 1 | Trava expirada com Extended ativo | teste unitário com `expiresAt` vencido | Comprovado em unidade; não há TTL por design |
| 2 | Dois jobs simultâneos | 8 processos reais + testes da fila | Comprovado em laboratório |
| 3 | Job não autorizado durante a autorização | testes de fila: `enqueue`/`retry`/`resume` recusados | Comprovado em unidade |
| 4 | Job já enfileirado antes da ativação | teste da janela: job antigo não roda | Comprovado em unidade |
| 5 | Restart do Core na janela | teste: `ready` → `recovery_required` | Comprovado em unidade |
| 6 | Interrupção do operador no Build Only | `abandon` e recuperação explícita | Comprovado em unidade; não executado no Core real |
| 7 | Falha parcial na restauração do PM2 | laboratório: script recusa backup inválido antes do delete; delete/start validado | Parcial: falha injetada no script, não no Core real |
| 8 | Reutilização da autorização | `authorize` exige `reserved` e `jobId` exato; uso único | Comprovado em unidade |
| 9 | Estado persistente inconsistente | JSON inválido fail-closed; recuperação manual documentada | Comprovado em unidade |
| 10 | Restauração completa e liberação da fila | teste: release Economy + fila antiga retoma | Comprovado em unidade; não no Core real |

## 6. O que NÃO foi comprovado no ambiente real

1. Nenhuma execução na VPS, nenhum build comercial, nenhum acesso ao Mesatta.
2. O `ecosystem.config.js` real do `korrelo-api` não foi comparado ao PM2 real
   nesta rodada; o script de comparação foi validado apenas no laboratório.
3. A concorrência real do banco não foi exercitada porque a autorização não
   usa o banco. A garantia é o lock de filesystem; um FS de rede não é
   suportado.
4. O builder Extended não foi revalidado nesta rodada. Evidência anterior de
   laboratório: 1280 MB, `pids=256`, swap zero, 60% CPU e `restart=no`.
5. Nenhum reinício real do Core durante um build foi provocado. O
   comportamento é coberto por teste de serviço, não por E2E com Docker/PM2.
6. O endpoint de release valida o ambiente do processo da API, não o dump do
   PM2 nem containers órfãos. A checagem de build Docker órfão é manual.

## 7. Decisão

**NO-GO para execução comercial.**

As correções resolvem os dois riscos de código (trava sem TTL perigoso e
exclusividade por `jobId`), e o procedimento está apto a uma execução
**supervisionada** no ambiente real. Mas não há evidência suficiente para
recomendar GO comercial porque:

- a janela nunca foi exercitada no Core real;
- o `korrelo-api` real não foi reiniciado com o script;
- a restauração Economy não foi validada em `/proc/<pid>/environ` de produção;
- não houve build comercial nem verificação de build/container órfão;
- o Mesatta não foi observado durante a janela real.

**GO operacional condicionado** apenas para a primeira execução supervisionada,
com todos os gates da seção 3 do procedimento, backup `0600`, Mesatta
observado e rollback pronto. Qualquer falha de gate mantém NO-GO.
