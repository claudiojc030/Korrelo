# Migração de instalações legadas (ponte `origin/main`)

## Contexto e política

Instalações antigas acompanham `origin/main` diretamente. A ponte obrigatória
faz a transição para o modelo de configuração local + tags assinadas sem
perder dados, projetos, configuração, banco, autenticação ou configuração
local de containers protegidos.

Enquanto existirem instalações antigas:

- a ramificação legada `main` deve permanecer estável (apenas fast-forward,
  sem force-push/reescrita, mantendo o layout/compatibilidade que o
  atualizador antigo espera);
- a ponte só deve ser publicada após **homologação em Linux**;
- nenhuma tag remota é criada automaticamente pela ponte ou pelo cliente.

## O que a ponte altera (e o que não altera)

`scripts/ops/legacy-bridge.cjs`:

- **Altera apenas** o arquivo local de configuração da instalação
  (`~/.korrelo/install-config.json` por padrão, ou `--to`/`KORRELO_INSTALL_CONFIG`)
  e um registro de estado em `~/.korrelo/legacy-bridge.json`.
- **Não altera** repositório Git, branch, banco SQLite, arquivos de dados,
  autenticação/sessões, `.env`, containers, volumes, redes ou a configuração
  legada de origem.
- Converte o formato legado (`projects`, `*HealthUrl`, etc.) para o schema
  estrito v1, preservando `protectedContainers`, `healthChecks`, `pm2Apps`,
  URLs e `paths`.
- Nunca sobrescreve configuração local existente com conteúdo diferente.
- Escreve com permissão restrita (0600 no POSIX) e rename atômico.
- Dry-run é o padrão.

## Procedimento recomendado (operador, com backup prévio)

```bash
cd korrelo

# 1. Backup do banco e do arquivo legado (não é feito pela ponte)
bash scripts/backup.sh
cp apps/api/scripts/rollout/rollout.config.json /caminho/seguro/rollout.config.json.bak

# 2. Conferir o plano (não escreve nada)
node scripts/ops/legacy-bridge.cjs \
  --repo-root "$PWD" \
  --from apps/api/scripts/rollout/rollout.config.json

# 3. Aplicar a ponte (idempotente)
node scripts/ops/legacy-bridge.cjs \
  --repo-root "$PWD" \
  --from apps/api/scripts/rollout/rollout.config.json \
  --apply

# 4. Conferir a configuração local criada e adicionar canal/fingerprints
#    confiáveis em ~/.korrelo/install-config.json (update.channel/trustedTagSigners)
```

Depois da ponte, o atualizador novo usa tags assinadas + SemVer. O primeiro
update de uma instalação antiga pode ter sido feito pelo fluxo antigo até
chegar ao commit que contém a ponte; a partir dele, vale o fluxo novo com
fail-closed.

## Rollback controlado

```bash
node scripts/ops/legacy-bridge.cjs --rollback
```

- Se a config local já existia antes da ponte, nada é removido.
- Se a ponte criou o arquivo e ele não foi alterado, o rollback remove apenas
  esse arquivo e o estado da ponte.
- Se o arquivo foi alterado depois (hash diferente), o rollback é recusado
  para não perder alterações do operador.
- O rollback nunca toca em banco, dados, autenticação, git ou containers.

## Homologação Linux obrigatória antes de publicar

Em ambiente Linux descartável/homologação, validar:

1. dry-run sem efeitos colaterais;
2. apply cria config 0600 equivalente e preserva containers/healthchecks;
3. segunda execução é `unchanged` (idempotente);
4. config local diferente bloqueia sem sobrescrever;
5. rollback remove somente o arquivo criado e é recusado após edição;
6. banco, `.env`, dados, autenticação, containers e repositório permanecem
   com os mesmos hashes/IDs antes e depois;
7. atualizador antigo (fluxo `origin/main`) continua funcionando no commit da
   ponte;
8. atualizador novo só oferece release após tag assinada confiável.

Até essa homologação e a aprovação do proprietário, não publique a ponte nem
crie tags remotas.
