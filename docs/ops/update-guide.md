# Guia de atualização do Korrelo

## Antes de começar

1. Confirme o runtime: `bash scripts/check-runtime.sh` deve aprovar Node
   22.23.4+, 24.22.1+ ou 26.12.1+.
2. Garanta backup recente do banco do Core e espaço livre; o rollout também
   cria backup consistente antes de migration.
3. Verifique que não há deploy de projeto em andamento e que o working tree
   do checkout está limpo.
4. Configure a confiança de tags fora do Git, em
   `~/.korrelo/install-config.json` (modo 0600 no POSIX) ou no caminho de
   `KORRELO_INSTALL_CONFIG`:

```json
{
  "version": 1,
  "update": {
    "channel": "stable",
    "trustedTagSigners": ["FINGERPRINT_OPENPGP_40_OU_64_HEX"]
  }
}
```

Campos de instalação existentes (`protectedContainers`, `healthChecks`,
`pm2Apps`, `apiHealthUrl`, `webHealthUrl`, `paths`) continuam iguais. Schema é
estrito: canal inválido, fingerprint inválido, campo desconhecido, JSON
ilegível ou permissão frouxa bloqueiam a atualização. Sem fingerprint
confiável, não há oferta de atualização.

## Fluxo pelo painel (recomendado)

1. O dashboard consulta o status e mostra, quando houver release elegível:
   versão instalada, versão disponível, canal, resumo, estado de
   compatibilidade, aviso de atualização de segurança e limitações de
   rollback.
2. O botão **Atualizar agora** envia o SHA completo exibido. O servidor
   resolve novamente o candidato no momento do clique; se a tag/SHA mudou ou
   a atualização foi bloqueada, responde conflito e a UI recarrega o status.
   Não há troca silenciosa de versão/canal.
3. O update roda desacoplado da API, com progresso, falha, interrupção e
   recuperação persistidos em `~/.korrelo/self-update/`. O mesmo executor
   nativo faz lock, drain, backup, build, migration, healthcheck e rollback.

## Fluxo manual (SSH)

Use o mesmo executor seguro com o SHA completo de 40 hex autorizado; nunca
rode `git pull`, `npm install` ou migration soltos.

```bash
cd korrelo
bash scripts/rollout-korrelo.sh --plan
bash scripts/rollout-korrelo.sh
bash scripts/rollout-korrelo.sh --apply --target-sha <SHA_COMPLETO_40_HEX>
```

O `--apply` busca o objeto exato (`git fetch --no-tags origin <sha>`), exige
fast-forward e reconfere o HEAD antes do `npm ci`, antes dos builds e no fim.
Em falha após o git update, o rollback automático restaura o Core ao commit
anterior; os containers de projetos não são tocados.

## Canais

- **stable** (padrão): apenas `vX.Y.Z`, ignora RCs.
- **candidate**: `update.channel = "candidate"` explicitamente na config
  local; aceita também `vX.Y.Z-rc.N`. Não há ativação automática, tag remota
  criada pelo cliente ou deploy automático.

Detalhes em `docs/ops/release-channels.md`.

## Metadados da release

O commit da tag deve conter `release-metadata.json` válido:

```json
{
  "version": "2.5.0",
  "channel": "stable",
  "description": "Resumo curto da release",
  "changes": ["Mudança relevante"],
  "minCompatibility": "2.0.0",
  "runtime": { "node": ">=22.23.4 <23 || >=24.22.1 <25 || >=26.12.1 <27" },
  "requiresMigrations": false,
  "securityUpdate": false,
  "specialInstructions": [],
  "rollbackLimitations": null
}
```

- `version` e `channel` precisam bater com a tag.
- `description` é obrigatório; `changes`, `specialInstructions` e
  `rollbackLimitations` são opcionais.
- `requiresMigrations`, `securityUpdate` e `runtime.node` são obrigatórios.
- `minCompatibility` é opcional; instalação sem versão SemVer só é aceita se
  o mínimo for `0.0.0` ou ausente.
- O SHA nunca vem deste arquivo.

## Requisitos: medidos vs estimados

| Item | Medido / documentado | Estimado para produção |
| --- | --- | --- |
| Node.js | `22.23.4` em runtime local/homologação; política recusa linhas EOL e patch abaixo do mínimo | 22.23.4+, 24.22.1+ ou 26.12.1+ |
| RAM host | defaults do resource-guard: 1200 MB de `MemAvailable` e 512 MB de swap em uso máximo; load 1min <= 1.5 | VPS com 1 GB total é mínimo; 2 GB+ recomendado com projetos, pois cada container consome memória própria |
| Disco | default de 2 GB livres para build do Core | 3 GB+ livres antes de atualizar, para backups/artefatos |
| Build | `npm ci --include=dev`, builds sequenciais shared-types → API → web, heap de build 1024 MB | ~1 GB de RAM/disco adicionais durante a janela de build |
| PostgreSQL/Redis/etc. | não usados pelo Core local (SQLite); dependências de projetos ficam fora do rollout | dimensionar conforme projetos hospedados |
| Docker | somente leitura no rollout (`ps`/`inspect`); não é exigido para buildar o Core | necessário para hospedar projetos |

Os valores de resource-guard são medidos pelo executor antes de cada build e
revalidados durante a janela; os limites podem ser ajustados por variáveis
`KORRELO_ROLLOUT_*` documentadas no `README.md`. Os valores de produção são
estimativas conservadoras e devem ser confirmados em homologação Linux.

## Legado (`origin/main`)

Instalações antigas que acompanham `origin/main` devem passar pela ponte
descrita em `docs/ops/legacy-migration.md`. A ponte não altera banco, dados,
autenticação, projetos nem configuração local de containers protegidos; ela
cria a configuração local fora do Git a partir da configuração legada.

## Recuperação

Em falha/interrupção, consulte `docs/ops/recovery-guide.md`. Não reinicie nem
recrie containers de projetos manualmente durante a recuperação do Core.
