"use strict";

/**
 * Validação de release do Core por artefato pré-compilado.
 *
 * Regras:
 * - somente caminhos permitidos entram no artefato;
 * - symlinks, caminhos absolutos, ".." e arquivos inesperados são recusados;
 * - RELEASE.json e SHA256SUMS precisam bater com o conteúdo real;
 * - o commit, o lockfile e as validações obrigatórias precisam bater.
 *
 * Nada aqui executa build, npm, migration ou comando de container.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const ALLOWED_TREES = ["apps/api/dist/", "packages/shared-types/dist/"];
const ALLOWED_FILES = new Set(["scripts/ops/korrelo-profile-switch.cjs"]);
const METADATA_FILES = new Set(["RELEASE.json", "SHA256SUMS"]);
const FORBIDDEN_PARTS = new Set([
  ".env",
  ".env.local",
  "node_modules",
  "backups",
  "backup",
  ".git",
]);
const REQUIRED_VALIDATIONS = ["typescript", "eslint", "targetedTests", "fullSuite"];
const MAX_FILES = 5_000;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;

function sha256Buffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function sha256File(file) {
  return sha256Buffer(fs.readFileSync(file));
}

function toPosix(value) {
  return value.split(path.sep).join("/");
}

function isSafeRelPath(rel) {
  if (!rel || rel.includes("\0")) return false;
  if (path.isAbsolute(rel)) return false;
  const parts = rel.replace(/\\/g, "/").split("/");
  return parts.every((part) => part && part !== "." && part !== "..");
}

function isAllowedRelPath(rel) {
  if (METADATA_FILES.has(rel)) return true;
  if (ALLOWED_FILES.has(rel)) return true;
  if (ALLOWED_TREES.some((prefix) => rel.startsWith(prefix) && rel.length > prefix.length)) return true;
  return false;
}

function walkArtifact(root) {
  const errors = [];
  const files = [];
  const dirs = [];
  const stack = [""];
  let totalBytes = 0;

  while (stack.length > 0) {
    const relDir = stack.pop();
    const absDir = path.join(root, relDir);
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (error) {
      errors.push(`diretório ilegível: ${relDir || "."} (${error.name})`);
      continue;
    }
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (!isSafeRelPath(rel)) {
        errors.push(`caminho inválido: ${rel}`);
        continue;
      }
      const abs = path.join(root, rel);
      let stat;
      try {
        stat = fs.lstatSync(abs);
      } catch (error) {
        errors.push(`arquivo ilegível: ${rel} (${error.name})`);
        continue;
      }
      if (stat.isSymbolicLink()) {
        errors.push(`symlink recusado: ${rel}`);
        continue;
      }
      if (stat.isDirectory()) {
        if (FORBIDDEN_PARTS.has(entry.name)) {
          errors.push(`diretório proibido: ${rel}`);
          continue;
        }
        dirs.push(rel);
        stack.push(rel);
        continue;
      }
      if (!stat.isFile()) {
        errors.push(`tipo de arquivo recusado: ${rel}`);
        continue;
      }
      if (FORBIDDEN_PARTS.has(entry.name) || entry.name.endsWith(".db")) {
        errors.push(`arquivo proibido: ${rel}`);
        continue;
      }
      if (!isAllowedRelPath(rel)) {
        errors.push(`arquivo inesperado: ${rel}`);
        continue;
      }
      files.push(rel);
      totalBytes += stat.size;
      if (files.length > MAX_FILES) {
        errors.push(`artefato com arquivos demais (> ${MAX_FILES})`);
        return { errors, files, dirs };
      }
      if (totalBytes > MAX_TOTAL_BYTES) {
        errors.push(`artefato grande demais (> ${MAX_TOTAL_BYTES} bytes)`);
        return { errors, files, dirs };
      }
    }
  }

  files.sort();
  dirs.sort();
  return { errors, files, dirs };
}

function parseChecksums(text) {
  const errors = [];
  const map = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([a-f0-9]{64})  (.+)$/.exec(line);
    if (!match) {
      errors.push("SHA256SUMS com linha inválida");
      continue;
    }
    const rel = match[2].replace(/\\/g, "/");
    if (!isSafeRelPath(rel) || !isAllowedRelPath(rel)) {
      errors.push(`SHA256SUMS com caminho inválido: ${rel}`);
      continue;
    }
    if (map.has(rel)) {
      errors.push(`SHA256SUMS duplicado: ${rel}`);
      continue;
    }
    map.set(rel, match[1]);
  }
  return { errors, map };
}

function validateManifestShape(manifest, expectedCommit) {
  const errors = [];
  if (!manifest || typeof manifest !== "object") return ["RELEASE.json inválido"];
  if (manifest.schema !== 1) errors.push("schema de release não suportado");
  if (!/^[a-f0-9]{40}$/.test(String(manifest.commit || ""))) errors.push("commit inválido");
  if (String(manifest.commit) !== expectedCommit) errors.push("commit do manifesto diverge do commit autorizado");
  if (!/^[a-f0-9]{40}$/.test(String(manifest.baseCommit || ""))) errors.push("baseCommit inválido");
  if (manifest.baseCommit === manifest.commit) errors.push("baseCommit não pode ser igual ao commit");
  if (manifest.functionalCommit !== undefined && !/^[a-f0-9]{40}$/.test(String(manifest.functionalCommit))) {
    errors.push("functionalCommit inválido");
  }
  if (!/^[a-f0-9]{64}$/.test(String(manifest.packageLockSha256 || ""))) {
    errors.push("packageLockSha256 inválido");
  }
  if (!String(manifest.node || "").startsWith("v")) errors.push("node inválido");
  if (!String(manifest.npm || "").trim()) errors.push("npm ausente");
  if (manifest.os !== "linux") errors.push("release não foi compilada em Linux");
  if (!["x64", "arm64"].includes(manifest.arch)) errors.push("arquitetura inválida");
  if (!String(manifest.workflowRun || "").trim()) errors.push("workflowRun ausente");
  if (!manifest.validations || typeof manifest.validations !== "object") {
    errors.push("validations ausente");
  } else {
    for (const key of REQUIRED_VALIDATIONS) {
      if (manifest.validations[key] !== true) errors.push(`validação obrigatória não aprovada: ${key}`);
    }
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    errors.push("lista de arquivos ausente");
  } else if (manifest.files.length > MAX_FILES) {
    errors.push(`manifesto com arquivos demais (> ${MAX_FILES})`);
  }
  return errors;
}

/**
 * Valida o artefato inteiro, sem escrever nada.
 * @param {object} options
 * @param {string} options.artifactDir
 * @param {string} options.targetRepoRoot
 * @param {string} options.expectedCommit
 * @param {string} options.nodeVersion
 * @param {string} options.arch
 */
