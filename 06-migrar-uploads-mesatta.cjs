#!/usr/bin/env node
"use strict";

/**
 * Migração única e sem downtime dos uploads do Mesatta para o volume
 * persistente já montado pelo Korrelo em `/app/uploads`.
 *
 * - `status`: somente leitura; mostra estado do caminho, volume, arquivos,
 *   permissões e compatibilidade do compose estável de rollback.
 * - `apply`: prepara o compose estável para rollback da imagem antiga, copia
 *   os arquivos existentes para o volume sem sobrescrever, troca
 *   `/app/public/uploads` por symlink para `/app/uploads` (sem parar/reiniciar
 *   o container) e sincroniza uploads concorrentes até estabilizar.
 *
 * Uso: node 06-migrar-uploads-mesatta.cjs status|apply [--container <nome>]
 */

const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");

const STABLE_COMPOSE_NAME = "docker-compose.korrelo.yml";
const STABLE_PUBLIC_MOUNT_LINE = "      - uploads-data:/app/public/uploads";
const STABLE_PRODUCTION_MOUNT_LINE = "      - uploads-data:/app/uploads";

function parseArgs(argv) {
  let mode = "";
  let container = process.env.MESATTA_CONTAINER_NAME || "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--container") {
      container = String(argv[i + 1] || "");
      i += 1;
    } else if (!mode) {
      mode = arg;
    } else {
      throw new Error(`argumento inesperado: ${arg}`);
    }
  }
  if (!["status", "apply"].includes(mode)) {
    throw new Error("uso: 06-migrar-uploads-mesatta.cjs status|apply [--container <nome>]");
  }
  if (!container || !/^[a-zA-Z0-9_.-]+$/.test(container)) {
    throw new Error("container do Mesatta ausente/inválido (MESATTA_CONTAINER_NAME)");
  }
  return { mode, container };
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function docker(args, options = {}) {
  const { input = undefined, timeout = 30000, allowFailure = false, maxBuffer = 64 * 1024 * 1024 } = options;
  const result = cp.spawnSync("docker", args, {
    encoding: "utf8",
    timeout,
    maxBuffer,
    input,
  });
  if (result.error) {
    throw new Error(`docker ${args.slice(0, 2).join(" ")} falhou ao executar: ${result.error.message}`);
  }
  if (!allowFailure && result.status !== 0) {
    const detail = String(result.stderr || result.stdout || "").trim().slice(0, 800);
    throw new Error(`docker ${args.slice(0, 2).join(" ")} falhou (exit=${result.status})${detail ? `: ${detail}` : ""}`);
  }
  return result;
}

function extractJsonLine(text) {
  const lines = String(text || "").trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      return JSON.parse(line);
    } catch {}
  }
  return null;
}

/**
 * Adiciona ao serviço `app` do compose ESTÁVEL o mount do volume de produção
 * também em /app/public/uploads. Isso mantém uploads persistentes caso o
 * primeiro deploy falhe após a troca de tráfego e o rollback recrie a imagem
 * antiga (que ainda escreve em /app/public/uploads). O job compose novo e o
 * compose publicado após sucesso não usam esse mount extra (a imagem nova usa
 * symlink /app/public/uploads -> /app/uploads).
 */
