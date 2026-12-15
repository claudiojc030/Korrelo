"use strict";

/**
 * Canal de versões do Korrelo baseado em tags Git + SemVer.
 *
 * - canal stable (default): apenas tags assinadas vX.Y.Z;
 * - canal candidate (configuração local explícita): também aceita vX.Y.Z-rc.N;
 * - tags precisam ser anotadas e assinadas por um signer previamente confiável
 *   (update.trustedTagSigners). Nenhuma chave é gerada/substituída aqui;
 * - o SHA vem sempre da identidade Git da tag (nunca de arquivo versionado);
 * - tags já conhecidas que mudarem de objeto/commit bloqueiam o canal;
 * - falhas de rede, assinatura, metadados, ancestralidade ou compatibilidade
 *   falham fechado (sem oferta de atualização).
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const STABLE_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const CANDIDATE_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-rc\.([1-9]\d*)$/;
const SEMVER_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.([1-9]\d*))?$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const SAFE_TAG_RE = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-rc\.[1-9][0-9]*)?$/;

function parseSemverVersion(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim().replace(/^v/, "");
  const match = SEMVER_VERSION_RE.exec(raw);
  if (!match) return null;
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  const prerelease = match[4] === undefined ? null : { kind: "rc", number: Number.parseInt(match[4], 10) };
  return { version: raw, major, minor, patch, prerelease, stable: prerelease === null };
}

function parseSemverTag(tag) {
  if (typeof tag !== "string") return null;
  if (!SAFE_TAG_RE.test(tag)) return null;
  const match = STABLE_TAG_RE.exec(tag);
  if (match) {
    return {
      tag,
      version: `${match[1]}.${match[2]}.${match[3]}`,
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      prerelease: null,
      stable: true,
      channel: "stable",
    };
  }
  const rc = CANDIDATE_TAG_RE.exec(tag);
  if (!rc) return null;
  return {
    tag,
    version: `${rc[1]}.${rc[2]}.${rc[3]}-rc.${rc[4]}`,
    major: Number(rc[1]),
    minor: Number(rc[2]),
    patch: Number(rc[3]),
    prerelease: { kind: "rc", number: Number(rc[4]) },
    stable: false,
    channel: "candidate",
  };
}

function compareParsedVersions(a, b) {
  for (const field of ["major", "minor", "patch"]) {
    if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1;
  }
  if (a.prerelease === null && b.prerelease === null) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  if (a.prerelease.number !== b.prerelease.number) {
    return a.prerelease.number < b.prerelease.number ? -1 : 1;
  }
  return 0;
}

function normalizeFingerprint(value) {
  return String(value ?? "").replace(/\s+/g, "").toUpperCase();
}

const FINGERPRINT_RE = /^[0-9A-F]{40}$|^[0-9A-F]{64}$/;

function readUpdateConfig(config) {
  const raw = config && typeof config === "object" ? config.update : undefined;
  if (raw !== undefined) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      const error = new Error("configuração de update inválida");
      error.code = "INVALID_UPDATE_CONFIG";
      throw error;
    }
    const unknown = Object.keys(raw).filter((key) => !["channel", "trustedTagSigners"].includes(key));
    if (unknown.length > 0) {
      const error = new Error(`configuração de update contém campo desconhecido: ${unknown[0]}`);
      error.code = "INVALID_UPDATE_CONFIG";
      throw error;
    }
  }
  const channel = raw?.channel ?? "stable";
  if (channel !== "stable" && channel !== "candidate") {
    const error = new Error("canal de atualização inválido (use stable ou candidate)");
    error.code = "INVALID_UPDATE_CHANNEL";
    throw error;
  }
  const signersRaw = raw?.trustedTagSigners ?? [];
  if (!Array.isArray(signersRaw) || signersRaw.some((item) => typeof item !== "string" || !item.trim())) {
    const error = new Error("update.trustedTagSigners inválido");
    error.code = "INVALID_UPDATE_CONFIG";
    throw error;
  }
  const signers = [];
  for (const item of signersRaw) {
    const normalized = normalizeFingerprint(item);
    if (!FINGERPRINT_RE.test(normalized)) {
      const error = new Error(
        "update.trustedTagSigners deve conter fingerprints OpenPGP completos (40 ou 64 hex)",
      );
      error.code = "INVALID_UPDATE_CONFIG";
      throw error;
    }
    if (!signers.includes(normalized)) signers.push(normalized);
  }
  return {
    channel,
    trustedTagSigners: signers,
  };
}

function validateReleaseMetadata(raw, tagInfo) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("release-metadata.json deve ser objeto");
  }
  const allowed = new Set([
    "version",
    "channel",
    "description",
    "changes",
    "minCompatibility",
    "runtime",
    "requiresMigrations",
    "securityUpdate",
    "specialInstructions",
    "rollbackLimitations",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`release-metadata.json contém campo desconhecido: ${key}`);
  }
  const parsedVersion = parseSemverVersion(raw.version);
  if (!parsedVersion) throw new Error("release-metadata.json version inválida");
  if (parsedVersion.version !== tagInfo.version) {
    throw new Error(`release-metadata.json version (${parsedVersion.version}) diverge da tag (${tagInfo.version})`);
  }
  if (raw.channel !== tagInfo.channel) {
    throw new Error(`release-metadata.json channel (${raw.channel}) diverge da tag (${tagInfo.channel})`);
  }
  const description = typeof raw.description === "string" ? raw.description.trim() : "";
  if (!description) throw new Error("release-metadata.json description ausente");
  let changes = [];
  if (raw.changes !== undefined) {
    if (!Array.isArray(raw.changes) || raw.changes.some((item) => typeof item !== "string" || !item.trim())) {
      throw new Error("release-metadata.json changes inválido");
    }
    changes = raw.changes.map((item) => item.trim());
  }
  let minCompatibility = null;
  if (raw.minCompatibility !== undefined && raw.minCompatibility !== null) {
    const parsedMin = parseSemverVersion(raw.minCompatibility);
    if (!parsedMin) throw new Error("release-metadata.json minCompatibility inválido");
    minCompatibility = parsedMin.version;
  }
  if (!raw.runtime || typeof raw.runtime !== "object" || Array.isArray(raw.runtime)) {
    throw new Error("release-metadata.json runtime ausente");
  }
  for (const key of Object.keys(raw.runtime)) {
    if (key !== "node") throw new Error(`release-metadata.json runtime contém campo desconhecido: ${key}`);
  }
  if (typeof raw.runtime.node !== "string" || !raw.runtime.node.trim()) {
    throw new Error("release-metadata.json runtime.node inválido");
  }
  if (typeof raw.requiresMigrations !== "boolean") {
    throw new Error("release-metadata.json requiresMigrations deve ser booleano");
  }
  if (typeof raw.securityUpdate !== "boolean") {
    throw new Error("release-metadata.json securityUpdate deve ser booleano");
  }
  let specialInstructions = [];
  if (raw.specialInstructions !== undefined) {
    if (
      !Array.isArray(raw.specialInstructions) ||
      raw.specialInstructions.some((item) => typeof item !== "string" || !item.trim())
    ) {
      throw new Error("release-metadata.json specialInstructions inválido");
    }
    specialInstructions = raw.specialInstructions.map((item) => item.trim());
  }
  let rollbackLimitations = null;
  if (raw.rollbackLimitations !== undefined && raw.rollbackLimitations !== null) {
    if (typeof raw.rollbackLimitations !== "string") {
      throw new Error("release-metadata.json rollbackLimitations inválido");
    }
    rollbackLimitations = raw.rollbackLimitations.trim() || null;
  }
  return {
    version: parsedVersion.version,
    channel: tagInfo.channel,
    description,
    changes,
    minCompatibility,
    runtime: { node: raw.runtime.node.trim() },
    requiresMigrations: raw.requiresMigrations,
    securityUpdate: raw.securityUpdate,
    specialInstructions,
    rollbackLimitations,
  };
}

function parseLsRemoteTags(stdout) {
  const tags = new Map();
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^([0-9a-f]{40})\trefs\/tags\/(.+)$/.exec(trimmed);
    if (!match) continue;
    const sha = match[1].toLowerCase();
    const ref = match[2];
    if (ref.endsWith("^{}")) {
      const name = ref.slice(0, -"^{}".length);
      const entry = tags.get(name) ?? {};
      if (entry.commitSha && entry.commitSha !== sha) throw new Error(`tag remota ambígua: ${name}`);
      entry.commitSha = sha;
      tags.set(name, entry);
    } else {
      const name = ref;
      const entry = tags.get(name) ?? {};
      if (entry.tagObjectSha && entry.tagObjectSha !== sha) throw new Error(`tag remota ambígua: ${name}`);
      entry.tagObjectSha = sha;
      tags.set(name, entry);
    }
  }
  return tags;
}

function stateFilePath(stateDir) {
  return path.join(stateDir || path.join(os.homedir(), ".korrelo"), "update-releases.json");
}

function readReleaseState(stateDir) {
  const file = stateFilePath(stateDir);
  if (!fs.existsSync(file)) return { version: 1, knownTags: {} };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf-8").replace(/^\uFEFF/, ""));
  } catch {
    const error = new Error("estado de releases ilegível; verificação bloqueada");
    error.code = "RELEASE_STATE_INVALID";
    throw error;
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    parsed.version !== 1 ||
    !parsed.knownTags ||
    typeof parsed.knownTags !== "object" ||
    Array.isArray(parsed.knownTags)
  ) {
    const error = new Error("estado de releases inválido; verificação bloqueada");
    error.code = "RELEASE_STATE_INVALID";
    throw error;
  }
  const knownTags = {};
  for (const [tag, value] of Object.entries(parsed.knownTags)) {
    if (!value || typeof value !== "object" || !FULL_SHA_RE.test(String(value.commitSha || ""))) {
      const error = new Error("estado de releases inválido; verificação bloqueada");
      error.code = "RELEASE_STATE_INVALID";
      throw error;
    }
    knownTags[tag] = {
      commitSha: String(value.commitSha).toLowerCase(),
      tagObjectSha: value.tagObjectSha ? String(value.tagObjectSha).toLowerCase() : null,
      version: typeof value.version === "string" ? value.version : null,
    };
  }
  return { version: 1, knownTags };
}

function writeReleaseState(stateDir, state) {
  const file = stateFilePath(stateDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* Windows */
  }
}

