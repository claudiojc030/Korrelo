#!/usr/bin/env node
"use strict";

/**
 * Ponte para instalações antigas que acompanham `origin/main` diretamente.
 *
 * A ponte NÃO altera o repositório Git, banco, dados, autenticação, projetos
 * nem containers protegidos. Ela apenas cria a configuração local da
 * instalação (~/.korrelo/install-config.json, modo 0600) a partir do antigo
 * `apps/api/scripts/rollout/rollout.config.json`, preservando containers
 * protegidos, healthchecks, apps PM2 e URLs.
 *
 * Regras:
 * - dry-run é o padrão; nada é escrito sem `--apply`;
 * - nunca sobrescreve configuração local existente com conteúdo diferente;
 * - `--rollback` só remove o arquivo CRIADO pela ponte e somente se o hash
 *   ainda for o gravado (alteração posterior do operador bloqueia o rollback);
 * - a ramificação legada (`main`) deve permanecer estável enquanto houver
 *   instalações antigas; a publicação da ponte exige homologação Linux.
 *
 * Uso:
 *   node scripts/ops/legacy-bridge.cjs --repo-root /home/korrelo/korrelo
 *   node scripts/ops/legacy-bridge.cjs --repo-root /home/korrelo/korrelo --apply
 *   node scripts/ops/legacy-bridge.cjs --rollback
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const {
  loadLegacyConfigFile,
  validateConfig,
  resolveConfigPath,
} = require("../../apps/api/scripts/rollout/lib/install-config.cjs");

function sha256Buffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

function defaultHome(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

function resolveStateDir({ env = process.env, home = defaultHome(env) } = {}) {
  const raw = typeof env.KORRELO_STATE_DIR === "string" && env.KORRELO_STATE_DIR.trim()
    ? env.KORRELO_STATE_DIR.trim()
    : path.join(home, ".korrelo");
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(raw);
}

function stateFilePath(options = {}) {
  return path.join(resolveStateDir(options), "legacy-bridge.json");
}

function readGitContext(repoRoot) {
  const runGit = (args) => {
    const result = spawnSync("git", ["-C", repoRoot, ...args], { encoding: "utf-8" });
    if (result.status !== 0) return null;
    return String(result.stdout ?? "").trim() || null;
  };
  return {
    branch: runGit(["rev-parse", "--abbrev-ref", "HEAD"]),
    head: runGit(["rev-parse", "HEAD"]),
  };
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, ""));
}

function buildBridgePlan({
  repoRoot,
  from = null,
  to = null,
  env = process.env,
  home = defaultHome(env),
} = {}) {
  const root = path.resolve(repoRoot || process.cwd());
  const sourcePath = path.resolve(
    from || path.join(root, "apps", "api", "scripts", "rollout", "rollout.config.json"),
  );
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`configuração legada não encontrada: ${sourcePath}`);
  }
  const normalized = validateConfig(loadLegacyConfigFile(sourcePath));
  const targetPath = to
    ? path.resolve(to)
    : resolveConfigPath({ coreRoot: root, env, home }).configPath;

  let action = "create";
  let existingConfigSha = null;
  if (fs.existsSync(targetPath)) {
    const existing = validateConfig(readJsonFile(targetPath));
    if (JSON.stringify(existing) !== JSON.stringify(normalized)) {
      throw new Error(
        `já existe configuração local diferente em ${targetPath}; a ponte não sobrescreve configuração do operador`,
      );
    }
    action = "unchanged";
    existingConfigSha = sha256File(targetPath);
  }

  return {
    repoRoot: root,
    sourcePath,
    targetPath,
    action,
    existingConfigSha,
    config: normalized,
    stateFile: stateFilePath({ env, home }),
    git: readGitContext(root),
  };
}

function writeRestrictedJson(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`,
  );
  const fd = fs.openSync(tempPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, payload, "utf-8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tempPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    /* Windows */
  }
}

