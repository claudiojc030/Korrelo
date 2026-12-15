# Política de Segurança — Korrelo

## Reporte responsável

Não abra issue pública com detalhes exploráveis de vulnerabilidades. Use o
canal privado do proprietário do repositório (GitHub Security Advisory ou
contato privado definido pelo proprietário) e envie:

- versão/tag ou commit afetado;
- impacto observado;
- passos mínimos de reprodução, sem dados reais de produção;
- mitigação sugerida, se houver.

O proprietário confirma o recebimento, avalia o impacto e coordena prazo de
correção/publicação. Este documento não promete SLA externo.

## Versões suportadas e canais

- **stable** (`vX.Y.Z`): canal padrão recomendado para produção. Ignora tags
  de pré-lançamento (`-rc.N`).
- **candidate** (`vX.Y.Z-rc.N`): opt-in local explícito (`update.channel` em
  `~/.korrelo/install-config.json`). Não há troca silenciosa de canal.
- Somente tags Git anotadas e assinadas por fingerprint previamente confiável
  (`update.trustedTagSigners`) são consideradas. Chave não é gerada nem
  substituída automaticamente; rotação/revogação exige decisão e configuração
  explícitas do operador.
- O SHA autorizado vem da identidade Git da tag/commit. `release-metadata.json`
  não contém nem define SHA.
- Falha de rede, assinatura inválida/não confiável, tag leve, metadados
  inválidos, tag já conhecida que mudou, downgrade, versão incompatível ou
  histórico não fast-forward bloqueiam a oferta e o início da atualização.

## Garantias de atualização preservadas

O atualizador nativo mantém lock exclusivo, `WorkerLock`, drain persistente,
janela exclusiva de Build Only, watchdog, resource-guard, configuração local
genérica por instalação, backup antes de migration, snapshot/rollback seguro
e proteção dos containers de projetos. Projetos hospedados e seu banco,
volumes, rede e credenciais não são alterados pelo rollout do Core.

## Segredos e dados

- Segredos de `.env`, tokens de sessão e credenciais não devem aparecer em
  issues, logs ou capturas. Logs do self-update são sanitizados antes de sair
  da API.
- Sessões são revogáveis e revalidadas; WebSocket/PTY encerram quando a sessão
  deixa de ser válida.
- Proxy reverso só confia em origens configuradas explicitamente
  (`TRUST_PROXY`).

## Dependências

- `npm audit --omit=dev` deve permanecer sem vulnerabilidades conhecidas.
- Achados de dependências de desenvolvimento são inventariados e corrigidos
  com atualizações compatíveis e testadas, sem upgrades indiscriminados.
- O runtime suportado é Node 22.23.4+, 24.22.1+ ou 26.12.1+ (linhas abaixo do
  patch mínimo são recusadas por `scripts/check-runtime.sh`).

## Licenciamento e distribuição

O arquivo `LICENSE` (PolyForm Internal Use License 1.0.0) não é alterado por
esta política. Distribuição externa, comercialização ou adoção de outra
licença (MIT/Apache/GPL/AGPL ou qualquer outra) exige decisão explícita do
proprietário. Nada neste repositório deve ser interpretado como autorização
para distribuir o software ou como troca de licença.

## Homologação

Mudanças de distribuição, incluindo a ponte para instalações legadas, exigem
homologação em ambiente Linux antes de publicação. O fluxo de tags não usa
GitHub Actions nem serviços externos de compilação.
