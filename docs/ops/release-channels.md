# Canais de release: stable e candidate

## Regra de versionamento

- Versionamento é feito por **tags Git + SemVer** no repositório. GitHub é
  usado apenas como repositório/versionamento; não há GitHub Actions nem
  compilação externa.
- O código em desenvolvimento não recebe versão oficial automaticamente.
  Atribuir versão oficial exige aprovação do proprietário e publicação manual
  da tag assinada.
- O SHA de uma release é sempre o commit apontado pela tag Git. O arquivo
  `release-metadata.json` não contém SHA e não pode sobrescrever a identidade
  da tag.

## Canais

### stable (padrão)

- Aceita apenas tags `vX.Y.Z` (ex.: `v2.4.1`).
- Ignora tags `vX.Y.Z-rc.N`.
- Ordena por SemVer: maior `major`, depois `minor`, depois `patch`.
- É o canal efetivo quando a instalação não define `update.channel`.

### candidate (opt-in local explícito)

- Aceita `vX.Y.Z` e `vX.Y.Z-rc.N` (ex.: `v2.5.0-rc.1`), escolhendo a maior
  versão SemVer elegível; em mesmo `X.Y.Z`, estável é maior que RC e RC maior
  vem depois de `-rc.1`.
- Só é ativado explicitamente no arquivo local da instalação:
  `~/.korrelo/install-config.json` (ou `KORRELO_INSTALL_CONFIG`).

```json
{
  "version": 1,
  "update": {
    "channel": "candidate",
    "trustedTagSigners": ["FINGERPRINT_OPENPGP_40_OU_64_HEX"]
  }
}
```

- Não há troca automática de canal, nem fallback silencioso de candidate para
  stable (ou vice-versa). Mudar de canal é decisão do operador.
- O mesmo rollout nativo, com as mesmas travas, é usado nos dois canais. Não
  há deploy automático; a atualização só começa por ação explícita.

## Confiança em tags

- A tag candidata precisa existir no remoto, ser **anotada** e ter assinatura
  OpenPGP verificável (`git verify-tag --raw`).
- O fingerprint da assinatura (ou da chave primária) precisa estar na lista
  `update.trustedTagSigners` da configuração local, em hex completo (40 ou 64
  caracteres). UID, e-mail ou texto livre não são aceitos como identidade.
- Lista vazia = atualização bloqueada (fail-closed). O projeto não gera,
  baixa, substitui nem confia automaticamente em chaves; o proprietário
  configura e troca fingerprints explicitamente.
- Para rotação/revogação: atualizar a configuração local com os fingerprints
  autorizados antes de publicar/usar a nova tag; remover o fingerprint antigo
  quando a chave for aposentada. Nunca aceitar chave nova apenas porque veio
  do remoto.
- Tags remotas arbitrárias não são confiáveis: só a tag mais alta elegível é
  verificada, e qualquer falha de assinatura, identidade ou metadados bloqueia
  a oferta.

## Verificações antes de oferecer/iniciar

1. Tags remotas obtidas via `git ls-remote --tags origin`; tag ambígua bloqueia.
2. Tag escolhida por SemVer no canal efetivo; busca explícita da ref da tag.
3. Assinatura anotada confiável por fingerprint configurado.
4. Tag já conhecida em `~/.korrelo/update-releases.json` deve manter o mesmo
   objeto de tag e o mesmo commit; mutação/divergência bloqueia o canal.
5. `release-metadata.json` do commit da tag precisa existir, ser estrito e
   bater com versão e canal da tag.
6. Ancestralidade: o commit candidato precisa ser fast-forward do HEAD atual.
7. Compatibilidade: versão mínima instalada e requisito de Node.
8. Downgrade é bloqueado; mesma versão em commit diferente bloqueia.
9. Qualquer erro/indefinição resulta em status não verificado ou bloqueado,
   sem oferta de atualização.

## Identidade conhecida e divergência

O arquivo local `~/.korrelo/update-releases.json` registra tags já aceitas.
Se uma tag conhecida passar a apontar para outro objeto/commit, o resolvedor
bloqueia antes de oferecer atualização. Nunca mova nem reaproveite uma tag
publicada; para corrigir uma release, publique uma nova versão.

## Ramificação legada (`main`)

Enquanto existirem instalações antigas acompanhando `origin/main`, a
ramificação legada deve permanecer estável: apenas fast-forward, sem
force-push, sem reescrita de histórico e com a ponte compatível. A política e
o procedimento estão em `docs/ops/legacy-migration.md` e
`docs/ops/maintainer-publication.md`.
