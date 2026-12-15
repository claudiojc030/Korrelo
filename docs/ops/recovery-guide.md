# Guia de recuperação do Core

## Princípios

- O rollout do Korrelo altera somente o Core (código, banco SQLite do Core,
  artefatos, PM2 do Core). Containers, volumes, redes, portas e bancos de
  projetos nunca são tocados.
- O backup do banco do Core é consistente e validado antes de qualquer
  migration. Restauração automática de SQLite não é feita; restauração manual
  exige validação do backup.
- `recovery_deferred` / `recovery_required` mantêm o drain/lock quando o
  rollback não pôde ser confirmado com segurança. Não force remoção manual de
  lock/drain com processo vivo.
- Um rollback só é confirmado depois de: Git/branch/commit anteriores,
  dependências/artefatos restaurados, PM2 reiniciado, API e web saudáveis,
  `PRAGMA integrity_check` do SQLite do Core igual a `ok`, healthchecks
  externos obrigatórios da fase `after` respondendo e containers dos projetos
  idênticos ao snapshot anterior. Qualquer falha mantém o drain.

## Onde ver o estado

- Job atual: `~/.korrelo/self-update/current.json`, jobs em
  `~/.korrelo/self-update/<id>.json` e log `<id>.log` (sanitizado na API).
- Status do último rollout: `~/.korrelo/rollouts/last.json` e
  `GET /api/rollout/status` (quando exposto pela instalação).
- API: `GET /monitoring/self-update/current` e
  `GET /monitoring/self-update/<id>/log`.
- Backups do Core: diretório `paths.coreBackupDir` (default
  `~/korrelo-backups`), arquivo `core-pre-update-YYYYMMDD-HHMMSS.db`.
- Artefatos/dependências: `paths.artifactBackupDir` (default
  `~/korrelo-artifact-backups`).

## Falha comum (rollback concluído)

Se o job termina `failed` e o estado de rollback indica Core restaurado ao
commit anterior:

1. Leia o motivo no job/log e o estágio que falhou.
2. Confirme `/health`, login do admin e listagem de projetos.
3. Confirme que os containers de projetos têm os mesmos IDs/imagens/estado
   (o rollout compara snapshots antes do update e depois do rollback; divergência
   ou leitura impossível vira `RECOVERY_REQUIRED` e mantém o drain).
4. Confirme o backup consistente do Core e a integridade do SQLite
   (`PRAGMA integrity_check = ok`); a restauração do banco continua manual.
5. Corrija a causa antes de tentar de novo; não descarte alterações locais do
   working tree.

## Atualização interrompida (`interrupted`)

O runner morreu sem marcador final. No próximo startup da API a recuperação:

- classifica o job como interrompido se o PID não existe;
- remove lock/drain apenas se comprovadamente órfãos (PID morto ou TTL
  vencido);
- nunca toca em containers de projetos.

Verifique o HEAD/commit e os backups; se o Core ficou em estado intermediário,
use o procedimento controlado abaixo.

## Recuperação adiada/requerida (`recovery_deferred` / `recovery_required`)

Quando o rollback rápido de artefatos/dependências não é seguro (por exemplo,
lockfile, Prisma ou web mudaram, ou recursos insuficientes), o executor evita
um rebuild pesado e mantém drain/backups. Procedimento controlado:

1. Não libere o worker nem remova lock/drain manualmente enquanto o job ativo
   ou o PID dono existir.
2. Verifique o backup do Core e o backup de artefatos/dependências indicados
   no estado do rollout.
3. Se for necessário voltar o Core, execute apenas o procedimento de rollback
   do executor/rollout para o commit anterior (`previousCommit`), com o mesmo
   resource-guard e healthcheck; o rollback restaura somente o Core.
4. Se houver divergência de schema, valide o backup SQLite antes de restaurar
   (ver `docs/ops/sqlite-backup-restore.md`). Não restaure automaticamente.
5. Após health OK, branch/commit esperados e projetos intactos, libere o
   worker pelo próprio executor/rollout e registre a evidência.

## Reset de lock/drain órfão

A recuperação automática de startup só remove `self-update.lock` quando o PID
registrado não existe (ou arquivo corrompido) e `worker-drain` quando expirado
ou com PID morto. Se precisar intervir manualmente, confirme primeiro que não
há processo de rollout/deploy vivo; nunca edite o banco do Core para isso.

## Rollback da ponte legada

A ponte legada só cria/registra a configuração local fora do Git. Para
desfazer, rode `node scripts/ops/legacy-bridge.cjs --rollback`. Ela só remove
o arquivo local que ela própria criou e somente se o hash ainda for o gravado;
se o operador alterou a configuração depois, o rollback é recusado para não
perder alterações. Configuração pré-existente nunca é removida ou
sobrescrita. A ponte não altera banco, projetos, autenticação, dados ou
containers.

## Publicação

Qualquer correção de distribuição/ponte deve ser homologada em Linux antes de
publicar. Não crie tag remota, não faça push/merge/deploy e não use GitHub
Actions ou compilação externa sem autorização explícita do proprietário.