function patchStableCompose(text) {
  if (typeof text !== "string" || !text.length) throw new Error("compose estável vazio");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const servicesIndex = lines.findIndex((line) => line === "services:");
  if (servicesIndex < 0) throw new Error("compose estável sem services:");
  let appStart = -1;
  for (let i = servicesIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === "  app:") {
      appStart = i;
      break;
    }
    if (/^\S/.test(line)) break;
  }
  if (appStart < 0) throw new Error("compose estável sem serviço services.app");
  let appEnd = lines.length;
  for (let i = appStart + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\S/.test(line)) {
      appEnd = i;
      break;
    }
    if (/^  [A-Za-z0-9_.-]+:\s*$/.test(line)) {
      appEnd = i;
      break;
    }
  }
  let volumesIndex = -1;
  for (let i = appStart + 1; i < appEnd; i += 1) {
    if (lines[i] === "    volumes:") {
      volumesIndex = i;
      break;
    }
  }
  if (volumesIndex < 0) throw new Error("serviço app do compose estável sem bloco volumes");
  let listEnd = volumesIndex + 1;
  while (listEnd < appEnd && /^      - /.test(lines[listEnd])) listEnd += 1;
  const volumeLines = lines.slice(volumesIndex + 1, listEnd).map((line) => line.trim());
  if (!volumeLines.includes(`- ${STABLE_PRODUCTION_MOUNT_LINE.trim().slice(2)}`)) {
    throw new Error(`serviço app do compose estável não monta '${STABLE_PRODUCTION_MOUNT_LINE.trim()}'`);
  }
  if (volumeLines.includes(`- ${STABLE_PUBLIC_MOUNT_LINE.trim().slice(2)}`)) {
    return { alreadyPatched: true, content: text, eol };
  }
  if (lines.some((line) => line.trim() === STABLE_PUBLIC_MOUNT_LINE.trim())) {
    throw new Error("compose estável já contém o mount público fora do serviço app; revisão manual necessária");
  }
  lines.splice(listEnd, 0, STABLE_PUBLIC_MOUNT_LINE);
  const topVolumesIndex = lines.findIndex((line, idx) => idx > appEnd && line === "volumes:");
  if (topVolumesIndex < 0) throw new Error("compose estável sem bloco volumes de topo");
  let hasUploadsVolume = false;
  for (let i = topVolumesIndex + 1; i < lines.length; i += 1) {
    if (/^\S/.test(lines[i])) break;
    if (lines[i] === "  uploads-data:") {
      hasUploadsVolume = true;
      break;
    }
  }
  if (!hasUploadsVolume) throw new Error("compose estável sem volume de topo uploads-data");
  return { alreadyPatched: false, content: lines.join(eol), eol };
}

