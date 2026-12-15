# Changelog

Formato baseado em Keep a Changelog e SemVer. Versões oficiais só existem
quando publicadas como tags Git assinadas pelo mantenedor autorizado
(`vX.Y.Z` para stable e `vX.Y.Z-rc.N` para candidate). Este arquivo não
atribui versão oficial sem aprovação do proprietário.

## [Não lançado] — Fase 5: distribuição e versionamento seguro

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

### Alterado

- `GitUpdateChecker` deixou de seguir `origin/main` e passou a usar o
  resolvedor de releases por tag.
- Jobs de self-update persistem versão/tag/canal/resumo/segurança/migrations
  autorizados antes do rollout nativo.
- Documentação de Node alinhada à política do repositório: 22.23.4+,
  24.22.1+ ou 26.12.1+; referências antigas a Node 20 removidas.

### Segurança das fases anteriores (1–4)

- Sessões/JWT revogáveis, revalidação de WebSocket/PTY, registro atômico do
  primeiro admin, `TRUST_PROXY` explícito, contenção do editor de arquivos,
  hardening de dependências de desenvolvimento, snapshot/rollback de
  dependências e proteção de containers de projetos.
