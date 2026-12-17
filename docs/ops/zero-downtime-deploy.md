# Promoção sem downtime (blue-green) e rollback de tráfego

Este documento descreve o caminho opcional de promoção com o container atual
continua servindo enquanto o slot candidato sobe, é validado e só então recebe
tráfego pelo nginx. O fluxo antigo (recriação única do container) permanece o
padrão para qualquer projeto que não atenda a todos os pré-requisitos.

## Pré-requisitos (sem opt-in novo)

O caminho blue-green só é ativado quando **todos** os itens abaixo são
verdadeiros; caso contrário o deploy segue exatamente o fluxo anterior:

- o job é de promoção (não `staging`/`build`);
- o projeto não tem `skipStagingTest`;
- o isolamento do staging permite o pipeline sequencial
  (`stagingIsolation.sequentialAllowed` — banco/rede/env compartilhados no
  staging sequencial existente; uploads usam volume próprio de staging);
- o projeto tem `customDomain` e o `DomainProvisioner` implementa `switchPort`;
- o orquestrador implementa `startCandidate`, `removeCandidate`,
  `stopContainer`, `startContainer` e `removeContainer`;
- o pipeline sequencial está habilitado para o projeto (`KORRELO_SEQUENTIAL_BUILD=1`
  ou projeto em `KORRELO_SEQUENTIAL_PROJECTS`) e o `SequentialDeployRunner`
  está disponível.

Além disso, imediatamente antes da promoção o Korrelo exige imagem anterior
registrada e container de produção conhecido e em execução
(`inspectProductionContainer` com `kind=known` e `running=true`). Sem isso, o
blue-green é desligado **antes** de qualquer troca de tráfego e o deploy usa o
caminho legado.

## Slot candidato

O compose do job ganha o serviço `app_candidate` somente quando o blue-green
está habilitado:

- mesmo `image` (tag validada no staging), `env_file` de produção, volumes
  (inclusive `uploads-data`), redes, labels e limites de memória/CPU do `app`;
- porta local alternativa (`candidateHostPort`, alocada fora de `hostPort` e
  da porta de staging), publicada só em `127.0.0.1`;
- sem `KORRELO_DEPLOY_ENV` (não é staging), com label de container efêmero,
  `restart: "no"` e o mesmo healthcheck de produção;
- o container candidato é nomeado `<containerName>-candidate`; a limpeza de
  órfãos (`StagingCleanupService`) reconhece o sufixo `-candidate`.

## Préflight de coexistência

Depois de remover o staging e antes de subir o candidato, o Korrelo reserva a
memória da **coexistência** (container atual + candidato) com
`waitForSafeHost({ phase: "staging", stagingReservationMb: plan.productionLimitMb })`.
Se o host não tiver folga segura (`safe=false`), o deploy falha antes de criar
o candidato: produção intocada, sem troca de tráfego e sem rollback. O mesmo
preflight continua valendo para carga/swap/PSI; limites, margens e watchdog não
foram alterados.

## Sequência de promoção

1. `startCandidate` sobe `app_candidate` na porta alternativa.
2. O Korrelo confere que o **image ID** do container candidato é exatamente o
   aprovado no staging.
3. Healthcheck completo do candidato na porta alternativa (path/contrato de
   produção). O container anterior continua atendendo o domínio em `hostPort`.
4. `DomainProvisioner.switchPort(domains, hostPort, candidateHostPort)` troca,
   de forma atômica, todas as linhas
   `proxy_pass http://127.0.0.1:<hostPort>;` do arquivo do site (blocos 80 e
   443) pela porta do candidato, recarrega o nginx e restaura o arquivo + reload
   anterior se o reload falhar.
5. Só com o tráfego já no candidato saudável, o container anterior é parado e
   removido, liberando `hostPort`; o `promote` do compose sobe o **container
   canônico novo** na porta original, com a mesma imagem validada.
6. O Korrelo confere imagem (ID) e healthcheck do container canônico.
7. `switchPort(domains, candidateHostPort, hostPort)` devolve o nginx para a
   porta de produção.
8. `removeCandidate` remove o candidato (best-effort).