function migrate() {
  const { mode, container } = parseArgs(process.argv.slice(2));
  const base = process.env.BASE || process.env.KORRELO_OPS_BASE || "";
  const stamp = `${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 15)}-${process.pid}`;
  const helperPath = path.join(__dirname, "06-migrar-uploads-helper.cjs");
  const helperSource = fs.readFileSync(helperPath, "utf8");
  const report = {
    mode,
    startedAt: new Date().toISOString(),
    containerName: container,
    readOnly: mode === "status",
  };
  let migrationDir = null;
  if (mode === "apply" && base) {
    migrationDir = path.join(base, `uploads-migration-${stamp}`);
    fs.mkdirSync(migrationDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(migrationDir, 0o700);
    report.migrationDir = migrationDir;
  }

  let stableInfo = null;
  try {
    const inspect = JSON.parse(
      String(docker(["inspect", "--format", "{{json .}}", container], { timeout: 20000 }).stdout || "{}").trim(),
    );
    if (!inspect || !inspect.State || inspect.State.Running !== true || inspect.State.Status !== "running") {
      throw new Error(`container ${container} não está em execução (status=${inspect?.State?.Status || "?"})`);
    }
    const mounts = Array.isArray(inspect.Mounts) ? inspect.Mounts : [];
    const productionMount = mounts.find((mount) => mount && mount.Destination === "/app/uploads");
    if (!productionMount || productionMount.Type !== "volume" || !productionMount.Name) {
      throw new Error("container não tem volume nomeado montado em /app/uploads");
    }
    const publicMount = mounts.find((mount) => mount && mount.Destination === "/app/public/uploads");
    const directPublicVolumeMount = Boolean(
      publicMount && publicMount.Type === "volume" && publicMount.Name === productionMount.Name,
    );
    if (publicMount && !directPublicVolumeMount) {
      throw new Error(
        `container tem mount inesperado em /app/public/uploads (${publicMount.Type}:${publicMount.Name || publicMount.Source || "?"})`,
      );
    }
    const labels = inspect.Config && inspect.Config.Labels ? inspect.Config.Labels : {};
    const workingDir = labels["com.docker.compose.project.working_dir"] || "";
    report.container = {
      id: inspect.Id || null,
      image: inspect.Config?.Image || null,
      status: inspect.State?.Status || null,
      health: inspect.State?.Health?.Status || null,
      projectIdLabel: labels["korrelo.projectId"] || null,
      workingDir: workingDir || null,
      productionMount: {
        name: productionMount.Name,
        source: productionMount.Source || null,
        destination: productionMount.Destination,
        rw: productionMount.RW === true,
      },
      directPublicVolumeMount,
    };
    if (productionMount.RW !== true) {
      throw new Error("volume /app/uploads está montado somente leitura");
    }

    // Health/compose estável de rollback: só leitura no modo status.
    if (!workingDir || !path.isAbsolute(workingDir)) {
      stableInfo = { found: false, error: "label com.docker.compose.project.working_dir ausente" };
    } else {
      const stablePath = path.join(workingDir, STABLE_COMPOSE_NAME);
      if (!fs.existsSync(stablePath)) {
        stableInfo = { found: false, path: stablePath, error: "compose estável ausente" };
      } else {
        const original = fs.readFileSync(stablePath, "utf8");
        const originalStat = fs.statSync(stablePath);
        try {
          const patch = patchStableCompose(original);
          stableInfo = {
            found: true,
            path: stablePath,
            alreadyPatched: patch.alreadyPatched,
            patchNeeded: !patch.alreadyPatched,
            mode: (originalStat.mode & 0o777).toString(8),
            originalContent: original,
            patchedContent: patch.content,
          };
        } catch (error) {
          stableInfo = {
            found: true,
            path: stablePath,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
    }
    report.stableCompose = {
      found: Boolean(stableInfo.found),
      path: stableInfo.path || null,
      alreadyPatched: stableInfo.alreadyPatched === true,
      patchNeeded: stableInfo.patchNeeded === true,
      error: stableInfo.error || null,
    };

    if (mode === "status") {
      const helperRun = docker(
        ["exec", "-i", "-u", "0", container, "node", "-", "status"],
        { input: helperSource, timeout: 120000 },
      );
      const helper = extractJsonLine(helperRun.stdout);
      if (!helper) throw new Error("helper de status não retornou JSON");
      const writeProbe = docker(
        [
          "exec", container, "sh", "-c",
          "test -w /app/uploads && echo volume_writable=yes || echo volume_writable=no; " +
            "test -w /app/public/uploads && echo public_writable=yes || echo public_writable=no; " +
            "test -w /app/public/uploads/videos && echo videos_writable=yes || echo videos_writable=no; " +
            "test -w /app/public/uploads/modelos3d && echo modelos3d_writable=yes || echo modelos3d_writable=no",
        ],
        { timeout: 15000, allowFailure: true },
      );
      const probe = {};
      for (const line of String(writeProbe.stdout || "").split(/\r?\n/)) {
        const idx = line.indexOf("=");
        if (idx > 0) probe[line.slice(0, idx)] = line.slice(idx + 1).trim();
      }
      report.helper = helper;
      report.writeProbeAsNode = probe;
      report.needsMigration =
        !report.container.directPublicVolumeMount &&
        !(helper.ok === true && helper.publicState?.kind === "symlink" && helper.publicState?.target === "/app/uploads");
      report.ok = helper.ok === true && !stableInfo.error;
      report.notes = [];
      if (report.needsMigration) {
        report.notes.push("migração pendente: /app/public/uploads será trocado por symlink para /app/uploads");
      } else if (report.container.directPublicVolumeMount) {
        report.notes.push("container atual já usa o volume diretamente em /app/public/uploads (rollback compatível)");
      } else {
        report.notes.push("uploads já persistentes via symlink /app/public/uploads -> /app/uploads");
      }
      if (stableInfo.patchNeeded) {
        report.notes.push("compose estável precisa do mount extra em /app/public/uploads para rollback da imagem antiga");
      }
      if (stableInfo.error) report.notes.push(`compose estável inválido/ausente: ${stableInfo.error}`);
      if (probe.volume_writable !== "yes" || probe.public_writable !== "yes") {
        report.notes.push("permissões do volume ainda não estão graváveis pelo usuário node (apply ajusta)");
      }
      report.finishedAt = new Date().toISOString();
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      if (!report.ok) process.exitCode = 1;
      return;
    }

    // APLICAÇÃO
    if (!stableInfo.found || stableInfo.error) {
      throw new Error(
        `compose estável de rollback indisponível/inválido: ${stableInfo.error || stableInfo.path || "ausente"}. Nada foi alterado.`,
      );
    }
    if (migrationDir) {
      const backupPath = path.join(migrationDir, "stable-compose-original.yml");
      fs.writeFileSync(backupPath, stableInfo.originalContent, { mode: 0o600 });
      fs.chmodSync(backupPath, 0o600);
      report.stableComposeBackup = backupPath;
    }
    if (stableInfo.patchNeeded) {
      const stablePath = stableInfo.path;
      const tempPath = path.join(path.dirname(stablePath), `.${STABLE_COMPOSE_NAME}.tmp-${process.pid}`);
      try {
        fs.writeFileSync(tempPath, stableInfo.patchedContent, { encoding: "utf8", mode: 0o600 });
        fs.chmodSync(tempPath, 0o600);
        fs.renameSync(tempPath, stablePath);
        fs.chmodSync(stablePath, 0o600);
      } catch (error) {
        try { fs.unlinkSync(tempPath); } catch {}
        throw new Error(`falha ao atualizar compose estável: ${error instanceof Error ? error.message : String(error)}`);
      }
      const verify = fs.readFileSync(stablePath, "utf8");
      if (verify !== stableInfo.patchedContent) throw new Error("compose estável não corresponde ao conteúdo validado após escrita");
      report.stableComposePatched = true;
    } else {
      report.stableComposePatched = false;
    }

    // Prepara diretórios/ownership do volume como root DENTRO do container.
    docker(
      [
        "exec", "-u", "0", container, "sh", "-c",
        "set -eu; mkdir -p /app/uploads/videos /app/uploads/modelos3d; chown -R node:node /app/uploads",
      ],
      { timeout: 300000 },
    );

    const helperRun = docker(
      ["exec", "-i", "-u", "0", container, "node", "-", "apply", stamp],
      { input: helperSource, timeout: 30 * 60 * 1000 },
    );
    const helper = extractJsonLine(helperRun.stdout);
    if (!helper) {
      throw new Error(`helper de migração não retornou JSON${helperRun.stderr ? `: ${String(helperRun.stderr).slice(0, 400)}` : ""}`);
    }
    report.helper = helper;
    if (helper.ok !== true) {
      throw new Error(
        helper.error ||
          `migração recusada na etapa ${helper.stage || "?"} (conflitos=${helper.conflictsTotal ?? 0}); nenhum arquivo foi sobrescrito`,
      );
    }

    // Verificação como usuário node (o mesmo da aplicação): symlink/volume e escrita.
    const verifyProbe = docker(
      [
        "exec", container, "sh", "-c",
        "if [ -L /app/public/uploads ]; then echo uploads_kind=symlink; echo uploads_target=$(readlink -f /app/public/uploads); " +
          "elif [ -d /app/public/uploads ]; then echo uploads_kind=directory; else echo uploads_kind=other; fi; " +
          "test -w /app/uploads && echo volume_writable=yes || echo volume_writable=no; " +
          "test -w /app/public/uploads && echo public_writable=yes || echo public_writable=no; " +
          "test -w /app/public/uploads/videos && echo videos_writable=yes || echo videos_writable=no; " +
          "test -w /app/public/uploads/modelos3d && echo modelos3d_writable=yes || echo modelos3d_writable=no",
      ],
      { timeout: 15000 },
    );
    const probe = {};
    for (const line of String(verifyProbe.stdout || "").split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx > 0) probe[line.slice(0, idx)] = line.slice(idx + 1).trim();
    }
    report.verifyAsNode = probe;
    if (!directPublicVolumeMount) {
      if (probe.uploads_kind !== "symlink" || probe.uploads_target !== "/app/uploads") {
        throw new Error(
          `verificação falhou: /app/public/uploads não é symlink para /app/uploads (kind=${probe.uploads_kind || "?"}, target=${probe.uploads_target || "?"})`,
        );
      }
    } else if (probe.uploads_kind !== "directory") {
      throw new Error("verificação falhou: mount direto em /app/public/uploads deveria ser diretório");
    }
    for (const key of ["volume_writable", "public_writable", "videos_writable", "modelos3d_writable"]) {
      if (probe[key] !== "yes") throw new Error(`verificação falhou: ${key}=${probe[key] || "no"}`);
    }

    const conflictsTotal = Number(helper.conflictsTotal || 0);
    if (conflictsTotal > 0) {
      if (migrationDir && Array.isArray(helper.legacyDirs) && helper.legacyDirs.length > 0) {
        const preservedRoot = path.join(migrationDir, "legacy-preserved");
        fs.mkdirSync(preservedRoot, { recursive: true, mode: 0o700 });
        fs.chmodSync(preservedRoot, 0o700);
        const copied = [];
        for (const name of helper.legacyDirs) {
          if (!/^uploads\.legacy-[A-Za-z0-9._-]+$/.test(name)) continue;
          const dst = path.join(preservedRoot, name);
          const copy = docker(["cp", `${container}:/app/public/${name}`, dst], { timeout: 5 * 60 * 1000, allowFailure: true });
          if (copy.status === 0) copied.push(dst);
          else report.legacyPreserveError = String(copy.stderr || copy.error || "").slice(0, 400);
        }
        report.preservedLegacyHost = copied;
      }
      report.conflicts = helper.conflicts || [];
      report.conflictsTotal = conflictsTotal;
      report.ok = false;
      report.error =
        `migração encontrou ${conflictsTotal} conflito(s) de conteúdo; o volume foi preservado sem sobrescrita e a origem legada foi mantida/copiada para análise. Resolva antes do deploy.`;
      report.finishedAt = new Date().toISOString();
      if (migrationDir) {
        const reportPath = path.join(migrationDir, "report.json");
        fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
        fs.chmodSync(reportPath, 0o600);
        report.reportPath = reportPath;
      }
      process.stderr.write(`${JSON.stringify(report, null, 2)}\n`);
      process.exitCode = 1;
      return;
    }

    report.ok = true;
    report.finishedAt = new Date().toISOString();
    if (migrationDir) {
      const reportPath = path.join(migrationDir, "report.json");
      fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
      fs.chmodSync(reportPath, 0o600);
      report.reportPath = reportPath;
    }
    const summary = {
      ok: true,
      mode: "apply",
      containerName: container,
      volume: report.container.productionMount.name,
      stableComposePath: report.stableCompose.path,
      stableComposePatched: report.stableComposePatched,
      stableComposeBackup: report.stableComposeBackup || null,
      directPublicVolumeMount,
      stateBefore: helper.stateBefore,
      stateAfter: helper.stateAfter,
      swapped: helper.swapped === true,
      already: helper.already === true,
      legacyDirs: helper.legacyDirs || [],
      filesTotal: helper.filesTotal ?? 0,
      filesVerified: helper.filesVerified ?? 0,
      bytesTotal: helper.bytesTotal ?? 0,
      createdTotal: helper.createdTotal ?? 0,
      passes: helper.passes ?? null,
      durationMs: helper.durationMs ?? null,
      conflictsTotal,
      verifyAsNode: probe,
      reportPath: report.reportPath || null,
    };
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    report.ok = false;
    report.error = message;
    report.finishedAt = new Date().toISOString();
    if (migrationDir && !fs.existsSync(path.join(migrationDir, "report.json"))) {
      try {
        fs.writeFileSync(path.join(migrationDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
        fs.chmodSync(path.join(migrationDir, "report.json"), 0o600);
      } catch {}
    }
    process.stderr.write(`${JSON.stringify({ ok: false, mode, containerName: container, error: message, stableCompose: report.stableCompose || null, migrationDir: report.migrationDir || null }, null, 2)}\n`);
    process.exitCode = 1;
  }
}

migrate();
