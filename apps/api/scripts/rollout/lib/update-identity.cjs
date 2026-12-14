"use strict";

/**
 * Identidade exata de uma atualização do Core.
 *
 * O SHA autorizado tem 40 hex minúsculos. O objeto precisa existir no
 * repositório local, e a aplicação só avança por fast-forward até esse
 * objeto. Nunca há `git pull` de branch móvel.
 */

const FULL_SHA_RE = /^[0-9a-f]{40}$/;

function normalizeFullSha(value) {
  if (typeof value !== "string") {
    const error = new Error("SHA autorizado ausente ou inválido (esperado SHA completo de 40 hex)");
    error.code = "INVALID_AUTHORIZED_SHA";
    throw error;
  }
  const sha = value.trim().toLowerCase();
  if (!FULL_SHA_RE.test(sha)) {
    const error = new Error("SHA autorizado inválido: esperado SHA completo de 40 caracteres hexadecimais");
    error.code = "INVALID_AUTHORIZED_SHA";
    throw error;
  }
  return sha;
}

function isFullSha(value) {
  return typeof value === "string" && FULL_SHA_RE.test(value.trim().toLowerCase());
}

async function verifyCommitInRepo({ repoRoot, targetSha, run }) {
  let sha;
  try {
    sha = normalizeFullSha(targetSha);
  } catch (error) {
    return { ok: false, sha: null, reason: error.message };
  }
  if (typeof run !== "function") return { ok: false, sha, reason: "runner Git ausente" };

  const exists = await run("git", ["-C", repoRoot, "cat-file", "-e", `${sha}^{commit}`], {
    timeoutMs: 15_000,
  });
  if (exists.code !== 0 || exists.timedOut === true) {
    return {
      ok: false,
      sha,
      code: "COMMIT_NOT_FOUND",
      reason: `objeto Git do commit autorizado não existe localmente: ${sha}`,
    };
  }

  const head = await run("git", ["-C", repoRoot, "rev-parse", "HEAD"], { timeoutMs: 10_000 });
  if (head.code !== 0) return { ok: false, sha, reason: "não foi possível ler o HEAD do alvo" };
  const headCommit = String(head.stdout ?? "").trim().toLowerCase();
  if (!isFullSha(headCommit)) return { ok: false, sha, reason: "HEAD do alvo inválido" };

  const ancestor = await run(
    "git",
    ["-C", repoRoot, "merge-base", "--is-ancestor", headCommit, sha],
    { timeoutMs: 15_000 },
  );
  if (ancestor.code !== 0 || ancestor.timedOut === true) {
    return {
      ok: false,
      sha,
      reason: `o commit autorizado ${sha.slice(0, 8)} não é descendente do HEAD ${headCommit.slice(0, 8)} (fast-forward obrigatório)`,
    };
  }

  return { ok: true, sha, headCommit, reason: null };
}

module.exports = {
  FULL_SHA_RE,
  normalizeFullSha,
  isFullSha,
  verifyCommitInRepo,
};
