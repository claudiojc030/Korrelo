#!/usr/bin/env node
"use strict";

/**
 * Preflight final, SOMENTE LEITURA, antes do deploy do Mesatta pelo painel.
 * Valida credenciais/ambiente do Core, capacidades blue-green, container/imagem
 * atual, nginx, fila, build-window, branch remota e a prévia real de deploy.
 *
 * Uso: printf '%s\n%s\n%s\n' "$USER" "$PASS" "${TOTP:-}" | node 15-preflight-mesatta.cjs <MESATTA_PATCH_SHA> [API_BASE]
 *
 * MESATTA_REMOTE_PENDING=1: permite validar tudo ANTES do push do branch do
 * Mesatta (a checagem remota divergente vira aviso e o sucesso imprime
 * PREFLIGHT_MESATTA_LOCAL_OK). Depois do push, rodar SEM esse modo e exigir
 * PREFLIGHT_MESATTA_OK.
 */

const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");

const [mesattaShaArg, apiBaseArg = ""] = process.argv.slice(2);
const mesattaSha = String(mesattaShaArg || "").trim().toLowerCase();
if (!/^[a-f0-9]{40}$/.test(mesattaSha)) {
  console.error("uso: 15-preflight-mesatta.cjs <MESATTA_PATCH_SHA_40> [API_BASE]");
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
const remotePending = /^(1|true|yes)$/i.test(String(process.env.MESATTA_REMOTE_PENDING || "").trim());
const base = process.env.BASE || "";
if (!base) {
  console.error("BASE ausente (execute via 15-preflight-mesatta.sh)");
  process.exit(2);
}
const info = JSON.parse(fs.readFileSync(path.join(base, "runtime-info.json"), "utf8"));
const configPath = info.configPath;
let installConfig = null;
try { installConfig = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, "")); } catch {}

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
  cp.spawnSync(cmd, args, { encoding: "utf8", timeout, maxBuffer: 4 * 1024 * 1024 });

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

function readEnviron(pid) {
  const map = new Map();
  for (const entry of fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq > 0) map.set(entry.slice(0, eq), entry.slice(eq + 1));
  }
  return map;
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

function normalizeImageId(value) {
  return String(value || "").trim().replace(/^sha256:/i, "").toLowerCase();
}

function parseImageReference(raw) {
  const value = String(raw || "").trim();
  if (!value || value.startsWith("sha256:") || value.includes("@")) return null;
  const slash = value.lastIndexOf("/");
  const colon = value.lastIndexOf(":");
  if (colon <= slash) return null;
  const name = value.slice(0, colon);
  const tag = value.slice(colon + 1);
  if (!name || !tag) return null;
  return { name, tag };
}

function dockerImageId(reference) {
  const r = sh("docker", ["image", "inspect", "--format", "{{.Id}}", reference], 20000);
  if (r.status !== 0) return null;
  const id = String(r.stdout || "").trim();
  return id || null;
}

