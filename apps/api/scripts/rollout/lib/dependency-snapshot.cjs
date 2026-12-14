"use strict";

/**
 * Snapshot restaurável de dependências/artefatos de runtime antes de um
 * rollout que altera package.json/package-lock.json.
 *
 * Estratégia mínima e nativa:
 * - MOVE (rename no mesmo filesystem) node_modules do workspace e
 *   apps/web/.next para um diretório de backup. Não copia bytes de
 *   node_modules; o custo temporário é o novo node_modules/.next criado pelo
 *   build, e o snapshot antigo é removido após sucesso.
 * - copia apenas manifests pequenos (package.json/package-lock.json) para
 *   referência/manual recovery.
 * - nunca copia entre plataformas: o snapshot nasce e é restaurado no mesmo
 *   host/SO.
 * - se a movimentação falhar, tenta desfazer o que já moveu e falha fechado
 *   antes de npm ci/build.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const MANIFEST_FILES = [
  "package.json",
  "package-lock.json",
  "apps/api/package.json",
  "apps/web/package.json",
  "packages/shared-types/package.json",
];
const RUNTIME_CANDIDATES = [
  "node_modules",
  "apps/api/node_modules",
  "apps/web/node_modules",
  "packages/shared-types/node_modules",
  "apps/web/.next",
];

function exists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function safeStamp(stamp) {
  return String(stamp || new Date().toISOString()).replace(/[^A-Za-z0-9._-]/g, "-");
}

async function dependencyManifestsChanged({ targetRepoRoot, fromCommit, toCommit, run }) {
  if (!fromCommit || !toCommit) return false;
  if (String(fromCommit) === String(toCommit)) return false;
  if (typeof run !== "function") return true;
  const result = await run(
    "git",
    [
      "-C",
      targetRepoRoot,
      "diff",
      "--name-only",
      `${fromCommit}..${toCommit}`,
      "--",
      ...MANIFEST_FILES,
    ],
    { timeoutMs: 15_000 },
  );
  if (!result || result.code !== 0 || result.timedOut === true) {
    // Sem prova de que manifestos são iguais: assume que mudaram e prepara snapshot.
    return true;
  }
  return String(result.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some(Boolean);
}

function captureDependencySnapshot({ targetRepoRoot, backupDir, stamp = new Date().toISOString() } = {}) {
  if (!targetRepoRoot) throw new Error("targetRepoRoot ausente para snapshot de dependências");
  const destinationRoot = backupDir || path.join(os.homedir(), "korrelo-artifact-backups");
  fs.mkdirSync(destinationRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(destinationRoot, `deps-${safeStamp(stamp)}-`));
  const runtimeRoot = path.join(root, "runtime");
  const manifestsRoot = path.join(root, "manifests");
  const moved = [];
  const copiedManifests = [];

  try {
    for (const relative of RUNTIME_CANDIDATES) {
      const source = path.join(targetRepoRoot, relative);
      if (!exists(source)) continue;
      const target = path.join(runtimeRoot, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(source, target);
      moved.push(relative);
    }
    for (const relative of MANIFEST_FILES) {
      const source = path.join(targetRepoRoot, relative);
      if (!exists(source)) continue;
      const target = path.join(manifestsRoot, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
      copiedManifests.push(relative);
    }
    return {
      captured: true,
      root,
      runtimeRoot,
      manifestsRoot,
      moved,
      copiedManifests,
      runtimeCandidates: [...RUNTIME_CANDIDATES],
      platform: process.platform,
      arch: process.arch,
      createdAt: new Date().toISOString(),
    };
  } catch (error) {
    // Rollback best effort do que já foi movido: nada de node_modules pela metade.
    for (const relative of [...moved].reverse()) {
      const source = path.join(runtimeRoot, relative);
      const target = path.join(targetRepoRoot, relative);
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.renameSync(source, target);
      } catch {
        /* deixa o caminho em backup para recuperação manual */
      }
    }
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    throw new Error(
      `falha ao preparar snapshot de dependências (${(error && error.message) || "erro"}); nada foi instalado`,
    );
  }
}

function restoreDependencySnapshot({ targetRepoRoot, snapshot } = {}) {
  if (!targetRepoRoot) return { ok: false, reason: "targetRepoRoot ausente" };
  if (!snapshot || snapshot.captured !== true || !snapshot.runtimeRoot) {
    return { ok: false, reason: "snapshot de dependências não capturado" };
  }
  if (snapshot.platform && snapshot.platform !== process.platform) {
    return { ok: false, reason: "snapshot de dependências de outra plataforma" };
  }
  if (snapshot.arch && snapshot.arch !== process.arch) {
    return { ok: false, reason: "snapshot de dependências de outra arquitetura" };
  }

  const removed = [];
  const restored = [];
  try {
    // Remove a árvore nova (inclusive diretórios que não existiam antes).
    const candidates = Array.isArray(snapshot.runtimeCandidates)
      ? snapshot.runtimeCandidates
      : snapshot.moved;
    for (const relative of candidates) {
      const current = path.join(targetRepoRoot, relative);
      if (!exists(current)) continue;
      fs.rmSync(current, { recursive: true, force: true });
      removed.push(relative);
    }

    for (const relative of snapshot.moved || []) {
      const source = path.join(snapshot.runtimeRoot, relative);
      if (!exists(source)) {
        return {
          ok: false,
          reason: `snapshot de dependências incompleto: ausente ${relative}`,
          removed,
          restored,
        };
      }
      const target = path.join(targetRepoRoot, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(source, target);
      restored.push(relative);
    }
    return { ok: true, reason: null, removed, restored };
  } catch (error) {
    return {
      ok: false,
      reason: `falha ao restaurar snapshot de dependências: ${(error && error.message) || "erro"}`,
      removed,
      restored,
    };
  }
}

function cleanupDependencySnapshot(snapshot) {
  if (!snapshot || snapshot.captured !== true || !snapshot.root) return false;
  try {
    fs.rmSync(snapshot.root, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function manualDependencyRecoverySteps({ targetRepoRoot, backupRoot, previousCommit } = {}) {
  return [
    "Mantenha o drain ativo até concluir a recuperação manual.",
    `Preserve os backups em ${backupRoot || "~/korrelo-artifact-backups"} (banco, artefatos e snapshot de dependências).`,
    `No checkout alvo ${targetRepoRoot || "<alvo>"}, garanta a branch/commit anterior ${previousCommit || "<previousCommit>"} com package.json/package-lock.json correspondentes.`,
    "Restaure node_modules/Prisma Client/Next standalone do snapshot de dependências se disponível; caso contrário rode npm ci --include=dev com o package-lock anterior (mesma plataforma/SO).",
    "Se necessário, rode os builds sequenciais shared-types -> api -> web com o resource-guard; valide API/web e PM2 do Core.",
    "Valide o health do Core e então libere o worker/drain explicitamente.",
  ];
}

module.exports = {
  MANIFEST_FILES,
  RUNTIME_CANDIDATES,
  dependencyManifestsChanged,
  captureDependencySnapshot,
  restoreDependencySnapshot,
  cleanupDependencySnapshot,
  manualDependencyRecoverySteps,
};
