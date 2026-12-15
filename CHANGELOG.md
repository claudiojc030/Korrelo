# Changelog

Formato baseado em Keep a Changelog e SemVer. Versões oficiais só existem
quando publicadas como tags Git assinadas pelo mantenedor autorizado
(`vX.Y.Z` para stable e `vX.Y.Z-rc.N` para candidate). Este arquivo não
atribui versão oficial sem aprovação do proprietário.

## [0.1.0] — 2026-12-15

Primeira release oficial homologada. Consolida a versão em produção baseada na
baseline de segurança, no rollout nativo, no isolamento de build e no staging
isolado/Smart Deploy V3. `BuildArtifact` não faz parte desta release.

### Adicionado

- Resolução de atualizações por **tags Git assinadas + SemVer**, com canais
  `stable` (padrão; ignora RCs) e `candidate` (opt-in local explícito).
- Verificação de tags anotadas/assinadas contra fingerprints OpenPGP
  confiáveis configurados localmente (`update.trustedTagSigners`).
- Metadados de release (`release-metadata.json`): versão, canal, resumo,
  mudanças, compatibilidade mínima, requisito de Node, migrations, aviso de
  segurança, instruções especiais e limitações de rollback.
- SHA autorizado derivado exclusivamente da identidade Git da tag (nunca de
  hash auto-declarado no arquivo de metadados).
- Detecção de mutação/divergência de tag conhecida e bloqueio de downgrade,
  identidade não comprovada, versão incompatível e atualização não
  fast-forward — sempre fail-closed.
- Ponte para instalações legadas que acompanham `origin/main`
  (`scripts/ops/legacy-bridge.cjs`), com dry-run, apply idempotente e rollback
  restrito ao arquivo criado pela própria ponte.
- UI do dashboard exibe versão instalada, versão disponível, canal, resumo,
  aviso de segurança, estado de compatibilidade e limitações de rollback,
  mantendo o fluxo nativo de progresso/falha/recuperação.
- Documentação: guia de atualização, guia de recuperação, requisitos medidos
  vs estimados, política de canais/RC, guia de publicação manual do
  mantenedor, migração legada e política de segurança.
- Testes com repositórios Git locais descartáveis cobrindo tags assinadas,
  canais, downgrade, mutação, compatibilidade, metadados e ponte legada.
- Perfis de build Economy (padrão: 1024 MB / 60% CPU) e Extended
  supervisionado (1280 MB / 60% CPU), com autorização explícita e watchdog
  de memória/CPU/PSI/swap.
- Isolamento de builds com builder BuildKit dedicado, telemetria de cgroup,
  admissão bloqueável, coleta de cache e janela exclusiva de Build Only sem
  TTL, com reserva/autorização por job e release fail-closed.
- Staging isolado opcional com planejador, leases de porta, execução atômica,
  recuperação de execuções, CLI administrativa auditada e verificação de
  imagem promovida.
- Smart Deploy V3 com build separado do staging, fingerprint dos inputs de
  build, labels de identidade de imagem, reuso validado da imagem do commit e
  preview de deploy.
- Coleta de pico de memória de container via cgroup, histórico de recursos,
  perfis medidos e estimativa adaptativa simulada.
- Fila de deploy com estados visíveis e cancelamento de jobs aguardando.

### Alterado

- `GitUpdateChecker` deixou de seguir `origin/main` e passou a usar o
  resolvedor de releases por tag.
- Jobs de self-update persistem versão/tag/canal/resumo/segurança/migrations
  autorizados antes do rollout nativo.
- Documentação de Node alinhada à política do repositório: 22.23.4+,
  24.22.1+ ou 26.12.1+; referências antigas a Node 20 removidas.
- Rollout nativo por SHA exato com requisição de objeto específico,
  fast-forward obrigatório e revalidação do HEAD antes e depois das etapas
  críticas.

### Segurança

- Sessões/JWT revogáveis, rotação de refresh token com identidade estável e
  migration de sessões.
- Revalidação de sessão WebSocket/PTY e encerramento seguro de processos de
  terminal.
- Registro atomicamente exclusivo do primeiro administrador.
- `TRUST_PROXY` explícito com validação de IPs/CIDRs confiáveis.
- Contenção do editor de arquivos com `realpath`, `lstat` e abertura sem
  seguir symlink.
- Hardening/atualização de dependências de desenvolvimento e runtime,
  incluindo Next.js, Sharp, PostCSS, NestJS, Socket.IO/Engine.IO/ws,
  simple-git, Monaco Editor e DOMPurify.
- Snapshot/rollback de dependências e proteção de containers de projetos.

### Corrigido

- Rollback do Core falha fechado quando `git status` não confirma o working
  tree (sem `checkout`/`reset` às cegas).
- Rollback só confirma recuperação após validar API, web, integridade do
  SQLite do Core (`PRAGMA integrity_check = ok`), healthchecks externos
  obrigatórios da fase `after` e containers de projeto idênticos ao snapshot
  anterior; divergência ou falha mantém o drain.
- Restauração de dependências/artefatos com lockfile alterado preserva Git,
  `node_modules`, módulos nativos, Prisma Client, builds do Core e Next
  standalone sem rebuild pesado.
- Pool SQLite do Core normalizado para uma conexão por processo
  (`connection_limit=1`), eliminando o P1008 em concorrência; coberto por
  regressões Linux.
- Atualização pelo painel mantém o drain com owner `self-update` para adoção
  pelo rollout; atualização manual por SHA exato também busca as tags locais.
- Orçamento de memória trata o limite administrativo igual ao observado como
  preservação, não como redução.
- Deploy de projeto com banco gerenciado garante os containers dos bancos no
  compose (`up -d --no-build --no-deps --no-recreate` apenas dos serviços de
  banco) antes de staging/promoção, sem recriar bancos existentes nem tocar no
  container da aplicação.
- Builds do rollout/rollback limpam caches incrementais `*.tsbuildinfo` antes
  de compilar; sem isso, um cache do candidato reprovado podia fazer o build
  seguinte reutilizar `dist` antigo e pular a emissão do código novo.
- Drain mantido em `RECOVERY_REQUIRED`/`recovery_required` é marcado como
  persistente (`persistent`/`recoveryRequired`): sobrevive a PID morto, TTL e
  restart da API e só é removido por liberação explícita do operador.
- Correções de homologação do rollout: healthchecks externos no dry-run,
  amostragem real de swap/PSI, identificação de containers protegidos por
  nome exato, snapshot sem duplicatas, validações pós-rollback e restauração
  sem rebuild.