async function main() {
  const project = queryProject();

  // 1) Código do Core atualizado e limpo.
  const repoRoot = info.repo || process.env.REPO;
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

  const composeBuilderSource = String(sh("git", ["-C", repoRoot, "show", "HEAD:apps/api/src/modules/projects/infrastructure/docker-compose-file-builder.ts"], 15000).stdout || "");
  if (!composeBuilderSource.includes("CANDIDATE_DEPLOY_ENV_VALUE") || !composeBuilderSource.includes("PRODUCTION_DEPLOY_ENV_VALUE")) {
    fail("Core sem injecao de KORRELO_DEPLOY_ENV por papel (production/candidate) no compose");
  }
  // 2) Processo PM2 do Core: perfil/ambiente efetivo.
  let pmList = [];
  try { pmList = JSON.parse(String(sh("pm2", ["jlist"], 20000).stdout || "[]")); } catch { fail("pm2 jlist ilegível"); }
  const appName = info.pm2AppName || "korrelo-api";
  const app = Array.isArray(pmList) ? pmList.find((p) => p && p.name === appName) : null;
  if (!app || !app.pid) fail(`processo PM2 ${appName} não encontrado`);
  let coreEnv = new Map();
  if (app && app.pid) {
    try {
      if (app.pm2_env && app.pm2_env.status && app.pm2_env.status !== "online") fail(`PM2 ${appName} não está online`);
      coreEnv = readEnviron(app.pid);
    } catch (e) { fail(`não foi possível ler /proc/${app.pid}/environ: ${e instanceof Error ? e.message : String(e)}`); }
  }
  const profile = coreEnv.get("KORRELO_BUILD_PROFILE") || "";
  const extAuth = coreEnv.get("KORRELO_BUILD_EXTENDED_AUTHORIZED") || "";
  if (profile) fail(`KORRELO_BUILD_PROFILE presente (${profile})`);
  if (extAuth) fail("KORRELO_BUILD_EXTENDED_AUTHORIZED presente");
  if ((coreEnv.get("KORRELO_BUILDKIT_MEMORY_MB") || "") !== "1024") fail("KORRELO_BUILDKIT_MEMORY_MB != 1024");
  if ((coreEnv.get("KORRELO_BUILDKIT_CPU_PERCENT") || "") !== "60") fail("KORRELO_BUILDKIT_CPU_PERCENT != 60");
  if ((coreEnv.get("KORRELO_BUILD_AUTO") || "") !== "1") fail("KORRELO_BUILD_AUTO != 1");
  if ((coreEnv.get("KORRELO_BUILD_LOW_MEMORY") || "") !== "1") fail("KORRELO_BUILD_LOW_MEMORY != 1");
  if ((coreEnv.get("KORRELO_AUTO_BUILD_LOW_MEMORY_MB") || "") !== "1280") fail("KORRELO_AUTO_BUILD_LOW_MEMORY_MB != 1280");
  if ((coreEnv.get("KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB") || "") !== "576") fail("KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB != 576");
  if ((coreEnv.get("KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB") || "") !== "2") fail("KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB != 2");
  if ((coreEnv.get("KORRELO_AUTO_BUILD_V8_POOL_SIZE") || "") !== "1") fail("KORRELO_AUTO_BUILD_V8_POOL_SIZE != 1");
  const allowlist = String(coreEnv.get("KORRELO_SEQUENTIAL_PROJECTS") || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!allowlist.includes(project.id)) fail("KORRELO_SEQUENTIAL_PROJECTS não contém o projectId do Mesatta");
  if (coreEnv.has("KORRELO_SEQUENTIAL_BUILD")) fail("KORRELO_SEQUENTIAL_BUILD presente (deve usar allowlist por projeto)");
  if (coreEnv.has("KORRELO_BUILD_ADMISSION_DISABLED")) fail("KORRELO_BUILD_ADMISSION_DISABLED presente");

  // 3) Projeto/capacidades blue-green.
  if (!project.customDomain) fail("projeto Mesatta sem customDomain (blue-green não seria ativado)");
  if (project.skipStagingTest) fail("skipStagingTest=true (blue-green exige staging)");
  if (project.autoDeployEnabled) fail("autoDeployEnabled=true; desative no painel antes de publicar o branch/deploy manual");
  if (!project.containerName || !project.assignedPort) fail("containerName/assignedPort ausentes no projeto");
  if (project.lastDeployStatus === "indeterminate") fail("projeto está em lastDeployStatus=indeterminate; reconciliar antes");
  if (!project.deployBranch) fail("deployBranch não configurada");
  if (project.status !== "running") warnings.push(`Project.status=${project.status} (esperado running; container real será conferido)`);

  // 4) Container de produção: running, healthy, referência/imagem comprováveis
  // (mesma identidade exigida por inspectProductionContainer/resolvePromotionRecoveryTarget).
  let container = null;
  const insp = sh("docker", ["inspect", "--format", "{{json .}}", project.containerName || ""], 15000);
  if (insp.status !== 0) fail(`docker inspect falhou para ${project.containerName}`);
  else {
    try { container = JSON.parse(String(insp.stdout || "{}")); } catch { fail("docker inspect JSON inválido"); }
  }
  let imageCheck = null;
  let uploadsInfo = null;
  if (container) {
    const state = container.State || {};
    const health = state.Health && state.Health.Status ? state.Health.Status : null;
    if (!state.Running || state.Status !== "running") fail(`container ${project.containerName} não está running (status=${state.Status || "?"})`);
    if (health && health !== "healthy") fail(`container ${project.containerName} health=${health} (esperado healthy)`);
    if (!health) warnings.push(`container ${project.containerName} sem Healthcheck Docker reportado (esperado healthy)`);

    const cfgImage = container.Config && container.Config.Image ? String(container.Config.Image) : "";
    const parsed = parseImageReference(cfgImage);
    const slug = project.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
    const expectedImageName = `korrelo-${slug || "project"}-${project.id.slice(0, 8)}`;
    const parsedId = dockerImageId(cfgImage);
    const containerImageId = container.Image ? String(container.Image) : "";
    imageCheck = {
      reference: cfgImage || null,
      parsed: parsed || null,
      resolvedId: parsedId,
      containerImageId: containerImageId || null,
      projectCurrentImage: project.currentImage,
    };
    if (!parsed) fail(`imagem em execução (${cfgImage || "ausente"}) não é referência repositório:tag`);
    else {
      if (parsed.name !== expectedImageName) fail(`imagem em execução (${cfgImage}) não pertence ao repositório do projeto (${expectedImageName})`);
      if (parsed.tag.toLowerCase() === "latest") fail(`imagem em execução (${cfgImage}) usa tag latest (rollback exige tag versionada)`);
    }
    if (!parsedId) fail(`não foi possível resolver a imagem em execução (${cfgImage || "?"}) com docker image inspect`);
    else if (!normalizeImageId(parsedId) || normalizeImageId(parsedId) !== normalizeImageId(containerImageId)) {
      fail(`imagem em execução (${cfgImage}) não corresponde ao ID da imagem do container`);
    }
    if (project.currentImage) {
      if (!dockerImageId(project.currentImage)) {
        fail(`currentImage do Core (${project.currentImage}) não existe no Docker; sem rollback confiável`);
      } else if (project.currentImage !== cfgImage) {
        warnings.push(`currentImage do Core (${project.currentImage}) diverge da imagem real (${cfgImage}); o Core reconcilia/adoção antes de promover`);
      }
    } else {
      warnings.push("currentImage do Core está vazio; o Core adotará a imagem versionada do container real antes de promover (exige identidade comprovada)");
    }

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
    const uploadProbeValues = {};
    if (uploadProbe.status === 0) {
      for (const line of String(uploadProbe.stdout || "").split(/\r?\n/)) {
        const idx = line.indexOf("=");
        if (idx > 0) uploadProbeValues[line.slice(0, idx)] = line.slice(idx + 1).trim();
      }
    }
    let currentUploadFiles = null;
    const cnt = sh("docker", [
      "exec", project.containerName, "sh", "-c",
      "find /app/public/uploads -type f 2>/dev/null | wc -l",
    ], 10000);
    if (cnt.status === 0) {
      const parsedCount = Number.parseInt(String(cnt.stdout || "").trim(), 10);
      if (Number.isFinite(parsedCount)) currentUploadFiles = parsedCount;
    }
    const persistentUploads = Boolean(
      productionUploadsMount &&
        (directPublicSameVolume ||
          (uploadProbeValues.uploads_kind === "symlink" &&
            uploadProbeValues.uploads_target === "/app/uploads" &&
            uploadProbeValues.volume_writable === "yes" &&
            uploadProbeValues.public_writable === "yes")),
    );
    uploadsInfo = {
      productionVolumeName: productionUploadsMount ? productionUploadsMount.Name : null,
      directPublicSameVolume,
      publicUploadsState: uploadProbeValues.uploads_kind || "unknown",
      publicUploadsTarget: uploadProbeValues.uploads_target || null,
      volumeWritable: uploadProbeValues.volume_writable === "yes",
      publicWritable: uploadProbeValues.public_writable === "yes",
      persistent: persistentUploads,
      currentContainerFiles: currentUploadFiles,
      note: "uploads persistentes no volume /app/uploads via symlink /app/public/uploads -> /app/uploads; staging usa volume próprio (uploads-staging-data).",
    };
    if (!persistentUploads) {
      fail(
        `uploads do container atual não estão persistentes no volume /app/uploads (state=${uploadsInfo.publicUploadsState}, target=${uploadsInfo.publicUploadsTarget || "?"}). NÃO repetir a migração 06 (já concluída); investigue o volume atual antes do deploy.`,
      );
    }
  }

  // 5) Sem containers residuais de staging/candidato do projeto.
  const ps = sh("docker", ["ps", "-a", "--format", "{{.Names}}"], 15000);
  if (ps.status !== 0) fail("docker ps -a falhou ao procurar containers residuais");
  else {
    const names = String(ps.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (const leftover of [`${project.containerName || ""}-candidate`, `${project.containerName || ""}-staging`]) {
      if (project.containerName && names.includes(leftover)) fail(`container residual encontrado: ${leftover}; limpar pelo procedimento antes do deploy`);
    }
  }

  // 6) Nginx e health local/público atuais.
  if (project.customDomain && project.assignedPort) {
    const sitesDir = coreEnv.get("NGINX_SITES_DIR") || "/etc/nginx/korrelo-sites";
    const siteFile = path.join(sitesDir, `${project.customDomain}.conf`);
    try {
      const site = fs.readFileSync(siteFile, "utf8");
      const expected = `proxy_pass http://127.0.0.1:${project.assignedPort};`;
      if (!site.includes(expected)) fail(`site nginx ${siteFile} não contém "${expected}"`);
    } catch (e) {
      fail(`site nginx não legível (${siteFile}): ${e instanceof Error ? e.message : String(e)}`);
    }
    const directUrl = `http://127.0.0.1:${project.assignedPort}/health/ready`;
    try {
      const r = await fetch(directUrl, { signal: AbortSignal.timeout(10000) });
      if (r.status !== 200) fail(`health direto ${directUrl} retornou HTTP ${r.status}`);
    } catch (e) { fail(`health direto ${directUrl} falhou: ${e instanceof Error ? e.message : String(e)}`); }
    const publicUrl = `https://${project.customDomain}/health/ready`;
    try {
      const r = await fetch(publicUrl, { signal: AbortSignal.timeout(10000), redirect: "manual" });
      if (r.status !== 200) fail(`health público ${publicUrl} retornou HTTP ${r.status}`);
    } catch (e) { fail(`health público ${publicUrl} falhou: ${e instanceof Error ? e.message : String(e)}`); }
  }

  // 7) Fila do Core deve estar ociosa.
  if (info.databasePath && fs.existsSync(info.databasePath)) {
    const q = sh("sqlite3", ["-readonly", "-cmd", ".timeout 5000", info.databasePath, "SELECT COUNT(*) FROM DeployJob WHERE status IN ('queued','running');"], 10000);
    const active = String(q.stdout || "").trim();
    if (q.status !== 0 || active !== "0") fail(`fila do Core não está ociosa (queued/running=${active || "erro"})`);
  } else fail("SQLite do Core indisponível para conferir fila");

  // 8) API: login, janela exclusiva, branch remota e prévia real de deploy.
  let remoteInfo = null;
  let remotePendingAccepted = false;
  let previewSummary = null;
  const login = await request(null, "POST", "/auth/login", {
    username,
    password,
    ...(twoFactorCode ? { twoFactorCode } : {}),
  });
  if (!login.ok) {
    fail(`login no Core falhou (HTTP ${login.status})`);
  } else if (login.json?.requiresTwoFactor === true) {
    fail("o admin exige 2FA; execute novamente informando o código TOTP (ou backup code) no terceiro prompt");
  } else {
    const token = login.json?.accessToken || login.json?.token;
    if (!token) fail("login sem accessToken");
    else {
      const win = await request(token, "GET", "/deploy-jobs/build-window");
      if (win.status === 404) fail("endpoint build-window ausente no Core atualizado");
      else if (!win.ok) fail(`GET build-window falhou (HTTP ${win.status})`);
      else if (win.json?.active !== false) fail("janela exclusiva de Build Only ainda ativa; encerre antes do deploy");
      else if (win.json?.snapshot !== null && win.json?.snapshot !== undefined) warnings.push("snapshot de janela não nulo");

      const remote = await request(token, "GET", `/projects/${encodeURIComponent(project.id)}/deploy-commit`);
      remoteInfo = { ok: remote.ok, status: remote.status, branch: remote.json?.branch || project.deployBranch, commitSha: remote.json?.commitSha || null };
      if (!remote.ok) fail(`GET deploy-commit falhou (HTTP ${remote.status})`);
      else if (String(remote.json?.commitSha || "").toLowerCase() !== mesattaSha) {
        const message = `HEAD remoto da branch de deploy (${remote.json?.branch || project.deployBranch}=${remote.json?.commitSha || "?"}) não é o commit do patch Mesatta (${mesattaSha})`;
        if (remotePending) {
          warnings.push(`${message}; MESATTA_REMOTE_PENDING=1: push ainda pendente — reexecute o preflight sem esse modo após o push`);
          remotePendingAccepted = true;
        } else {
          fail(`${message}; faça o push fast-forward antes`);
        }
      }

      const preview = await request(token, "GET", `/projects/${encodeURIComponent(project.id)}/deploy-dry-run?commit=${mesattaSha}`);
      if (!preview.ok) fail(`GET deploy-dry-run falhou (HTTP ${preview.status}): ${preview.json?.message || preview.text?.slice(0, 200) || ""}`);
      else {
        const body = preview.json || {};
        const sd = body.smartDeploy || {};
        const bp = body.buildPlan;
        if (body.dryRun !== true) fail("prévia não retornou dryRun=true");
        if (sd.mode !== "sequential" || sd.strategy !== "sequential") fail(`smartDeploy.mode/strategy=${sd.mode}/${sd.strategy} (esperado sequential/sequential)`);
        if (sd.flagEnabled !== true) fail("smartDeploy.flagEnabled != true");
        if (sd.projectAuthorized !== true) fail("smartDeploy.projectAuthorized != true");
        if (sd.commitPinned !== true) fail("smartDeploy.commitPinned != true");
        if (sd.isolation?.sequentialAllowed !== true) fail("smartDeploy.isolation.sequentialAllowed != true");
        if (Array.isArray(sd.waitReasons) && sd.waitReasons.length > 0) {
          warnings.push(`prévia legada smartDeploy.waitReasons (inclui reserva de staging do fluxo antigo): ${sd.waitReasons.join("; ")}`);
        }
        if (!bp || typeof bp !== "object") {
          fail("buildPlan ausente na prévia");
        } else {
          if (bp.mode !== "auto") fail(`buildPlan.mode=${bp.mode} (esperado auto)`);
          if (bp.auto !== true) fail("buildPlan.auto != true");
          if (bp.lowMemory !== true) fail("buildPlan.lowMemory != true (modo Low Memory não selecionado)");
          if (bp.optimization !== "low-memory") fail(`buildPlan.optimization=${bp.optimization} (esperado low-memory)`);
          if (bp.memoryMb !== 1280) fail(`buildPlan.memoryMb=${bp.memoryMb} (esperado 1280)`);
          if (bp.cpuPercent !== 60) fail(`buildPlan.cpuPercent=${bp.cpuPercent} (esperado 60)`);
          if (bp.nodeHeapMb !== 576) fail(`buildPlan.nodeHeapMb=${bp.nodeHeapMb} (esperado 576)`);
          if (bp.nodeOptions !== "--max-old-space-size=576 --max-semi-space-size=2 --v8-pool-size=1") {
            fail(`buildPlan.nodeOptions=${bp.nodeOptions} (esperado --max-old-space-size=576 --max-semi-space-size=2 --v8-pool-size=1)`);
          }
          if (bp.blocked !== false) fail(`buildPlan.blocked=${bp.blocked} (${bp.diagnosis?.summary || "sem diagnóstico"})`);
          const reqMb = Number(bp.requiredHostMemoryMb);
          const availMb = Number(bp.availableHostMemoryMb);
          if (!Number.isFinite(reqMb) || reqMb !== 1792) {
            fail(`buildPlan.requiredHostMemoryMb=${bp.requiredHostMemoryMb} (esperado 1792 = builder 1280 + auxiliares 256 + margem 256)`);
          }
          if (!Number.isFinite(reqMb) || !Number.isFinite(availMb) || availMb < reqMb) {
            fail(`buildPlan memória host insuficiente/ilegível: disponível=${bp.availableHostMemoryMb} MB exigido=${bp.requiredHostMemoryMb} MB`);
          }
        }
        const limits = body.limits;
        if (!limits || typeof limits !== "object") {
          fail("limits ausente na prévia");
        } else {
          const prodLimitMb = Number(limits.productionLimitMb);
          const stagingLimitMb = Number(limits.stagingLimitMb);
          if (!Number.isFinite(prodLimitMb) || prodLimitMb <= 160) fail(`limits.productionLimitMb inválido (${limits.productionLimitMb})`);
          if (!Number.isFinite(stagingLimitMb) || stagingLimitMb < 768) {
            fail(`limits.stagingLimitMb=${limits.stagingLimitMb} (< 768 MB falha no bootstrap do Mesatta; configure 1024 MB no projeto antes do deploy)`);
          } else if (stagingLimitMb < 1024) {
            warnings.push(`limits.stagingLimitMb=${stagingLimitMb} MB (mínimo 768 MB; recomendado 1024 MB)`);
          }
          const memAvailableMb = Number(body.resources?.memAvailableMb);
          if (!Number.isFinite(memAvailableMb)) {
            fail("resources.memAvailableMb ausente na prévia");
          } else if (Number.isFinite(prodLimitMb) && prodLimitMb > 0) {
            const coexistFloorMb = Math.max(1200, prodLimitMb + 256);
            if (memAvailableMb < coexistFloorMb) {
              fail(`MemAvailable=${memAvailableMb} MB abaixo do piso conservador de coexistência ${coexistFloorMb} MB (produção ${prodLimitMb} MB + 256 MB); o preflight real de coexistência roda antes de tocar a produção`);
            }
          }
        }
        if (body.resources && body.resources.safeToBuild !== true) {
          warnings.push("prévia legada resources.safeToBuild=false (inclui reserva de staging do fluxo antigo); no pipeline sequencial o gate é buildPlan.blocked=false + preflights reais de cada fase");
        }
        if (!body.staging || typeof body.staging !== "object") {
          fail("prévia sem bloco staging");
        } else {
          if (body.staging.sharesProductionVolume !== false) {
            fail("staging compartilha volume de produção (esperado sharesProductionVolume=false com volume próprio de staging)");
          }
          const sharedResources = Array.isArray(body.staging.sharedResources) ? body.staging.sharedResources : [];
          if (sharedResources.some((item) => /upload/i.test(String(item)))) {
            fail(`staging.sharedResources ainda inclui uploads de produção: ${sharedResources.join(", ")}`);
          }
        }
        warnings.push(...(Array.isArray(body.warnings) ? body.warnings : []));
        previewSummary = {
          smartDeploy: {
            mode: sd.mode, strategy: sd.strategy, flagEnabled: sd.flagEnabled,
            projectAuthorized: sd.projectAuthorized, commitPinned: sd.commitPinned,
            sequentialAllowed: sd.isolation?.sequentialAllowed === true,
          },
          buildPlan: bp ? {
            mode: bp.mode, auto: bp.auto, optimization: bp.optimization, lowMemory: bp.lowMemory,
            memoryMb: bp.memoryMb, cpuPercent: bp.cpuPercent, nodeHeapMb: bp.nodeHeapMb,
            nodeOptions: bp.nodeOptions, requiredHostMemoryMb: bp.requiredHostMemoryMb,
            availableHostMemoryMb: bp.availableHostMemoryMb, blocked: bp.blocked,
            diagnosis: bp.diagnosis?.code ?? null,
          } : null,
          limits: limits || null,
          resources: body.resources || null,
          stagingSharesProductionVolume: body.staging?.sharesProductionVolume ?? null,
          stagingSharedResources: Array.isArray(body.staging?.sharedResources) ? body.staging.sharedResources : null,
          currentContainer: body.current?.container || null,
        };
      }
    }
  }

  const result = {
    ok: failures.length === 0,
    checkedAt: new Date().toISOString(),
    mode: remotePending ? "remote-pending" : "final",
    project: {
      id: project.id, name: project.name, containerName: project.containerName,
      assignedPort: project.assignedPort, deployBranch: project.deployBranch,
      customDomain: project.customDomain, domainSslStatus: project.domainSslStatus,
      skipStagingTest: project.skipStagingTest, autoDeployEnabled: project.autoDeployEnabled,
      status: project.status, lastDeployStatus: project.lastDeployStatus,
      currentImage: project.currentImage, previousImage: project.previousImage,
    },
    core: {
      head, tree, candidate: process.env.CANDIDATE_SHA, profile: profile || "absent",
      auto: coreEnv.get("KORRELO_BUILD_AUTO") || null,
      lowMemory: coreEnv.get("KORRELO_BUILD_LOW_MEMORY") || null,
      lowMemoryMb: coreEnv.get("KORRELO_AUTO_BUILD_LOW_MEMORY_MB") || null,
      lowMemoryHeapMb: coreEnv.get("KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB") || null,
      lowMemorySemiSpaceMb: coreEnv.get("KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB") || null,
      v8PoolSize: coreEnv.get("KORRELO_AUTO_BUILD_V8_POOL_SIZE") || null,
      sequentialProjects: coreEnv.get("KORRELO_SEQUENTIAL_PROJECTS") || null,
    },
    mesattaCommit: mesattaSha,
    container: container ? {
      id: container.Id || null, running: container.State?.Running, status: container.State?.Status,
      health: container.State?.Health?.Status ?? null, image: imageCheck,
    } : null,
    uploads: uploadsInfo,
    remote: remoteInfo,
    preview: previewSummary,
    failures,
    warnings: [...new Set(warnings)],
  };
  console.log(JSON.stringify(result, null, 2));
  if (failures.length) process.exit(1);
  if (remotePendingAccepted) console.log("PREFLIGHT_MESATTA_LOCAL_OK");
  else console.log("PREFLIGHT_MESATTA_OK");
}

main().catch((error) => {
  console.error("ERRO preflight:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
