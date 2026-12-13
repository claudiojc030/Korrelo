# Release do Core por artefato Linux

Objetivo: compilar o Core no GitHub Actions (Linux), instalar o artefato na VPS
sem `npm ci`, build ou migration, mantendo código-fonte e artefatos no mesmo
commit.

> A atualização comercial continua NO-GO até a release ser gerada, validada e
> autorizada explicitamente. Nada aqui executa deploy automático.

## 1. Gerar a release

Workflow: `.github/workflows/release-core.yml`
Gatilho: exclusivamente `workflow_dispatch`.

Entradas:

- `commit`: SHA completo autorizado;
- `base_commit`: base esperada (padrão `b2ba0ed...`).

O workflow:

1. confere o SHA e se ele é descendente da base;
2. usa Node `22.23.4`;
3. executa `npm ci`, TypeScript, ESLint, builds e suíte completa;
4. empacota `apps/api/dist`, `packages/shared-types/dist`, o script operacional,
   `RELEASE.json` e `SHA256SUMS`;
5. publica o artefato no próprio workflow.

Não há SSH, segredo de produção, deploy ou `pm2 save`.

## 2. Validar o artefato antes de instalar

```bash
cd <diretório-do-artefato>
sha256sum -c SHA256SUMS
node -e "const m=require('./RELEASE.json'); console.log(m.commit,m.node,m.arch,m.validations)"
```

O manifesto precisa bater com:

- commit autorizado;
- `package-lock.json` do alvo;
- versão exata do Node em produção;
- arquitetura (`x64`/`arm64`);
- validações obrigatórias todas `true`.

O instalador recusa symlinks, caminhos com `..`, arquivos fora do escopo,
hashes divergentes, commit divergente, lockfile divergente, alteração de
dependências/Prisma/migrations e `shared-types/dist` incompatível.

`packages/shared-types/dist` é validado por hash no artefato, mas **não é
substituído** nesta atualização. O instalador compara byte a byte o dist do
artefato com o dist instalado; se forem idênticos, nada é copiado e o rollback
não precisa restaurá-lo. Se divergirem, a atualização é recusada antes de
parar o Core. Isso evita misturar biblioteca compartilhada nova com `dist` da
API antigo.

## 2.1 Bootstrap da primeira instalação (VPS em b2ba0ed)

A VPS antiga não possui o modo `--artifact`. O executor novo deve rodar de um
checkout **fora** da instalação ativa.

1. Gerar um bundle Git do commit final e o artefato Linux.
2. Transferir ambos para `/home/korrelo/releases/<sha>/`.
3. Verificar `sha256sum` e `git bundle verify`.
4. Criar o executor em staging:
   ```bash
   mkdir -p /home/korrelo/releases/<sha>
   git clone /home/korrelo/releases/<sha>/korrelo.bundle \
     /home/korrelo/releases/<sha>/executor
   git -C /home/korrelo/releases/<sha>/executor checkout --detach <sha>
   ```
5. Disponibilizar o commit no checkout ativo **sem checkout/pull**:
   ```bash
   git -C /home/korrelo/korrelo fetch \
     /home/korrelo/releases/<sha>/korrelo.bundle \
     <ref>:refs/releases/<sha>
   ```
   Esse fetch grava apenas objetos/refs do Git; não altera working tree, PM2 ou
   o Core em execução.
6. Rodar o instalador a partir do staging:
   ```bash
   node /home/korrelo/releases/<sha>/executor/apps/api/scripts/rollout/rollout.cjs \
     --repo-root /home/korrelo/korrelo \
     --artifact /home/korrelo/releases/<sha>/korrelo-core-<sha> \
     --commit <sha> \
     --apply
   ```
7. O instalador adquire o WorkerLock, cria o drain atômico, para a API, faz o
   checkout do commit e troca o `dist`.

Se o fetch ou o instalador falhar antes da parada do Core, o Core antigo
continua intacto. Se falhar depois, o rollback restaura o `dist` e o commit
anterior; se o rollback falhar, o drain permanece.

## 3. Instalar (somente após autorização)

O modo artefato é explícito:

```bash
cd /home/korrelo/korrelo
node apps/api/scripts/rollout/rollout.cjs \
  --repo-root /home/korrelo/korrelo \
  --artifact /caminho/korrelo-core-<sha> \
  --commit <sha40> \
  --apply
```

Antes do `--apply`, rode o mesmo comando sem `--apply` (dry-run). O dry-run
valida manifesto, hashes, commit, lockfile, dependências e artefatos sem
escrever nada.

O modo de instalação:

1. adquire o `self-update.lock`;
2. lê `KORRELO_LOCK_DIR`, `KORRELO_DRAIN_FILE` e `DATABASE_URL` do
   `/proc/<pid>/environ` real do Core;
3. adquire o **mesmo** `deploy-worker.lock` do Core e espera o job atual;
4. escreve o drain de forma atômica (`tmp` + `rename`);
5. recusa se ainda houver `DeployJob` com status `running`;
6. faz backup SQLite e snapshot de `apps/api/dist`;
7. para somente `korrelo-api`;
8. faz checkout do commit exato;
9. troca `apps/api/dist` completo por staging + rename;
10. inicia somente `korrelo-api`;
11. valida health, Mesatta público e snapshot dos containers comerciais;
12. só então remove o drain.

Não executa `npm ci`, build, migration, `docker stop/start/restart` de
containers de projeto ou `pm2 save`.

## 4. Rollback

Em falha após a parada do Core, o instalador:

1. para `korrelo-api`;
2. restaura `apps/api/dist` do snapshot;
3. faz checkout forçado do commit anterior;
4. inicia `korrelo-api`;
5. valida health.

Se o rollback falhar, o drain permanece e a fila fica bloqueada. O SQLite
**não** é restaurado automaticamente; restauração de banco exige diagnóstico
específico.

## 5. Limitações

- O artefato prova o build pelo manifesto/CI; não é uma assinatura
  criptográfica independente.
- O modo artefato é um caminho adicional no CLI do rollout e compartilha as
  bibliotecas de lock, backup, snapshot, health e restauração, mas não substitui
  o rollout completo por Git/build.
- O `deploy-worker.lock` do Core antigo é usado como barreira; se o updater
  morrer, o Core pode limpar o lock órfão, mas o drain atômico permanece.
- A atualização por artefato só é válida quando não há mudança de dependências,
  Prisma ou migrations. Qualquer diff nessas áreas é recusado.
- A contagem usa `sqlite3 -readonly` no banco resolvido por
  `DATABASE_URL`/`KORRELO_DB_PATH` do `/proc`; em WAL, o SQLite pode precisar
  do `-shm` existente, mas o journal mode não é alterado. O backup usa
  `.backup` e é validado por `PRAGMA integrity_check`; ele não é restaurado
  automaticamente.
- `packages/shared-types/dist` não é substituído: é comparado byte a byte e,
  se divergir, a atualização aborta antes de parar o Core.
