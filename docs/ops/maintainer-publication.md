# Publicação manual de releases (mantenedor)

Este guia descreve o procedimento manual. **Nada aqui é executado
automaticamente** pelo Korrelo, pelo agente ou por GitHub Actions. Não há
compilação externa: o repositório e as tags são a única fonte de versão. Não
publique tags sem aprovação do proprietário e sem os testes/homologação
exigidos.

## 1. Pré-requisitos

- Aprovação explícita do proprietário para a versão oficial (não atribua
  `vX.Y.Z` por conta própria).
- Branch de release revisada, testes verdes, `npm audit --omit=dev` limpo,
  auditoria de desenvolvimento inventariada.
- Chave OpenPGP do mantenedor já existente e configurada no ambiente de
  assinatura. O repositório não gera nem substitui chaves.
- Fingerprints autorizados definidos na configuração local das instalações
  que devem receber a release (`update.trustedTagSigners`).

## 2. Preparar metadados no commit da release

Crie/atualize `release-metadata.json` no commit que receberá a tag:

```json
{
  "version": "2.5.0",
  "channel": "stable",
  "description": "Resumo objetivo da release",
  "changes": ["Item principal"],
  "minCompatibility": "2.0.0",
  "runtime": { "node": ">=22.23.4 <23 || >=24.22.1 <25 || >=26.12.1 <27" },
  "requiresMigrations": false,
  "securityUpdate": false,
  "specialInstructions": [],
  "rollbackLimitations": null
}
```

Regras:

- stable: `channel: "stable"` e tag `vX.Y.Z`.
- candidate/RC: `channel: "candidate"` e tag `vX.Y.Z-rc.N`.
- `version` e `channel` precisam coincidir com a tag.
- Não inclua SHA no arquivo; o SHA é o commit da tag.
- `requiresMigrations`, `securityUpdate`, `runtime.node` e `description` são
  obrigatórios; campos desconhecidos bloqueiam a release.
- Atualize também `CHANGELOG.md` e, se aplicável, instruções de rollback.

Valide localmente antes de commitar:

```bash
node -e "
const m = require('./apps/api/scripts/rollout/lib/release-channel.cjs');
const fs = require('fs');
const meta = JSON.parse(fs.readFileSync('release-metadata.json','utf8'));
const tag = m.parseSemverTag('v2.5.0'); // ajuste para a tag real
console.log(m.validateReleaseMetadata(meta, tag));
"
```

## 3. Commit e tag assinada

Somente após os testes da versão e a aprovação:

```bash
# commit normal da release (sem force-push na branch legada)
git add release-metadata.json CHANGELOG.md
git commit -m "chore(release): preparar v2.5.0"

# tag anotada e assinada com a chave existente do mantenedor
git tag -s v2.5.0 -m "Release v2.5.0"

# confira localmente
git cat-file -t refs/tags/v2.5.0          # deve ser: tag
git verify-tag --raw refs/tags/v2.5.0     # deve mostrar VALIDSIG do fingerprint autorizado
git rev-parse refs/tags/v2.5.0^{commit}   # SHA completo derivado da tag
```

Para RC:

```bash
git tag -s v2.5.0-rc.1 -m "Release candidate v2.5.0-rc.1"
```

## 4. Publicação remota (manual, autorizada)

Somente o proprietário/pessoa autorizada deve executar push de branch/tag:

```bash
git push origin <branch-de-release>
git push origin v2.5.0
```

- Nunca mova, apague e recrie uma tag publicada: instalações que já
  registraram a tag detectam mutação/divergência e bloqueiam.
- Não use force-push na branch legada `main` enquanto houver instalações
  antigas; mantenha-a estável e em fast-forward.
- Não crie tags remotas de teste no repositório oficial; use repositórios
  Git locais descartáveis para testes.
- Não use GitHub Actions, serviços externos ou compilação remota para gerar
  artefatos de release.

## 5. Verificação pós-publicação (sem auto-deploy)

- `git ls-remote --tags origin` mostra a tag e o objeto esperados;
- o resolvedor local (canal stable/candidate conforme opt-in) verifica
  assinatura, fingerprint, metadados, ancestralidade e compatibilidade;
- a UI mostra versão instalada/disponível, canal, resumo, segurança,
  compatibilidade e limitações de rollback;
- a atualização só ocorre quando o operador clica **Atualizar agora** ou roda
  o executor seguro com o SHA completo;
- difusão para instalações antigas: publicar primeiro a ponte homologada em
  Linux e manter `main` estável; ver `docs/ops/legacy-migration.md`.

## 6. Falha ou correção

Se uma tag foi publicada com problema, não a mova. Publique uma nova versão
(corrigida) com metadados e changelog atualizados, ou oriente rollback pelo
guia de recuperação usando o SHA/backup anteriores.