function applyBridge(options = {}) {
  const plan = buildBridgePlan(options);
  const result = {
    mode: "apply",
    source: plan.sourcePath,
    target: plan.targetPath,
    action: plan.action,
    config: plan.config,
    git: plan.git,
    stateFile: plan.stateFile,
    changed: plan.action === "create",
    preserved: {
      repository: true,
      database: true,
      data: true,
      auth: true,
      containers: true,
      localConfig: true,
    },
  };

  if (plan.action === "unchanged") {
    if (!fs.existsSync(plan.stateFile)) {
      writeRestrictedJson(plan.stateFile, {
        version: 1,
        status: "recorded",
        created: false,
        target: plan.targetPath,
        source: plan.sourcePath,
        configSha: plan.existingConfigSha,
        git: plan.git,
        recordedAt: new Date().toISOString(),
      });
    }
    return result;
  }

  writeRestrictedJson(plan.targetPath, plan.config);
  const configSha = sha256File(plan.targetPath);
  writeRestrictedJson(plan.stateFile, {
    version: 1,
    status: "applied",
    created: true,
    target: plan.targetPath,
    source: plan.sourcePath,
    sourceSha: sha256File(plan.sourcePath),
    configSha,
    git: plan.git,
    appliedAt: new Date().toISOString(),
  });
  return { ...result, configSha };
}

function rollbackBridge(options = {}) {
  const file = stateFilePath(options);
  if (!fs.existsSync(file)) {
    return { mode: "rollback", action: "noop", changed: false, reason: "nenhum estado de ponte encontrado" };
  }
  let state;
  try {
    state = readJsonFile(file);
  } catch {
    throw new Error("estado da ponte ilegível; rollback recusado");
  }
  if (!state || state.version !== 1 || typeof state.target !== "string" || typeof state.configSha !== "string") {
    throw new Error("estado da ponte inválido; rollback recusado");
  }
  if (state.created !== true) {
    return {
      mode: "rollback",
      action: "unchanged",
      changed: false,
      target: state.target,
      reason: "configuração local já existia antes da ponte; nada foi removido",
    };
  }
  if (!fs.existsSync(state.target)) {
    fs.rmSync(file, { force: true });
    return {
      mode: "rollback",
      action: "target-missing",
      changed: false,
      target: state.target,
      reason: "arquivo criado pela ponte já não existe; nenhum dado do operador foi tocado",
    };
  }
  const currentSha = sha256File(state.target);
  if (currentSha !== state.configSha) {
    throw new Error(
      "configuração local foi alterada após a ponte; rollback recusado para não perder alterações do operador",
    );
  }
  fs.rmSync(state.target, { force: true });
  fs.rmSync(file, { force: true });
  return {
    mode: "rollback",
    action: "removed",
    changed: true,
    target: state.target,
  };
}

function parseArgs(argv = []) {
  const out = {
    repoRoot: null,
    from: null,
    to: null,
    mode: "dry-run",
  };
  let sawApply = false;
  let sawRollback = false;
  let index = 0;
  const readValue = (flag) => {
    const value = argv[index + 1];
    if (value === undefined || value === null || String(value).trim() === "" || String(value).startsWith("--")) {
      throw new Error(`${flag} exige um valor`);
    }
    index += 1;
    return String(value);
  };
  for (; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--apply") sawApply = true;
    else if (arg === "--rollback") sawRollback = true;
    else if (arg === "--dry-run") out.mode = "dry-run";
    else if (arg === "--repo-root") out.repoRoot = readValue(arg);
    else if (arg === "--from") out.from = readValue(arg);
    else if (arg === "--to") out.to = readValue(arg);
    else throw new Error(`argumento desconhecido: ${arg}`);
  }
  if (sawApply && sawRollback) throw new Error("--apply e --rollback não podem ser usados juntos");
  if (sawApply) out.mode = "apply";
  if (sawRollback) out.mode = "rollback";
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  let result;
  if (args.mode === "rollback") {
    result = rollbackBridge({ env: process.env, home: defaultHome(process.env) });
  } else {
    const plan = buildBridgePlan({
      repoRoot: args.repoRoot || process.cwd(),
      from: args.from,
      to: args.to,
      env: process.env,
      home: defaultHome(process.env),
    });
    if (args.mode === "apply") {
      result = applyBridge({
        repoRoot: args.repoRoot || process.cwd(),
        from: args.from,
        to: args.to,
        env: process.env,
        home: defaultHome(process.env),
      });
    } else {
      result = {
        mode: "dry-run",
        source: plan.sourcePath,
        target: plan.targetPath,
        action: plan.action,
        config: plan.config,
        git: plan.git,
        stateFile: plan.stateFile,
        changed: false,
        preserved: {
          repository: true,
          database: true,
          data: true,
          auth: true,
          containers: true,
          localConfig: true,
        },
      };
    }
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[legacy-bridge] ERRO: ${error.message}\n`);
    process.exit(1);
  }
}

module.exports = {
  buildBridgePlan,
  applyBridge,
  rollbackBridge,
  parseArgs,
  stateFilePath,
  sha256File,
};
