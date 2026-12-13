#!/usr/bin/env node
/**
 * Troca controlada de ambiente do Core no PM2.
 *
 * Modos:
 *   extended -> aplica o perfil Extended (1280 MB / 60% CPU)
 *   restore  -> restaura o ambiente original do backup (Economy)
 *   blocked  -> mantém o ambiente original e bloqueia admissão de builds
 *
 * O script NUNCA executa `pm2 save` e NUNCA imprime valores de ambiente.
 * O backup deve ter sido criado de /proc/<pid>/environ com modo 0600.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function usage() {
  console.error(
    "uso: node korrelo-profile-switch.cjs --backup <env> --app <nome> --repo <dir> " +
      "--mode extended|restore|blocked [--pm2 <binário>]",
  );
  process.exit(2);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key?.startsWith("--") || value === undefined) usage();
    out[key.slice(2)] = value;
  }
  return out;
}

function parseEnvFile(file) {
  const raw = fs.readFileSync(file);
  if (!raw.length) throw new Error("backup de ambiente vazio");
  const env = {};
  for (const entry of raw.toString("utf8").split("\0")) {
    if (!entry) continue;
    const i = entry.indexOf("=");
    if (i > 0) env[entry.slice(0, i)] = entry.slice(i + 1);
  }
  return env;
}

function requireEconomy(env) {
  const mem = (env.KORRELO_BUILDKIT_MEMORY_MB ?? "").trim();
  const cpu = (env.KORRELO_BUILDKIT_CPU_PERCENT ?? "").trim();
  if (mem !== "1024") throw new Error(`backup não está em memória 1024 (valor=${mem || "ausente"})`);
  if (cpu !== "60") throw new Error(`backup não está em CPU 60 (valor=${cpu || "ausente"})`);
  if ((env.KORRELO_BUILD_PROFILE ?? "").trim()) throw new Error("backup contém KORRELO_BUILD_PROFILE");
  if ((env.KORRELO_BUILD_EXTENDED_AUTHORIZED ?? "").trim()) {
    throw new Error("backup contém KORRELO_BUILD_EXTENDED_AUTHORIZED");
  }
}

const args = parseArgs(process.argv.slice(2));
for (const required of ["backup", "app", "repo", "mode"]) {
  if (!args[required]) usage();
}
if (!["extended", "restore", "blocked"].includes(args.mode)) usage();

const repo = path.resolve(args.repo);
const eco = path.join(repo, "ecosystem.config.js");
if (!fs.existsSync(eco)) throw new Error(`ecosystem ausente: ${eco}`);
const env = parseEnvFile(path.resolve(args.backup));
if (args.mode === "restore") requireEconomy(env);

const pm2 = args.pm2 || "pm2";
const jlist = spawnSync(pm2, ["jlist"], { encoding: "utf8" });
if (jlist.status !== 0) throw new Error("pm2 jlist falhou");
let current = null;
try {
  const list = JSON.parse(jlist.stdout || "[]");
  current = list.find((proc) => proc.name === args.app) ?? null;
} catch {
  throw new Error("pm2 jlist devolveu JSON inválido");
}

// O ecosystem resolve interpretador/PATH a partir de process.env. Avalie-o
// com o ambiente original do backup para não trocar o runtime por engano.
const savedNodeBin = process.env.KORRELO_NODE_BIN;
const savedPath = process.env.PATH;
if (env.KORRELO_NODE_BIN !== undefined) process.env.KORRELO_NODE_BIN = env.KORRELO_NODE_BIN;
if (env.PATH !== undefined) process.env.PATH = env.PATH;
let config;
try {
  config = require(eco);
} finally {
  if (savedNodeBin === undefined) delete process.env.KORRELO_NODE_BIN;
  else process.env.KORRELO_NODE_BIN = savedNodeBin;
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
}
const appConfig = (config.apps || []).find((app) => app.name === args.app);
if (!appConfig) throw new Error(`app ${args.app} ausente no ecosystem`);

const cwd = path.resolve(repo, appConfig.cwd || ".");
const script = path.resolve(cwd, appConfig.script || "");

if (current) {
  const pmEnv = current.pm2_env ?? {};
  const currentCwd = pmEnv.pm_cwd ?? current.pm_cwd;
  const currentScript = pmEnv.pm_exec_path ?? current.pm_exec_path;
  const currentInterpreter = pmEnv.exec_interpreter ?? pmEnv.pm_exec_interpreter ?? current.pm_exec_interpreter;
  if (!currentCwd || !currentScript) throw new Error("pm2 jlist sem pm_cwd/pm_exec_path");
  if (path.resolve(currentCwd) !== cwd) throw new Error("pm_cwd diverge do ecosystem");
  if (path.resolve(currentScript) !== script) throw new Error("pm_exec_path diverge do ecosystem");
  if (appConfig.interpreter && currentInterpreter) {
    if (path.resolve(appConfig.interpreter) !== path.resolve(currentInterpreter)) {
      throw new Error("interpretador diverge do ecosystem");
    }
  }
  if (appConfig.args !== undefined && String(pmEnv.args ?? "") !== String(appConfig.args)) {
    throw new Error("args divergem do ecosystem");
  }
}

if (args.mode === "extended") {
  if (["1", "true", "yes"].includes((env.KORRELO_BUILD_ADMISSION_DISABLED ?? "").trim().toLowerCase())) {
    throw new Error("backup está com admissão de builds desabilitada");
  }
  env.KORRELO_BUILD_PROFILE = "extended";
  env.KORRELO_BUILD_EXTENDED_AUTHORIZED = "1";
  env.KORRELO_BUILDKIT_MEMORY_MB = "1280";
  env.KORRELO_BUILDKIT_CPU_PERCENT = "60";
}
if (args.mode === "restore") {
  delete env.KORRELO_BUILD_PROFILE;
  delete env.KORRELO_BUILD_EXTENDED_AUTHORIZED;
}
if (args.mode === "blocked") {
  env.KORRELO_BUILD_ADMISSION_DISABLED = "1";
}

const del = spawnSync(pm2, ["delete", args.app], { env, cwd: repo, stdio: "inherit" });
if (del.status !== 0) process.exit(del.status ?? 1);
const start = spawnSync(
  pm2,
  ["start", path.join(repo, "ecosystem.config.js"), "--only", args.app, "--update-env"],
  { env, cwd: repo, stdio: "inherit" },
);
process.exit(start.status ?? 1);
