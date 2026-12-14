#!/usr/bin/env node
"use strict";

/**
 * Migra a configuração legada do rollout (dentro do repositório) para a
 * configuração local da instalação (fora do Git).
 *
 * Uso:
 *   node scripts/ops/migrate-install-config.cjs --from <repo>/apps/api/scripts/rollout/rollout.config.json --dry-run
 *   node scripts/ops/migrate-install-config.cjs --from <...> --to <caminho> --apply
 *
 * Sem --apply, apenas valida e demonstra a equivalência (dry-run). Nunca
 * sobrescreve uma configuração local existente com conteúdo diferente.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  loadLegacyConfigFile,
  validateConfig,
  resolveConfigPath,
} = require("../../apps/api/scripts/rollout/lib/install-config.cjs");

function parse(argv) {
  const out = { from: null, to: null, apply: false, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") out.apply = true;
    else if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--from") out.from = argv[++i] ?? null;
    else if (arg === "--to") out.to = argv[++i] ?? null;
    else throw new Error(`argumento desconhecido: ${arg}`);
  }
  if (out.apply && out.dryRun) throw new Error("--apply e --dry-run não podem ser usados juntos");
  if (!out.from) throw new Error("--from <rollout.config.json> é obrigatório");
  return out;
}

function main() {
  const args = parse(process.argv.slice(2));
  const sourcePath = path.resolve(args.from);
  const config = loadLegacyConfigFile(sourcePath);
  const normalized = validateConfig(config);
  const targetPath = args.to
    ? path.resolve(args.to)
    : resolveConfigPath({
        coreRoot: path.resolve(process.cwd()),
        env: process.env,
        home: os.homedir(),
      }).configPath;

  const result = {
    mode: args.apply ? "apply" : "dry-run",
    source: sourcePath,
    target: targetPath,
    equivalent: true,
    config: normalized,
  };

  if (!args.apply) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  if (fs.existsSync(targetPath)) {
    const existing = JSON.parse(fs.readFileSync(targetPath, "utf-8").replace(/^\uFEFF/, ""));
    if (JSON.stringify(validateConfig(existing)) !== JSON.stringify(normalized)) {
      throw new Error("já existe configuração local diferente; não será sobrescrita");
    }
    try {
      fs.chmodSync(targetPath, 0o600);
    } catch {
      /* Windows */
    }
    process.stdout.write(`${JSON.stringify({ ...result, action: "unchanged" }, null, 2)}\n`);
    return;
  }

  fs.writeFileSync(targetPath, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
  try {
    fs.chmodSync(targetPath, 0o600);
  } catch {
    /* Windows */
  }
  process.stdout.write(`${JSON.stringify({ ...result, action: "created" }, null, 2)}\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`[migrate-install-config] ERRO: ${error.message}\n`);
  process.exit(1);
}
