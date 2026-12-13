#!/usr/bin/env node
"use strict";

/**
 * Empacota o Core para release por artefato.
 *
 * Uso (executado no runner Linux, depois de builds/testes aprovados):
 *   node scripts/release/create-core-release.cjs \
 *     --commit <sha40> --base <sha40> --out <dir> \
 *     --workflow-run <url> --validations <validations.json>
 *
 * O script NÃO compila, NÃO instala e NÃO publica. Ele apenas monta um
 * diretório de artefato com:
 *   - apps/api/dist completo;
 *   - packages/shared-types/dist completo;
 *   - scripts/ops/korrelo-profile-switch.cjs;
 *   - RELEASE.json;
 *   - SHA256SUMS.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

const REQUIRED_VALIDATIONS = ["typescript", "eslint", "targetedTests", "fullSuite"];
const ALLOWED_TREES = ["apps/api/dist/", "packages/shared-types/dist/"];
const ALLOWED_FILES = new Set(["scripts/ops/korrelo-profile-switch.cjs"]);
const FORBIDDEN = new Set([".env", ".env.local", "node_modules", ".git", "backups", "backup"]);
const MAX_FILES = 5_000;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;

function usage() {
  console.error(
    "uso: create-core-release.cjs --commit <sha40> --base <sha40> --out <dir> " +
      "--workflow-run <url> --validations <arquivo.json>",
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

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function sha256File(file) {
  return sha256(fs.readFileSync(file));
}

function isSafe(rel) {
  if (!rel || path.isAbsolute(rel) || rel.includes("\0")) return false;
  return rel
    .replace(/\\/g, "/")
    .split("/")
    .every((part) => part && part !== "." && part !== "..");
}

function allowed(rel) {
  if (ALLOWED_FILES.has(rel)) return true;
  return ALLOWED_TREES.some((prefix) => rel.startsWith(prefix) && rel.length > prefix.length);
}

function collectTree(root, relRoot) {
  const files = [];
  const stack = [relRoot.replace(/\\/g, "/")];
  while (stack.length) {
    const relDir = stack.pop();
    const absDir = path.join(root, relDir);
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const rel = `${relDir}/${entry.name}`;
      if (!isSafe(rel)) throw new Error(`caminho inválido: ${rel}`);
      const abs = path.join(root, rel);
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) throw new Error(`symlink recusado: ${rel}`);
      if (stat.isDirectory()) {
        if (FORBIDDEN.has(entry.name)) throw new Error(`diretório proibido: ${rel}`);
        stack.push(rel);
        continue;
      }
      if (!stat.isFile()) throw new Error(`arquivo especial recusado: ${rel}`);
      if (FORBIDDEN.has(entry.name) || entry.name.endsWith(".db")) {
        throw new Error(`arquivo proibido: ${rel}`);
      }
      if (!allowed(rel)) throw new Error(`arquivo fora do escopo: ${rel}`);
      files.push({ rel, abs, bytes: stat.size, sha256: sha256File(abs) });
    }
  }
  return files;
}

function collect(root) {
  const files = [];
  for (const rel of ALLOWED_TREES.map((prefix) => prefix.replace(/\/$/, ""))) {
    files.push(...collectTree(root, rel));
  }
  for (const rel of ALLOWED_FILES) {
    const abs = path.join(root, rel);
    const stat = fs.lstatSync(abs);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`arquivo inválido: ${rel}`);
    files.push({ rel, abs, bytes: stat.size, sha256: sha256File(abs) });
  }
  if (files.length > MAX_FILES) throw new Error(`arquivos demais (> ${MAX_FILES})`);
  const total = files.reduce((sum, file) => sum + file.bytes, 0);
  if (total > MAX_TOTAL_BYTES) throw new Error(`artefato grande demais (> ${MAX_TOTAL_BYTES} bytes)`);
  return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

function copyFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  fs.chmodSync(to, 0o644);
}

const args = parseArgs(process.argv.slice(2));
for (const key of ["commit", "base", "out", "workflow-run", "validations", "functional"]) {
  if (!args[key]) usage();
}
if (!/^[a-f0-9]{40}$/.test(args.commit)) throw new Error("commit inválido");
if (!/^[a-f0-9]{40}$/.test(args.base)) throw new Error("base inválida");

const validations = JSON.parse(fs.readFileSync(path.resolve(args.validations), "utf-8"));
for (const key of REQUIRED_VALIDATIONS) {
  if (validations[key] !== true) throw new Error(`validação obrigatória não aprovada: ${key}`);
}

const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf-8" }).trim();
if (head !== args.commit) throw new Error(`HEAD ${head} diverge do commit autorizado ${args.commit}`);

const ancestor = spawnSync("git", ["merge-base", "--is-ancestor", args.base, args.commit], {
  encoding: "utf-8",
  stdio: ["ignore", "pipe", "pipe"],
});
if (ancestor.status !== 0) {
  throw new Error(`commit ${args.commit} não é descendente de ${args.base}`);
}
const functional = spawnSync("git", ["merge-base", "--is-ancestor", args.functional, args.commit], {
  encoding: "utf-8",
  stdio: ["ignore", "pipe", "pipe"],
});
if (functional.status !== 0) {
  throw new Error(`commit ${args.commit} não contém o commit funcional ${args.functional}`);
}

const repo = process.cwd();
const lockHash = sha256File(path.join(repo, "package-lock.json"));
const out = path.resolve(args.out);
if (fs.existsSync(out) && fs.readdirSync(out).length > 0) {
  throw new Error(`destino já existe e não está vazio: ${out}`);
}
fs.mkdirSync(out, { recursive: true, mode: 0o755 });

const files = collect(repo);
if (!files.some((f) => f.rel === "apps/api/dist/main.js")) {
  throw new Error("apps/api/dist/main.js ausente; build não foi concluído");
}
if (!files.some((f) => f.rel === "scripts/ops/korrelo-profile-switch.cjs")) {
  throw new Error("script operacional ausente");
}

for (const file of files) {
  copyFile(file.abs, path.join(out, file.rel));
}

const manifest = {
  schema: 1,
  commit: args.commit,
  baseCommit: args.base,
  functionalCommit: args.functional,
  packageLockSha256: lockHash,
  node: process.version,
  npm: (() => {
    const cmd = process.platform === "win32" ? "npm.cmd" : "npm";
    const result = spawnSync(cmd, ["--version"], {
      encoding: "utf-8",
      shell: process.platform === "win32",
    });
    if (result.status !== 0) throw new Error("não foi possível ler a versão do npm");
    return String(result.stdout || "").trim();
  })(),
  os: process.platform === "linux" ? "linux" : process.platform,
  arch: process.arch,
  workflowRun: args["workflow-run"],
  createdAt: new Date().toISOString(),
  validations: {
    typescript: validations.typescript === true,
    eslint: validations.eslint === true,
    targetedTests: validations.targetedTests === true,
    fullSuite: validations.fullSuite === true,
  },
  files: files.map((file) => ({ path: file.rel, bytes: file.bytes, sha256: file.sha256 })),
};

fs.writeFileSync(path.join(out, "RELEASE.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
  encoding: "utf-8",
  mode: 0o644,
});
fs.writeFileSync(
  path.join(out, "SHA256SUMS"),
  `${files.map((file) => `${file.sha256}  ${file.rel}`).join("\n")}\n`,
  { encoding: "utf-8", mode: 0o644 },
);

console.log(JSON.stringify({ ok: true, out, commit: args.commit, files: files.length }, null, 2));