O compose estável/rollback continua sendo publicado como antes (compose do
job), preservando a imagem anterior para recuperação.

## Falhas e rollback

- **Antes da troca de tráfego** (candidato falhou ao subir, imagem divergente,
  healthcheck do candidato reprovado ou `switchPort` falhou sem trocar):
  o candidato é removido; a produção não é tocada; job falha sem rollback de
  imagem. O nginx permanece/é restaurado apontando para o container atual.
- **Depois da troca de tráfego** (falha ao liberar/subir o canônico, imagem
  errada, healthcheck do canônico reprovado, reload de volta falhou):
  - se o container anterior ainda existe (parado ou não), ele é mantido/reiniciado
    em `hostPort` e precisa passar no healthcheck antes de o nginx voltar para
    `hostPort`;
  - se o container anterior já foi removido, o container canônico parcial é
    removido e a imagem anterior é restaurada pelo compose estável
    (`rollbackConfig` + `previousImage`), com healthcheck antes do switch de
    volta;
  - o candidato saudável continua atendendo o domínio durante a restauração;
    ao final o tráfego volta para `hostPort` e o candidato é removido;
  - se a restauração/healthcheck/switch falhar, o projeto fica
    `lastDeployStatus="indeterminate"` e o candidato permanece atendendo (o
    tráfego não é devolvido para uma porta sem serviço confirmado); é exigida
    intervenção e reconciliação antes de novo deploy.

## Banco, volumes, migrações e serviços de instância única

O candidato é um segundo processo da mesma aplicação contra o mesmo banco e
volume de produção (`uploads-data`) do projeto. O staging sequencial usa um
volume de uploads próprio (`uploads-staging-data`) e não acessa os uploads
comerciais da produção. O Korrelo não executa migrações por conta própria;
portanto:

- migrações de banco aplicadas no startup da aplicação precisam ser
  compatíveis com a versão anterior ainda servindo tráfego durante a
  coexistência (ou a aplicação não deve migrar no startup);
- estado de instância única (sessões em memória, sockets presos ao processo,
  jobs internos) pode ser interrompido durante a troca de tráfego; conexões
  websocket precisam reconectar;
- rollback de tráfego restaura a **aplicação** anterior; ele não desfaz
  migrações de banco já aplicadas (mesma premissa do rollback legado);
- para aplicações incompatíveis com duas instâncias sobre o mesmo banco/volume,
  basta não habilitar o pipeline sequencial para o projeto (o blue-green fica
  desligado e o fluxo legado é usado).

## Testes automatizados

- `deploy-project.use-case.spec.ts`: 6 casos novos cobrindo promoção
  blue-green completa (ordem health→switch→canônico→volta), candidato
  reprovado antes do switch, falha pós-switch com rollback de tráfego,
  falha pós-switch + rollback falhando (indeterminado), falha ao liberar o
  container antigo e bloqueio pelo preflight de coexistência; também valida a
  reserva `stagingReservationMb=productionLimitMb` no preflight de promoção.
- `nginx-certbot-domain-provisioner.spec.ts`: `switchPort` atômico (atualiza
  blocos 80/443, recusa porta divergente, restaura arquivo + reload em falha).
- `docker-compose-file-builder.spec.ts`: serviço `app_candidate` com imagem,
  env de produção (sem `KORRELO_DEPLOY_ENV`), volumes/limites/porta alternativa.
- Regressão completa no host de desenvolvimento: Web `16/16` suítes
  (`134` testes) passou; API `159/160` suítes (`1647` testes passaram,
  1 skipped). A única falha foi `rollout-bootstrap.spec.ts` (teste pré-existente
  de wrapper bash no Windows: Git Bash recebe `C:\...` sem barras; reproduzido
  igualmente no worktree base `ForgeDesk-auto-build` em `486be34`, sem relação
  com estas mudanças).

## Validação no laboratório

Ver `docs/ops/build-low-memory.md` (seção de promoção/rollback) e os logs em
`C:\Users\Trabalho\korrelo-preservation\mesatta-low-memory-proposal-20261216`
e `/home/korrelo_homolog/korrelo-lowmem-validation/logs`.