function compareVersionTuple(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

function parseVersionTuple(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(value ?? "").trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/**
 * Avalia requisitos simples de Node (comparadores >=, >, <=, <, = separados
 * por espaço e alternativas por "||"). Qualquer token inválido falha fechado.
 */
function evaluateNodeRequirement(requirement, currentRaw = process.versions.node) {
  if (typeof requirement !== "string" || !requirement.trim()) {
    return { ok: false, reason: "runtime.node ausente" };
  }
  const current = parseVersionTuple(currentRaw);
  if (!current) return { ok: false, reason: "versão Node atual inválida" };
  const alternatives = requirement.split("||").map((item) => item.trim());
  if (alternatives.some((item) => !item)) {
    return { ok: false, reason: "runtime.node inválido" };
  }
  for (const alternative of alternatives) {
    const tokens = alternative.split(/\s+/).filter(Boolean);
    let matches = true;
    for (const token of tokens) {
      const match = /^(>=|<=|>|<|=)?v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(token);
      if (!match) return { ok: false, reason: `runtime.node inválido (${token})` };
      const target = {
        major: Number(match[2]),
        minor: match[3] === undefined ? 0 : Number(match[3]),
        patch: match[4] === undefined ? 0 : Number(match[4]),
      };
      const cmp = compareVersionTuple(current, target);
      const op = match[1] ?? "=";
      if (op === ">=" && cmp < 0) matches = false;
      else if (op === ">" && cmp <= 0) matches = false;
      else if (op === "<=" && cmp > 0) matches = false;
      else if (op === "<" && cmp >= 0) matches = false;
      else if (op === "=" && cmp !== 0) matches = false;
      if (!matches) break;
    }
    if (matches) return { ok: true, reason: null };
  }
  return {
    ok: false,
    reason: `Node ${currentRaw} não atende ao requisito ${requirement.trim()}`,
  };
}

function nodeSatisfiesMinimum(runtimeNode, currentRaw = process.versions.node) {
  return evaluateNodeRequirement(runtimeNode, currentRaw);
}

async function readLocalInstalledVersion({ repoRoot, run }) {
  const result = await run("git", ["-C", repoRoot, "tag", "--points-at", "HEAD"], { timeoutMs: 15_000 });
  if (!result || result.code !== 0 || result.timedOut === true) return { tag: null, parsed: null };
  let best = null;
  for (const line of String(result.stdout ?? "").split(/\r?\n/)) {
    const parsed = parseSemverTag(line.trim());
    if (!parsed) continue;
    if (!best || compareParsedVersions(parsed, best) > 0) best = parsed;
  }
  return best ? { tag: best.tag, parsed: best } : { tag: null, parsed: null };
}

async function verifyTrustedTag({ repoRoot, tag, remote, configUpdate, run }) {
  if (!SAFE_TAG_RE.test(tag)) return { ok: false, reason: "tag inválida" };
  if (!configUpdate.trustedTagSigners || configUpdate.trustedTagSigners.length === 0) {
    return {
      ok: false,
      reason: "nenhum signer de tag confiável configurado (update.trustedTagSigners); atualização bloqueada",
    };
  }
  const typeResult = await run("git", ["-C", repoRoot, "cat-file", "-t", `refs/tags/${tag}`], {
    timeoutMs: 15_000,
  });
  if (!typeResult || typeResult.code !== 0 || typeResult.timedOut === true) {
    return { ok: false, reason: `tag ${tag} não encontrada localmente após fetch` };
  }
  if (String(typeResult.stdout ?? "").trim() !== "tag") {
    return { ok: false, reason: `tag ${tag} não é uma tag anotada assinada (tag leve não é confiável)` };
  }
  const verifyResult = await run("git", ["-C", repoRoot, "verify-tag", "--raw", `refs/tags/${tag}`], {
    timeoutMs: 30_000,
  });
  if (!verifyResult || verifyResult.code !== 0 || verifyResult.timedOut === true) {
    return { ok: false, reason: `assinatura da tag ${tag} inválida ou não verificável` };
  }
  // A saída --raw do gpg tem linhas `[GNUPG:] VALIDSIG <assinatura> ... <primária>`.
  // O fingerprint confiável precisa bater com um desses campos (nunca com
  // texto livre da mensagem da tag).
  const verifyOutput = `${verifyResult.stdout ?? ""}\n${verifyResult.stderr ?? ""}`;
  const validFingerprints = new Set();
  for (const line of verifyOutput.split(/\r?\n/)) {
    const match = /\[GNUPG:\]\s+VALIDSIG\s+(\S+)(?:\s+.*?)?(?:\s+(\S+))?\s*$/.exec(line.trim());
    if (!match) continue;
    const fields = line.trim().split(/\s+/);
    const signatureFingerprint = normalizeFingerprint(fields[2]);
    const primaryFingerprint = normalizeFingerprint(fields[fields.length - 1]);
    if (FINGERPRINT_RE.test(signatureFingerprint)) validFingerprints.add(signatureFingerprint);
    if (FINGERPRINT_RE.test(primaryFingerprint)) validFingerprints.add(primaryFingerprint);
  }
  if (validFingerprints.size === 0) {
    return { ok: false, reason: `assinatura da tag ${tag} sem fingerprint verificável` };
  }
  const matched = configUpdate.trustedTagSigners.find((signer) => validFingerprints.has(signer));
  if (!matched) {
    return { ok: false, reason: `tag ${tag} assinada por signer não confiável` };
  }
  const tagObjectResult = await run("git", ["-C", repoRoot, "rev-parse", `refs/tags/${tag}`], {
    timeoutMs: 15_000,
  });
  const commitResult = await run("git", ["-C", repoRoot, "rev-parse", `refs/tags/${tag}^{commit}`], {
    timeoutMs: 15_000,
  });
  const tagObjectSha = String(tagObjectResult?.stdout ?? "").trim().toLowerCase();
  const commitSha = String(commitResult?.stdout ?? "").trim().toLowerCase();
  if (tagObjectResult?.code !== 0 || commitResult?.code !== 0 || !FULL_SHA_RE.test(tagObjectSha) || !FULL_SHA_RE.test(commitSha)) {
    return { ok: false, reason: `não foi possível resolver a tag ${tag} para commit completo` };
  }
  if (remote.tagObjectSha && remote.tagObjectSha !== tagObjectSha) {
    return { ok: false, reason: `objeto da tag ${tag} diverge do remoto` };
  }
  if (remote.commitSha && remote.commitSha !== commitSha) {
    return { ok: false, reason: `commit da tag ${tag} diverge do remoto` };
  }
  return { ok: true, reason: null, tagObjectSha, commitSha, signer: matched };
}

async function checkRelease({ repoRoot, config, stateDir, run, channelOverride = null } = {}) {
  const base = {
    checked: false,
    currentCommit: null,
    remoteCommit: null,
    commitsBehind: 0,
    updateAvailable: false,
    installedVersion: null,
    installedTag: null,
    availableVersion: null,
    availableTag: null,
    channel: "stable",
    summary: null,
    securityUpdate: false,
    requiresMigrations: false,
    compatibility: null,
    metadata: null,
    reason: null,
  };
  if (!repoRoot || typeof run !== "function") return { ...base, reason: "repositório/runner ausente" };

  let updateConfig;
  try {
    updateConfig = readUpdateConfig(config);
  } catch (error) {
    return { ...base, reason: error.message };
  }
  const channel = channelOverride ?? updateConfig.channel;
  if (channel !== "stable" && channel !== "candidate") {
    return { ...base, reason: "canal de atualização inválido" };
  }
  base.channel = channel;

  const headResult = await run("git", ["-C", repoRoot, "rev-parse", "HEAD"], { timeoutMs: 10_000 });
  const headCommit = String(headResult?.stdout ?? "").trim().toLowerCase();
  if (headResult?.code !== 0 || !FULL_SHA_RE.test(headCommit)) {
    return { ...base, reason: "não foi possível ler o HEAD local" };
  }
  base.currentCommit = headCommit;
  const installed = await readLocalInstalledVersion({ repoRoot, run });
  base.installedVersion = installed.parsed?.version ?? null;
  base.installedTag = installed.tag;
  base.currentVersion = installed.parsed ?? null;

  let state;
  try {
    state = readReleaseState(stateDir);
  } catch (error) {
    return { ...base, reason: error.message };
  }

  const remoteResult = await run("git", ["-C", repoRoot, "ls-remote", "--tags", "origin"], {
    timeoutMs: 30_000,
  });
  if (!remoteResult || remoteResult.code !== 0 || remoteResult.timedOut === true) {
    return { ...base, reason: "falha de rede ao consultar tags remotas" };
  }
  let remoteTags;
  try {
    remoteTags = parseLsRemoteTags(remoteResult.stdout);
  } catch (error) {
    return { ...base, reason: error.message };
  }

  // Tag já conhecida que mudou de objeto/commit = divergência detectada.
  for (const [tag, known] of Object.entries(state.knownTags)) {
    const remote = remoteTags.get(tag);
    if (!remote) continue;
    if (known.tagObjectSha && remote.tagObjectSha && known.tagObjectSha !== remote.tagObjectSha) {
      return { ...base, reason: `tag ${tag} foi modificada após identificação anterior` };
    }
    if (remote.commitSha && known.commitSha !== remote.commitSha) {
      return { ...base, reason: `tag ${tag} aponta para commit diferente do já conhecido` };
    }
  }

  const eligible = [];
  for (const [tag, remote] of remoteTags.entries()) {
    const parsed = parseSemverTag(tag);
    if (!parsed) continue;
    if (channel === "stable" && !parsed.stable) continue;
    eligible.push({ ...parsed, remote });
  }
  if (eligible.length === 0) {
    return { ...base, checked: true, reason: "nenhuma versão elegível nas tags remotas para o canal" };
  }
  eligible.sort((a, b) => compareParsedVersions(b, a));
  const candidate = eligible[0];

  const fetchResult = await run(
    "git",
    ["-C", repoRoot, "fetch", "--no-tags", "--force", "origin", `refs/tags/${candidate.tag}:refs/tags/${candidate.tag}`],
    { timeoutMs: 120_000 },
  );
  if (!fetchResult || fetchResult.code !== 0 || fetchResult.timedOut === true) {
    return { ...base, reason: "falha de rede ao buscar a tag candidata" };
  }

  const trust = await verifyTrustedTag({
    repoRoot,
    tag: candidate.tag,
    remote: candidate.remote,
    configUpdate: updateConfig,
    run,
  });
  if (!trust.ok) return { ...base, reason: trust.reason };
  const targetCommit = trust.commitSha;
  base.remoteCommit = targetCommit;
  base.availableVersion = candidate.version;
  base.availableTag = candidate.tag;

  // Detecta também mudança entre fetch e checagem de objeto local/remoto.
  const known = state.knownTags[candidate.tag];
  if (
    known &&
    (known.commitSha !== targetCommit ||
      (known.tagObjectSha && known.tagObjectSha !== trust.tagObjectSha))
  ) {
    return { ...base, reason: `tag ${candidate.tag} divergiu da identidade já conhecida` };
  }

  const metadataResult = await run(
    "git",
    ["-C", repoRoot, "show", `${targetCommit}:release-metadata.json`],
    { timeoutMs: 15_000 },
  );
  if (!metadataResult || metadataResult.code !== 0 || metadataResult.timedOut === true) {
    return { ...base, reason: `metadados de release ausentes/inválidos para ${candidate.tag}` };
  }
  let metadata;
  try {
    metadata = validateReleaseMetadata(JSON.parse(String(metadataResult.stdout ?? "").replace(/^\uFEFF/, "")), candidate);
  } catch (error) {
    return { ...base, reason: `metadados de release inválidos: ${error.message}` };
  }
  base.metadata = metadata;
  base.summary = metadata.description;
  base.securityUpdate = metadata.securityUpdate;
  base.requiresMigrations = metadata.requiresMigrations;
  base.specialInstructions = metadata.specialInstructions;
  base.rollbackLimitations = metadata.rollbackLimitations;

  // Ancestralidade: só fast-forward a partir do HEAD atual.
  if (targetCommit !== headCommit) {
    const ancestor = await run(
      "git",
      ["-C", repoRoot, "merge-base", "--is-ancestor", headCommit, targetCommit],
      { timeoutMs: 15_000 },
    );
    if (!ancestor || ancestor.code !== 0 || ancestor.timedOut === true) {
      return { ...base, reason: `versão ${candidate.tag} não é fast-forward do commit instalado` };
    }
  }

  // Compatibilidade de versão mínima/runtime.
  const compatReasons = [];
  if (metadata.minCompatibility) {
    const min = parseSemverVersion(metadata.minCompatibility);
    if (!min) {
      compatReasons.push("minCompatibility inválido");
    } else if (!installed.parsed) {
      if (metadata.minCompatibility !== "0.0.0") {
        compatReasons.push(`instalação sem versão SemVer exigida (mínimo ${metadata.minCompatibility})`);
      }
    } else if (compareParsedVersions(installed.parsed, min) < 0) {
      compatReasons.push(`versão instalada ${installed.parsed.version} abaixo de ${metadata.minCompatibility}`);
    }
  }
  const nodeCheck = nodeSatisfiesMinimum(metadata.runtime.node);
  if (!nodeCheck.ok) compatReasons.push(nodeCheck.reason);
  base.compatibility = {
    compatible: compatReasons.length === 0,
    minFromVersion: metadata.minCompatibility,
    node: metadata.runtime.node,
    reasons: compatReasons,
  };
  if (compatReasons.length > 0) {
    return { ...base, reason: `versão incompatível: ${compatReasons.join("; ")}` };
  }

  // Atualização/downgrade.
  if (installed.parsed) {
    const cmp = compareParsedVersions(candidate, installed.parsed);
    if (cmp < 0) return { ...base, reason: `downgrade não autorizado: instalada ${installed.parsed.version}, candidata ${candidate.version}` };
    if (cmp === 0 && targetCommit === headCommit) {
      return { ...base, checked: true, reason: null, updateAvailable: false };
    }
    if (cmp === 0 && targetCommit !== headCommit) {
      return { ...base, reason: `mesma versão ${candidate.version} aponta para commit diferente do instalado` };
    }
  } else if (targetCommit === headCommit) {
    return { ...base, checked: true, reason: null, updateAvailable: false };
  }

  let commitsBehind = 0;
  if (targetCommit !== headCommit) {
    const countResult = await run("git", ["-C", repoRoot, "rev-list", "--count", `${headCommit}..${targetCommit}`], {
      timeoutMs: 15_000,
    });
    if (countResult?.code === 0) commitsBehind = Number.parseInt(String(countResult.stdout ?? "").trim(), 10) || 0;
  }

  // Persiste tag conhecida somente depois de todas as verificações passarem.
  state.knownTags[candidate.tag] = {
    commitSha: targetCommit,
    tagObjectSha: trust.tagObjectSha,
    version: candidate.version,
  };
  try {
    writeReleaseState(stateDir, state);
  } catch (error) {
    return { ...base, reason: `não foi possível persistir estado de releases: ${error.message}` };
  }

  return {
    ...base,
    checked: true,
    updateAvailable: true,
    commitsBehind,
    trust: { verified: true, signer: trust.signer },
  };
}

module.exports = {
  parseSemverVersion,
  parseSemverTag,
  compareParsedVersions,
  readUpdateConfig,
  validateReleaseMetadata,
  parseLsRemoteTags,
  readReleaseState,
  writeReleaseState,
  stateFilePath,
  normalizeFingerprint,
  evaluateNodeRequirement,
  nodeSatisfiesMinimum,
  verifyTrustedTag,
  checkRelease,
};
