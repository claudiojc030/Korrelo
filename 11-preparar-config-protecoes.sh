#!/usr/bin/env bash
# Valida a configuração local (fora do Git) preservando proteções Mesatta/Evolution,
# healthchecks obrigatórios e permissões 0600. Cria a config via ponte legada se ausente.
# Uso: bash 11-preparar-config-protecoes.sh
set -euo pipefail
BASE="${KORRELO_OPS_BASE:-$(ls -1dt "$HOME"/korrelo-release-ops-* 2>/dev/null | head -n1 || true)}"
[ -n "$BASE" ] && [ -f "$BASE/runtime-env.sh" ] || { echo "ABORT: execute primeiro o 01-diagnostico.sh" >&2; exit 1; }
# shellcheck source=/dev/null
source "$BASE/runtime-env.sh"
STAGING="$(cat "$BASE/staging-path" 2>/dev/null || true)"
[ -n "$STAGING" ] && [ -d "$STAGING" ] || { echo "ABORT: execute primeiro o 10-preparar-staging-core.sh" >&2; exit 1; }
LEGACY="${LEGACY_CONFIG_PATH:-$REPO/apps/api/scripts/rollout/rollout.config.json}"
[ -f "$LEGACY" ] || { echo "ABORT: config legada ausente: $LEGACY (defina LEGACY_CONFIG_PATH se necessário)" >&2; exit 1; }
test -f "$BASE/capture-containers.cjs" || { echo "ABORT: capture-containers.cjs ausente no BASE; rode o diagnóstico novamente" >&2; exit 1; }

install -d -m 700 "$BASE/config-backup"
( umask 077; cp -p "$LEGACY" "$BASE/config-backup/rollout.config.legacy.json" )
if [ -f "$CONFIG" ]; then
  ( umask 077; cp -p "$CONFIG" "$BASE/config-backup/install-config.existing.json" )
fi

if [ ! -f "$CONFIG" ]; then
  ( umask 077; node "$STAGING/scripts/ops/legacy-bridge.cjs" --repo-root "$REPO" --from "$LEGACY" --to "$CONFIG" > "$BASE/bridge-dry-run.json" )
  ( umask 077; node "$STAGING/scripts/ops/legacy-bridge.cjs" --repo-root "$REPO" --from "$LEGACY" --to "$CONFIG" --apply > "$BASE/bridge-apply.json" )
else
  echo "config local existente preservada; ponte não sobrescreve"
fi

cat > "$BASE/verify-protections.cjs" <<'NODE'
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const [staging, repo, legacyPath, configPath, outPath] = process.argv.slice(2);
const lib = require(path.join(staging, "apps/api/scripts/rollout/lib/install-config.cjs"));
const legacy = lib.loadLegacyConfigFile(legacyPath);
const loaded = lib.loadInstallConfig({ coreRoot: repo, env: process.env, home: os.homedir() });
const local = loaded.config;
const missingContainers = legacy.protectedContainers.filter((n) => !local.protectedContainers.includes(n));
const missingChecks = [];
for (const lc of legacy.healthChecks) {
  const ok = local.healthChecks.some((c) =>
    c.url === lc.url && c.required === true && lc.phases.every((p) => c.phases.includes(p)));
  if (!ok) missingChecks.push(lc.id);
}
const pm2Missing = legacy.pm2Apps.filter((a) => !local.pm2Apps.includes(a));
const urlMismatch = legacy.apiHealthUrl !== local.apiHealthUrl || legacy.webHealthUrl !== local.webHealthUrl;
if (!local.protectedContainers.some((n) => /mesatta/i.test(n))) throw new Error("proteção Mesatta ausente na config efetiva");
if (!local.protectedContainers.some((n) => /evolution/i.test(n))) throw new Error("proteção Evolution ausente na config efetiva");
if (missingContainers.length) throw new Error(`containers protegidos ausentes: ${missingContainers.join(", ")}`);
if (missingChecks.length) throw new Error(`healthchecks obrigatórios ausentes/alterados: ${missingChecks.join(", ")}`);
if (pm2Missing.length) throw new Error(`pm2Apps ausentes: ${pm2Missing.join(", ")}`);
if (urlMismatch) throw new Error("apiHealthUrl/webHealthUrl divergem da configuração legada");
const stat = fs.statSync(configPath);
if ((stat.mode & 0o077) !== 0) throw new Error("config local precisa modo 0600 (rode chmod 600 após revisar)");
const redact = (raw) => { try { const u = new URL(raw); u.username=""; u.password=""; u.search=""; u.hash=""; return u.toString(); } catch { return "url inválida"; } };
const summary = {
  ok: true,
  configPath,
  source: loaded.source,
  protectedContainers: local.protectedContainers,
  healthChecks: local.healthChecks.map((c) => ({ id: c.id, url: redact(c.url), required: c.required, phases: c.phases })),
  pm2Apps: local.pm2Apps,
  channel: local.update?.channel ?? "stable",
  trustedTagSigners: local.update?.trustedTagSigners?.length ?? 0,
};
fs.writeFileSync(outPath, JSON.stringify(summary, null, 2) + "\n", { mode: 0o600 });
fs.chmodSync(outPath, 0o600);
console.log(JSON.stringify(summary, null, 2));
NODE

node "$BASE/verify-protections.cjs" "$STAGING" "$REPO" "$LEGACY" "$CONFIG" "$BASE/protections-verified.json"
chmod 600 "$CONFIG"
sha256sum "$CONFIG" > "$BASE/local-config-before.sha256"
node "$BASE/capture-containers.cjs" "$CONFIG" "$LEGACY" "$BASE/containers-before.json" >/dev/null
chmod 600 "$BASE/containers-before.json"
echo "PROTECOES_EQUIVALENTES_OK config=$CONFIG"
