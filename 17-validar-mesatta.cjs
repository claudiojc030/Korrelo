#!/usr/bin/env node
"use strict";

/**
 * Validação pós-deploy do Mesatta, SOMENTE LEITURA.
 * Comprova: job manual do commit novo succeeded, log com build low-memory e
 * promoção blue-green concluída, container saudável com a imagem nova, nginx
 * apontando para a porta de produção, health direto/público 200, nenhum
 * container candidato/staging residual, fila/window ociosas e containers
 * protegidos não relacionados (ex.: Evolution/Mongo) inalterados.
 *
 * Uso: printf '%s\n%s\n%s\n' "$USER" "$PASS" "${TOTP:-}" | node 17-validar-mesatta.cjs [MESATTA_PATCH_SHA] [API_BASE]
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");

const [mesattaShaArg, apiBaseArg = ""] = process.argv.slice(2);
const mesattaSha = String(mesattaShaArg || process.env.MESATTA_PATCH_SHA || "7093235360308072183feded35f2d8c6527abac1").trim().toLowerCase();
if (!/^[a-f0-9]{40}$/.test(mesattaSha)) {
  console.error("uso: 17-validar-mesatta.cjs <MESATTA_PATCH_SHA_40> [API_BASE]");
  process.exit(2);
}
const rawInput = fs.readFileSync(0, "utf8").split(/\r?\n/);
const username = String(rawInput[0] || "").trim();
const password = String(rawInput[1] || "");
const twoFactorCode = String(rawInput[2] || "").trim();
if (!username || !password) {
  console.error("credenciais ausentes no stdin");
  process.exit(2);
}
const base = process.env.BASE || "";
if (!base) {
  console.error("BASE ausente (execute via 17-validar-mesatta.sh)");
  process.exit(2);
}
const info = JSON.parse(fs.readFileSync(path.join(base, "runtime-info.json"), "utf8"));
let installConfig = null;
try { installConfig = JSON.parse(fs.readFileSync(info.configPath, "utf8").replace(/^\uFEFF/, "")); } catch {}
function resolveApiBase() {
  if (apiBaseArg) return apiBaseArg.replace(/\/+$/, "");
  if (process.env.KORRELO_API_URL) return process.env.KORRELO_API_URL.replace(/\/+$/, "");
  try {
    if (installConfig && typeof installConfig.apiHealthUrl === "string") {
      const u = new URL(installConfig.apiHealthUrl);
      return `${u.protocol}//${u.host}`;
    }
  } catch {}
  return "http://127.0.0.1:3001";
}
const apiBase = resolveApiBase();
const failures = [];
const warnings = [];
const fail = (message) => failures.push(message);
const sh = (cmd, args, timeout = 15000) =>
  cp.spawnSync(cmd, args, { encoding: "utf8", timeout, maxBuffer: 8 * 1024 * 1024 });

async function request(token, method, pathName, body = null) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== null) headers["Content-Type"] = "application/json";
  const res = await fetch(`${apiBase}${pathName}`, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, ok: res.ok, json, text };
}

function queryProject() {
  const db = info.databasePath || process.env.DB_PATH;
  if (!db || !fs.existsSync(db)) throw new Error("SQLite do Core não resolvido");
  const projectId = String(process.env.MESATTA_PROJECT_ID || "").trim();
  const where = /^[a-zA-Z0-9_-]+$/.test(projectId)
    ? `id = '${projectId}'`
    : "lower(name) LIKE '%mesatta%' OR COALESCE(containerName,'') LIKE '%mesatta%'";
  const r = sh("sqlite3", [
    "-readonly", "-cmd", ".timeout 5000", "-separator", "|", db,
    `SELECT id, name, COALESCE(containerName,''), COALESCE(assignedPort,''), COALESCE(status,''), COALESCE(lastDeployStatus,''), COALESCE(currentImage,''), COALESCE(previousImage,''), COALESCE(customDomain,''), COALESCE(domainSslStatus,''), COALESCE(skipStagingTest,''), COALESCE(autoDeployEnabled,''), COALESCE(deployBranch,''), COALESCE(productionMemoryLimitMb,''), COALESCE(stagingMemoryLimitMb,''), COALESCE(memoryLimitMb,'') FROM Project WHERE ${where} ORDER BY name LIMIT 5;`,
  ], 15000);
  if (r.status !== 0) throw new Error(`sqlite3 falhou: ${String(r.stderr || r.error || "").slice(0, 200)}`);
  const rows = String(r.stdout || "").split(/\r?\n/).filter(Boolean).map((line) => {
    const [id, name, containerName, assignedPort, status, lastDeployStatus, currentImage, previousImage, customDomain, domainSslStatus, skipStagingTest, autoDeployEnabled, deployBranch, productionMemoryLimitMb, stagingMemoryLimitMb, memoryLimitMb] = line.split("|");
    return {
      id, name, containerName, assignedPort: Number(assignedPort) || null, status, lastDeployStatus,
      currentImage: currentImage || null, previousImage: previousImage || null, customDomain: customDomain || null,
      domainSslStatus, skipStagingTest: skipStagingTest === "1" || skipStagingTest === "true",
      autoDeployEnabled: autoDeployEnabled === "1" || autoDeployEnabled === "true", deployBranch,
      productionMemoryLimitMb, stagingMemoryLimitMb, memoryLimitMb,
    };
  });
  if (rows.length !== 1) throw new Error(`esperado exatamente 1 projeto Mesatta, encontrado ${rows.length}`);
  return rows[0];
}

function readEnviron(pid) {
  const map = new Map();
  for (const entry of fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq > 0) map.set(entry.slice(0, eq), entry.slice(eq + 1));
  }
  return map;
}

function normalizeImageId(value) {
  return String(value || "").trim().replace(/^sha256:/i, "").toLowerCase();
}

function dockerImageId(reference) {
  const r = sh("docker", ["image", "inspect", "--format", "{{.Id}}", reference], 20000);
  if (r.status !== 0) return null;
  return String(r.stdout || "").trim() || null;
}

async function main() {
  const project = queryProject();
  const repoRoot = info.repo || process.env.REPO;

  // Core continua no candidato, limpo, sem locks/drain.
  const head = String(sh("git", ["-C", repoRoot, "rev-parse", "HEAD"]).stdout || "").trim();
  const tree = String(sh("git", ["-C", repoRoot, "rev-parse", "HEAD^{tree}"]).stdout || "").trim();
  const status = String(sh("git", ["-C", repoRoot, "status", "--porcelain", "--untracked-files=no"]).stdout || "").trim();
  if (head !== process.env.CANDIDATE_SHA) fail(`Core HEAD ${head} != candidato ${process.env.CANDIDATE_SHA}`);
  if (tree !== process.env.CANDIDATE_TREE) fail(`Core tree ${tree} != candidato ${process.env.CANDIDATE_TREE}`);
  if (status) fail("checkout do Core com alterações rastreadas");
  if (fs.existsSync(info.drainPath)) fail(`drain presente: ${info.drainPath}`);
  for (const [label, p] of [["worker lock", info.workerLockPath], ["self-update lock", info.selfUpdateLockPath]]) {
    if (fs.existsSync(p)) fail(`${label} presente: ${p}`);
  }

  // Core precisa continuar em Auto+LowMemory+allowlist e Economy legado 1024/60.
  let pmList = [];
  try { pmList = JSON.parse(String(sh("pm2", ["jlist"], 20000).stdout || "[]")); } catch { fail("pm2 jlist ilegível"); }
  const appName = info.pm2AppName || "korrelo-api";
  const app = Array.isArray(pmList) ? pmList.find((p) => p && p.name === appName) : null;
  if (!app || !app.pid) fail(`processo PM2 ${appName} não encontrado`);
  let coreEnv = new Map();
  if (app && app.pid) {
    try { coreEnv = readEnviron(app.pid); } catch (e) { fail(`não foi possível ler /proc/${app.pid}/environ: ${e instanceof Error ? e.message : String(e)}`); }
  }
  if ((coreEnv.get("KORRELO_BUILD_AUTO") || "") !== "1") fail("KORRELO_BUILD_AUTO != 1 após o deploy");
  if ((coreEnv.get("KORRELO_BUILD_LOW_MEMORY") || "") !== "1") fail("KORRELO_BUILD_LOW_MEMORY != 1 após o deploy");
  if ((coreEnv.get("KORRELO_AUTO_BUILD_LOW_MEMORY_MB") || "") !== "1280") fail("KORRELO_AUTO_BUILD_LOW_MEMORY_MB != 1280 after deploy");
  if ((coreEnv.get("KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB") || "") !== "576") fail("KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB != 576 after deploy");
  if ((coreEnv.get("KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB") || "") !== "2") fail("KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB != 2 after deploy");
  if ((coreEnv.get("KORRELO_AUTO_BUILD_V8_POOL_SIZE") || "") !== "1") fail("KORRELO_AUTO_BUILD_V8_POOL_SIZE != 1 after deploy");
  if ((coreEnv.get("KORRELO_BUILDKIT_MEMORY_MB") || "") !== "1024" || (coreEnv.get("KORRELO_BUILDKIT_CPU_PERCENT") || "") !== "60") {
    fail("perfil legado Economy 1024/60 divergiu após o deploy");
  }
  if (coreEnv.get("KORRELO_BUILD_PROFILE") || coreEnv.get("KORRELO_BUILD_EXTENDED_AUTHORIZED")) fail("perfil explícito/Extended presente após o deploy");

  // Container de produção: imagem nova, running e healthy.
  let container = null;
  const insp = sh("docker", ["inspect", "--format", "{{json .}}", project.containerName || ""], 15000);
  if (insp.status !== 0) fail(`docker inspect falhou para ${project.containerName}`);
  else {
    try { container = JSON.parse(String(insp.stdout || "{}")); } catch { fail("docker inspect JSON inválido"); }
  }
  const expectedTag = `commit-${mesattaSha.slice(0, 12)}`;
  let uploadsInfo = null;
  if (container) {
    const state = container.State || {};
    const health = state.Health && state.Health.Status ? state.Health.Status : null;
    if (!state.Running || state.Status !== "running") fail(`container ${project.containerName} não está running (status=${state.Status || "?"})`);
    if (health && health !== "healthy") fail(`container ${project.containerName} health=${health} (esperado healthy)`);
    const containerEnv = Array.isArray(container.Config && container.Config.Env) ? container.Config.Env : [];
    if (!containerEnv.includes("KORRELO_DEPLOY_ENV=production")) {
      fail(`container ${project.containerName} sem KORRELO_DEPLOY_ENV=production (papel de producao ausente)`);
    }
    if (!health) warnings.push("container sem Healthcheck Docker reportado");
    const cfgImage = container.Config && container.Config.Image ? String(container.Config.Image) : "";
    const expectedPattern = new RegExp(`^${project.containerName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:${expectedTag}(?:-[a-f0-9]{12})?$`, "i");
    if (!expectedPattern.test(cfgImage)) fail(`container produz imagem ${cfgImage || "?"}; esperado ${project.containerName}:${expectedTag}...`);
    if (!project.currentImage || project.currentImage !== cfgImage) {
      fail(`Project.currentImage (${project.currentImage || "vazio"}) difere da imagem real do container (${cfgImage || "?"})`);
    }
    if (project.lastDeployStatus !== "succeeded") fail(`Project.lastDeployStatus=${project.lastDeployStatus} (esperado succeeded)`);
    const resolvedId = dockerImageId(cfgImage);
    if (!resolvedId || normalizeImageId(resolvedId) !== normalizeImageId(container.Image)) {
      fail("imagem do container não corresponde ao ID resolvido no Docker");
    }
    let previousOk = false;
    if (project.previousImage) {
      previousOk = Boolean(dockerImageId(project.previousImage));
      if (!previousOk) warnings.push(`imagem previousImage (${project.previousImage}) não encontrada no Docker`);
    }
    if (!previousOk) warnings.push("previousImage ausente/indisponível no Docker (rollback imediato dependia da imagem antiga; confira histórico)");
    const mounts = Array.isArray(container.Mounts) ? container.Mounts : [];
    const productionUploadsMount = mounts.find(
      (m) => m && m.Destination === "/app/uploads" && m.Type === "volume" && typeof m.Name === "string" && m.Name,
    );
    const publicUploadsMount = mounts.find(
      (m) => m && m.Destination === "/app/public/uploads" && m.Type === "volume" && typeof m.Name === "string" && m.Name,
    );
    const directPublicSameVolume = Boolean(
      productionUploadsMount && publicUploadsMount && publicUploadsMount.Name === productionUploadsMount.Name,
    );
    const uploadProbe = sh("docker", [
      "exec", project.containerName, "sh", "-c",
      "if [ -L /app/public/uploads ]; then echo uploads_kind=symlink; echo uploads_target=$(readlink -f /app/public/uploads); " +
        "elif [ -d /app/public/uploads ]; then echo uploads_kind=directory; else echo uploads_kind=other; fi; " +
        "test -w /app/uploads && echo volume_writable=yes || echo volume_writable=no; " +
        "test -w /app/public/uploads && echo public_writable=yes || echo public_writable=no",
    ], 10000);
    const probe = {};
    if (uploadProbe.status === 0) {
      for (const line of String(uploadProbe.stdout || "").split(/\r?\n/)) {
        const idx = line.indexOf("=");
        if (idx > 0) probe[line.slice(0, idx)] = line.slice(idx + 1).trim();
      }
    }
    let uploadsCount = null;
    const cnt = sh("docker", ["exec", project.containerName, "sh", "-c", "find /app/public/uploads -type f 2>/dev/null | wc -l"], 10000);
    if (cnt.status === 0) {
      const n = Number.parseInt(String(cnt.stdout || "").trim(), 10);
      if (Number.isFinite(n)) uploadsCount = n;
    }
    const uploadsPersistent = Boolean(
      productionUploadsMount &&
        (directPublicSameVolume ||
          (probe.uploads_kind === "symlink" &&
            probe.uploads_target === "/app/uploads" &&
            probe.volume_writable === "yes" &&
            probe.public_writable === "yes")),
    );
    uploadsInfo = {
      productionVolumeName: productionUploadsMount ? productionUploadsMount.Name : null,
      directPublicSameVolume,
      state: probe.uploads_kind || "unknown",
      target: probe.uploads_target || null,
      volumeWritable: probe.volume_writable === "yes",
      publicWritable: probe.public_writable === "yes",
      persistent: uploadsPersistent,
      files: uploadsCount,
    };
    if (!uploadsPersistent) {
      fail(
        `uploads do container novo não estão persistentes em /app/uploads (state=${uploadsInfo.state}, target=${uploadsInfo.target || "?"})`,
      );
    }
  }

  // Containers residuais e nginx direto.
  const ps = sh("docker", ["ps", "-a", "--format", "{{.Names}}"], 15000);
  if (ps.status !== 0) fail("docker ps -a falhou");
  else {
    const names = String(ps.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (const leftover of [`${project.containerName || ""}-candidate`, `${project.containerName || ""}-staging`]) {
      if (project.containerName && names.includes(leftover)) fail(`container residual encontrado: ${leftover}`);
    }
  }
  if (project.customDomain && project.assignedPort) {
    const sitesDir = coreEnv.get("NGINX_SITES_DIR") || "/etc/nginx/korrelo-sites";
    const siteFile = path.join(sitesDir, `${project.customDomain}.conf`);
    try {
      const site = fs.readFileSync(siteFile, "utf8");
      const expected = `proxy_pass http://127.0.0.1:${project.assignedPort};`;
      if (!site.includes(expected)) fail(`site nginx ${siteFile} não contém "${expected}"`);
      if (site.includes("-candidate")) fail(`site nginx ${siteFile} contém referência residual a candidato`);
    } catch (e) {
      fail(`site nginx não legível (${siteFile}): ${e instanceof Error ? e.message : String(e)}`);
    }
    for (const [label, url, opts] of [
      ["direto", `http://127.0.0.1:${project.assignedPort}/health/ready`, undefined],
      ["público", `https://${project.customDomain}/health/ready`, { redirect: "manual" }],
    ]) {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(10000), ...(opts || {}) });
        if (r.status !== 200) fail(`health ${label} ${url} retornou HTTP ${r.status}`);
      } catch (e) { fail(`health ${label} ${url} falhou: ${e instanceof Error ? e.message : String(e)}`); }
    }
  }

  // Containers protegidos não relacionados à produção do Mesatta devem estar idênticos ao snapshot inicial.
  let protectedContainers = null;
  const captureScript = path.join(base, "capture-containers.cjs");
  const beforePath = path.join(base, "containers-before.json");
  if (fs.existsSync(captureScript) && fs.existsSync(beforePath)) {
    const outNow = path.join(base, "containers-after-mesatta.json");
    const legacyPath = fs.existsSync(path.join(base, "config-backup", "rollout.config.legacy.json"))
      ? path.join(base, "config-backup", "rollout.config.legacy.json")
      : (info.legacyPath || path.join(repoRoot, "apps/api/scripts/rollout/rollout.config.json"));
    const cap = sh("node", [captureScript, info.configPath, legacyPath, outNow], 30000);
    if (cap.status !== 0) fail("captura de containers pós-Mesatta falhou");
    else {
      try {
        const before = JSON.parse(fs.readFileSync(beforePath, "utf8"));
        const after = JSON.parse(fs.readFileSync(outNow, "utf8"));
        const ignored = new Set([project.containerName, `${project.containerName}-candidate`, `${project.containerName}-staging`]);
        const changed = [];
        for (const [name, beforeState] of Object.entries(before.containers || {})) {
          if (ignored.has(name)) continue;
          const afterState = (after.containers || {})[name];
          if (!afterState || JSON.stringify(afterState) !== JSON.stringify(beforeState)) changed.push(name);
        }
        const evolution = Object.keys(before.containers || {}).filter((n) => /evolution/i.test(n));
        if (evolution.length === 0) warnings.push("nenhum container Evolution no snapshot inicial para comparação");
        protectedContainers = { compared: Object.keys(before.containers || {}).filter((n) => !ignored.has(n)).length, changed, evolution };
        if (changed.length > 0) fail(`containers protegidos não relacionados mudaram após o deploy: ${changed.join(", ")}`);
      } catch (e) { fail(`comparação de containers protegidos falhou: ${e instanceof Error ? e.message : String(e)}`); }
    }
  } else {
    warnings.push("snapshot inicial capture-containers/containers-before ausente; comparação de protegidos não executada");
  }

  // API: janela/fila, job mais recente do commit novo e DeployRecord (log
  // técnico real de build/promoção; DeployJob.log fica vazio neste desenho).
  let latestJob = null;
  let latestRecord = null;
  let jobSummary = null;
  let recordSummary = null;
  let windowState = null;
  const login = await request(null, "POST", "/auth/login", {
    username, password, ...(twoFactorCode ? { twoFactorCode } : {}),
  });
  if (!login.ok) fail(`login no Core falhou (HTTP ${login.status})`);
  else if (login.json?.requiresTwoFactor === true) fail("o admin exige 2FA; execute novamente informando o código TOTP (ou backup code) no terceiro prompt");
  else {
    const token = login.json?.accessToken || login.json?.token;
    if (!token) fail("login sem accessToken");
    else {
      const win = await request(token, "GET", "/deploy-jobs/build-window");
      if (!win.ok) fail(`GET build-window falhou (HTTP ${win.status})`);
      else {
        windowState = { active: win.json?.active === true, state: win.json?.snapshot?.state ?? null };
        if (win.json?.active !== false) fail("janela exclusiva ativa após o deploy");
      }
      const list = await request(token, "GET", `/deploy-jobs?limit=100&projectId=${encodeURIComponent(project.id)}`);
      if (!list.ok) fail(`GET deploy-jobs falhou (HTTP ${list.status})`);
      else {
        const jobs = Array.isArray(list.json) ? list.json : [];
        const candidates = jobs
          .filter((j) => j && j.projectId === project.id && j.trigger === "manual" && j.commitSha === mesattaSha)
          .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
        latestJob = candidates[0] || null;
        if (!latestJob) {
          fail(`nenhum job manual encontrado para o commit ${mesattaSha}`);
        } else {
          if (latestJob.status !== "succeeded") fail(`último job do commit está ${latestJob.status} (${latestJob.errorMessage || latestJob.stage || "sem erro"})`);
          if (latestJob.rollbackAttempted === true || latestJob.rollbackSucceeded === true) {
            fail(`último job registra rollback (attempted=${latestJob.rollbackAttempted}, succeeded=${latestJob.rollbackSucceeded})`);
          }
          if (latestJob.candidateImage && project.currentImage && latestJob.candidateImage !== project.currentImage) {
            warnings.push(`candidateImage do job (${latestJob.candidateImage}) difere de currentImage (${project.currentImage})`);
          }
          jobSummary = {
            id: latestJob.id, trigger: latestJob.trigger, commitSha: latestJob.commitSha,
            status: latestJob.status, stage: latestJob.stage, errorMessage: latestJob.errorMessage,
            rollbackAttempted: latestJob.rollbackAttempted === true,
            rollbackSucceeded: latestJob.rollbackSucceeded === true,
            previousImage: latestJob.previousImage || null, candidateImage: latestJob.candidateImage || null,
            buildDurationMs: latestJob.buildDurationMs ?? null, deployDurationMs: latestJob.deployDurationMs ?? null,
            createdAt: latestJob.createdAt, startedAt: latestJob.startedAt, finishedAt: latestJob.finishedAt,
            runtime: latestJob.runtime ?? null,
          };
        }
      }

      const recordsRes = await request(token, "GET", `/projects/${encodeURIComponent(project.id)}/deploys`);
      if (!recordsRes.ok) fail(`GET deploys falhou (HTTP ${recordsRes.status})`);
      else {
        const records = Array.isArray(recordsRes.json) ? recordsRes.json : [];
        const shortSha = mesattaSha.slice(0, 7);
        const candidates = records
          .filter((r) => r && r.triggeredBy === "manual" && String(r.commitHash || "").toLowerCase() === shortSha)
          .sort((a, b) => String(b.startedAt || "").localeCompare(String(a.startedAt || "")));
        latestRecord = candidates[0] || null;
        if (!latestRecord) {
          fail(`nenhum DeployRecord manual encontrado para o commit ${shortSha}`);
        } else {
          const log = String(latestRecord.log || "");
          if (latestRecord.status !== "success") fail(`DeployRecord mais recente está ${latestRecord.status} (${latestRecord.errorMessage || "sem erro"})`);
          if (!/(low-memory|baixa mem[oó]ria)/i.test(log)) fail("log do DeployRecord não evidencia build Low Memory");
          if (!/promo[cç][aã]o blue-green conclu[ií]da sem downtime/i.test(log)) {
            fail("log do DeployRecord não evidencia 'promoção blue-green concluída sem downtime'");
          }
          if (!/\[build-plan\][^\n]*builder=1280MB/i.test(log)) {
            fail("log do DeployRecord nǜo evidencia build-plan com builder=1280MB");
          }
          if (!/"memoryMb":1280/.test(log)) {
            fail("log do DeployRecord nǜo evidencia telemetria do builder com memoryMb=1280");
          }
          if (!/\[build-stage\] name=compile\b/.test(log) || !/\[build-stage\] name=typecheck\b/.test(log) || !/\[build-stage\] name=image\b/.test(log)) {
            fail("log do DeployRecord não evidencia as etapas cacheáveis [build-stage] (compile/typecheck/image)");
          }
          const imageMatches = log.match(/commit-[a-f0-9]{12}-[a-f0-9]{12}/i);
          recordSummary = {
            id: latestRecord.id, triggeredBy: latestRecord.triggeredBy, commitHash: latestRecord.commitHash,
            status: latestRecord.status, errorMessage: latestRecord.errorMessage || null,
            imageTagSeenInLog: imageMatches ? imageMatches[0] : null,
            startedAt: latestRecord.startedAt, finishedAt: latestRecord.finishedAt,
            logTail: log.slice(-3000),
          };
        }
      }
      const stats = await request(token, "GET", "/deploy-jobs/stats");
      if (!stats.ok) warnings.push(`GET deploy-jobs/stats falhou (HTTP ${stats.status})`);
    }
  }

  const result = {
    ok: failures.length === 0,
    checkedAt: new Date().toISOString(),
    mode: "post-deploy",
    project: {
      id: project.id, name: project.name, containerName: project.containerName,
      assignedPort: project.assignedPort, customDomain: project.customDomain,
      status: project.status, lastDeployStatus: project.lastDeployStatus,
      currentImage: project.currentImage, previousImage: project.previousImage,
    },
    core: {
      head, tree, candidate: process.env.CANDIDATE_SHA,
      auto: coreEnv.get("KORRELO_BUILD_AUTO") || null,
      lowMemory: coreEnv.get("KORRELO_BUILD_LOW_MEMORY") || null,
      lowMemoryMb: coreEnv.get("KORRELO_AUTO_BUILD_LOW_MEMORY_MB") || null,
      lowMemoryHeapMb: coreEnv.get("KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB") || null,
      lowMemorySemiSpaceMb: coreEnv.get("KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB") || null,
      v8PoolSize: coreEnv.get("KORRELO_AUTO_BUILD_V8_POOL_SIZE") || null,
      profile: coreEnv.get("KORRELO_BUILD_PROFILE") || "absent",
    },
    mesattaCommit: mesattaSha,
    container: container ? {
      id: container.Id || null, running: container.State?.Running, status: container.State?.Status,
      health: container.State?.Health?.Status ?? null, image: container.Config?.Image || null,
      uploads: uploadsInfo,
    } : null,
    window: windowState,
    job: jobSummary,
    deployRecord: recordSummary,
    protectedContainers,
    failures,
    warnings: [...new Set(warnings)],
  };
  const outPath = path.join(base, "post-mesatta-validation.json");
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
  try { fs.chmodSync(outPath, 0o600); } catch {}
  console.log(JSON.stringify(result, null, 2));
  if (failures.length) process.exit(1);
  console.log("VALIDACAO_MESATTA_OK");
}

main().catch((error) => {
  console.error("ERRO validação Mesatta:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