function validateArtifactRelease({
  artifactDir,
  targetRepoRoot,
  expectedCommit,
  nodeVersion = process.version,
  arch = process.arch,
}) {
  const errors = [];
  const root = path.resolve(artifactDir);
  let rootStat;
  try {
    rootStat = fs.lstatSync(root);
  } catch {
    return { ok: false, errors: [`artefato ausente: ${root}`], manifest: null, files: [] };
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return { ok: false, errors: ["artefato não é um diretório regular"], manifest: null, files: [] };
  }

  const walk = walkArtifact(root);
  errors.push(...walk.errors);

  let manifest;
  const manifestPath = path.join(root, "RELEASE.json");
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  } catch (error) {
    errors.push(`RELEASE.json ilegível (${error.name})`);
  }
  if (manifest) errors.push(...validateManifestShape(manifest, expectedCommit));

  let checksums = new Map();
  try {
    const parsed = parseChecksums(fs.readFileSync(path.join(root, "SHA256SUMS"), "utf-8"));
    errors.push(...parsed.errors);
    checksums = parsed.map;
  } catch (error) {
    errors.push(`SHA256SUMS ilegível (${error.name})`);
  }

  const actualFiles = walk.files.filter((rel) => !METADATA_FILES.has(rel));
  if (manifest && Array.isArray(manifest.files)) {
    const declared = new Map();
    for (const item of manifest.files) {
      const rel = String(item?.path || "").replace(/\\/g, "/");
      if (!isSafeRelPath(rel) || !isAllowedRelPath(rel) || METADATA_FILES.has(rel)) {
        errors.push(`manifesto com caminho inválido: ${rel || "?"}`);
        continue;
      }
      if (declared.has(rel)) errors.push(`manifesto duplicado: ${rel}`);
      if (!/^[a-f0-9]{64}$/.test(String(item.sha256 || ""))) {
        errors.push(`hash inválido no manifesto: ${rel}`);
      }
      if (!Number.isInteger(item.bytes) || item.bytes < 0) {
        errors.push(`tamanho inválido no manifesto: ${rel}`);
      }
      declared.set(rel, item);
    }
    for (const rel of actualFiles) {
      if (!declared.has(rel)) errors.push(`arquivo não declarado: ${rel}`);
    }
    for (const rel of declared.keys()) {
      if (!actualFiles.includes(rel)) errors.push(`arquivo declarado ausente: ${rel}`);
    }
    for (const [rel, item] of declared) {
      const abs = path.join(root, rel);
      try {
        const bytes = fs.statSync(abs).size;
        const hash = sha256File(abs);
        if (bytes !== item.bytes) errors.push(`tamanho diverge: ${rel}`);
        if (hash !== item.sha256) errors.push(`sha256 diverge: ${rel}`);
        if (checksums.get(rel) !== hash) errors.push(`SHA256SUMS diverge: ${rel}`);
      } catch (error) {
        errors.push(`arquivo ilegível: ${rel} (${error.name})`);
      }
    }
  }
  for (const rel of actualFiles) {
    if (!checksums.has(rel)) errors.push(`SHA256SUMS sem entrada: ${rel}`);
  }
  for (const rel of checksums.keys()) {
    if (!actualFiles.includes(rel)) errors.push(`SHA256SUMS cita arquivo ausente: ${rel}`);
  }

  if (manifest) {
    if (manifest.node !== nodeVersion) {
      errors.push(`Node do artefato (${manifest.node}) diverge do runtime (${nodeVersion})`);
    }
    if (manifest.arch !== arch) {
      errors.push(`arquitetura do artefato (${manifest.arch}) diverge de ${arch}`);
    }
    try {
      const lockHash = sha256File(path.join(targetRepoRoot, "package-lock.json"));
      if (lockHash !== manifest.packageLockSha256) {
        errors.push("hash do package-lock.json diverge do manifesto");
      }
    } catch (error) {
      errors.push(`package-lock.json do alvo ilegível (${error.name})`);
    }
  }

  return {
    ok: errors.length === 0,
    errors: [...new Set(errors)],
    manifest: manifest || null,
    files: actualFiles,
    root,
  };
}

/**
 * Recusa release que altere dependências, Prisma ou migrations.
 * `run` é o runner de comandos do rollout.
 */
async function validateDependencyBoundary({ run, targetRepoRoot, baseCommit, commit }) {
  const result = await run(
    "git",
    [
      "-C",
      targetRepoRoot,
      "diff",
      "--name-only",
      `${baseCommit}..${commit}`,
      "--",
      "package.json",
      "package-lock.json",
      "apps/api/package.json",
      "apps/web/package.json",
      "packages/shared-types/package.json",
      "apps/api/prisma",
    ],
    { timeoutMs: 15_000 },
  );
  if (result.code !== 0) {
    return { ok: false, reason: "não foi possível comparar dependências/Prisma" };
  }
  const changed = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (changed.length > 0) {
    return {
      ok: false,
      reason: `release altera dependências/Prisma/migrations: ${changed.join(", ")}`,
    };
  }
  return { ok: true, reason: null };
}

module.exports = {
  ALLOWED_TREES,
  ALLOWED_FILES,
  REQUIRED_VALIDATIONS,
  sha256File,
  sha256Buffer,
  isSafeRelPath,
  validateArtifactRelease,
  validateDependencyBoundary,
  walkArtifact,
};
