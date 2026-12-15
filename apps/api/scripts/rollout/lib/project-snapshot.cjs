"use strict";

/**
 * Snapshot READ-ONLY dos containers protegidos antes e depois do rollout
 * do Korrelo.
 *
 * O rollout do Korrelo NÃO pode alterar nenhum container de projeto. Este
 * snapshot é a PROVA disso: se qualquer campo comparado mudar, o rollout é
 * considerado FALHA CRÍTICA.
 *
 * Campos comparados (por container):
 *   id (Container ID), image, startedAt, restartCount, memoryLimitBytes,
 *   memorySwapBytes, restartPolicy, health, networks, mounts, ports.
 *
 * Somente comandos de LEITURA no Docker: `docker ps` e `docker inspect`.
 */

const COMPARED_FIELDS = [
  "id",
  "image",
  "startedAt",
  "restartCount",
  "memoryLimitBytes",
  "memorySwapBytes",
  "restartPolicy",
  "health",
  "networks",
  "ports",
  "mounts",
];

function parseInspect(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeContainerName(name) {
  return String(name ?? "").trim().replace(/^\//, "");
}

function isCompleteInspect(parsed) {
  return Boolean(
    parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof parsed.Id === "string" &&
      parsed.Id.trim() &&
      typeof parsed.Name === "string" &&
      normalizeContainerName(parsed.Name) &&
      parsed.Config &&
      typeof parsed.Config === "object" &&
      typeof parsed.Config.Image === "string" &&
      parsed.Config.Image.trim() &&
      parsed.HostConfig &&
      typeof parsed.HostConfig === "object" &&
      parsed.NetworkSettings &&
      typeof parsed.NetworkSettings === "object" &&
      Array.isArray(parsed.Mounts) &&
      parsed.State &&
      typeof parsed.State === "object" &&
      typeof parsed.RestartCount === "number",
  );
}

function normalizeNetworks(networks) {
  if (!networks || typeof networks !== "object") return [];
  return Object.keys(networks).sort();
}

function normalizePorts(ports) {
  if (!ports || typeof ports !== "object") return [];
  return Object.keys(ports).sort();
}

function normalizeMounts(mounts) {
  if (!Array.isArray(mounts)) return [];
  return mounts
    .map((mount) => ({
      type: mount.Type ?? null,
      name: mount.Name ?? null,
      source: mount.Source ?? null,
      destination: mount.Destination ?? null,
    }))
    .sort((a, b) => String(a.destination).localeCompare(String(b.destination)));
}

/**
 * Lista os containers de um projeto Compose pelo label (legado e complemento).
 * Retorna erro explícito em vez de confundir falha do Docker com "nenhum container".
 */
async function listProjectContainersResult({ project, run }) {
  const result = await run(
    "docker",
    ["ps", "-a", "--filter", `label=com.docker.compose.project=${project}`, "--format", "{{.Names}}"],
    { timeoutMs: 15_000 },
  );
  if (result.timedOut === true) return { ok: false, names: [], reason: "timeout no docker ps" };
  if (result.code !== 0) return { ok: false, names: [], reason: `docker ps retornou código ${result.code}` };
  const names = [
    ...new Set(
      String(result.stdout ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ];
  return { ok: true, names };
}

/**
 * Lista containers de um projeto Compose pelo label (compatibilidade).
 */
async function listProjectContainers({ project, run }) {
  return (await listProjectContainersResult({ project, run })).names;
}

async function inspectContainerDetailed({ name, run, expectedName = null }) {
  const result = await run("docker", ["inspect", "--format", "{{json .}}", name], { timeoutMs: 15_000 });
  if (result.timedOut === true) {
    return { ok: false, kind: "error", reason: `timeout no docker inspect de "${name}"` };
  }
  if (result.code !== 0) {
    return { ok: false, kind: "not_found", reason: `docker inspect retornou código ${result.code}` };
  }
  const parsed = parseInspect(result.stdout);
  if (!parsed || !isCompleteInspect(parsed)) {
    return { ok: false, kind: "invalid", reason: `inspeção incompleta ou JSON inválido para "${name}"` };
  }
  const actualName = normalizeContainerName(parsed.Name);
  if (!actualName) {
    return { ok: false, kind: "invalid", reason: `nome do container ausente na inspeção de "${name}"` };
  }
  if (expectedName !== null && actualName !== expectedName) {
    return {
      ok: false,
      kind: "ambiguous",
      reason: `nome divergente na inspeção de "${expectedName}": obtido "${actualName}"`,
    };
  }

  return {
    ok: true,
    container: {
      name: actualName,
      id: parsed.Id,
      image: parsed.Config.Image,
      startedAt: parsed.State.StartedAt ?? null,
      restartCount: parsed.RestartCount,
      memoryLimitBytes: parsed.HostConfig.Memory ?? null,
      memorySwapBytes: parsed.HostConfig.MemorySwap ?? null,
      restartPolicy: parsed.HostConfig.RestartPolicy?.Name ?? null,
      health: parsed.State.Health?.Status ?? null,
      networks: normalizeNetworks(parsed.NetworkSettings.Networks),
      ports: normalizePorts(parsed.NetworkSettings.Ports),
      mounts: normalizeMounts(parsed.Mounts),
    },
  };
}

/** Lê (sem alterar) o estado de um container. */
async function inspectContainer({ name, run, expectedName = null }) {
  const result = await inspectContainerDetailed({ name, run, expectedName });
  return result.ok ? result.container : null;
}

/**
 * Captura o snapshot de todos os projetos/containers protegidos configurados.
 *
 * Compatível com o formato legado (`projects[]` = projeto Compose/app) e com
 * o contrato novo (`protectedContainers[]` = nomes exatos de containers):
 * - lista todos os containers do projeto Compose pelo label (legado);
 * - inspeciona o nome exato configurado, mesmo sem label Compose ou com nome
 *   diferente do projeto (bancos/Redis/serviços auxiliares/independentes);
 * - nunca aceita prefixo/substring: `docker inspect` exige nome devolvido
 *   exatamente igual ao solicitado;
 * - falha de `docker ps`, inspeção incompleta ou ambígua fica registrada em
 *   `snapshot.errors` e bloqueia o rollout (fail-closed).
 */
async function captureProjectSnapshot({ projects, run, now = new Date() }) {
  const captured = { at: now.toISOString(), projects: {}, errors: [] };
  const requestedNames = new Set(
    projects.map((project) => String(project?.name ?? "").trim()).filter(Boolean),
  );
  const seenContainers = new Set();

  for (const project of projects) {
    const projectName = String(project?.name ?? "").trim();
    const containers = {};
    const listed = await listProjectContainersResult({ project: projectName, run });
    if (!listed.ok) {
      captured.errors.push({ project: projectName, container: null, message: listed.reason });
    }
    for (const name of listed.names) {
      // No contrato novo, outro container protegido do mesmo projeto Compose
      // será inspecionado e agrupado no próprio nome (chave) dele; evita
      // duplicar a mesma evidência em dois projetos do snapshot.
      if (requestedNames.has(name) && name !== projectName) continue;
      const inspected = await inspectContainerDetailed({ name, run, expectedName: name });
      if (inspected.ok) {
        if (!seenContainers.has(inspected.container.name)) {
          seenContainers.add(inspected.container.name);
          containers[inspected.container.name] = inspected.container;
        }
      } else {
        captured.errors.push({ project: projectName, container: name, message: inspected.reason });
      }
    }
    // O contrato de protectedContainers é nome exato do container, não do
    // projeto Compose. Inspeciona diretamente quando o nome não veio do label.
    if (projectName && !containers[projectName] && !seenContainers.has(projectName)) {
      const exact = await inspectContainerDetailed({ name: projectName, run, expectedName: projectName });
      if (exact.ok) {
        if (!seenContainers.has(exact.container.name)) {
          seenContainers.add(exact.container.name);
          containers[exact.container.name] = exact.container;
        }
      } else if (exact.kind !== "not_found") {
        captured.errors.push({ project: projectName, container: projectName, message: exact.reason });
      }
      // not_found continua sendo ausência real: missingProtectedContainers bloqueia.
    }
    captured.projects[projectName] = { containers };
  }

  return captured;
}

function valuesEqual(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((value, index) => JSON.stringify(value) === JSON.stringify(b[index]));
  }
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Compara dois snapshots. Retorna a lista de divergências.
 */
function compareProjectSnapshots(before, after) {
  const changes = [];
  for (const [side, snapshot] of [["before", before], ["after", after]]) {
    for (const error of Array.isArray(snapshot?.errors) ? snapshot.errors : []) {
      changes.push({
        project: error.project ?? "(snapshot)",
        container: error.container ?? null,
        field: "inspection",
        before: side === "before" ? "falha" : null,
        after: `${side}: ${error.message ?? "inspeção incompleta ou ambígua"}`,
      });
    }
  }
  const projectNames = new Set([
    ...Object.keys(before?.projects ?? {}),
    ...Object.keys(after?.projects ?? {}),
  ]);

  for (const project of projectNames) {
    const beforeProject = before?.projects?.[project]?.containers ?? {};
    const afterProject = after?.projects?.[project]?.containers ?? {};
    const containerNames = new Set([...Object.keys(beforeProject), ...Object.keys(afterProject)]);

    for (const container of containerNames) {
      const beforeContainer = beforeProject[container];
      const afterContainer = afterProject[container];

      if (!beforeContainer) {
        changes.push({ project, container, field: "existence", before: null, after: "criado" });
        continue;
      }
      if (!afterContainer) {
        changes.push({ project, container, field: "existence", before: "presente", after: "ausente" });
        continue;
      }

      for (const field of COMPARED_FIELDS) {
        if (!valuesEqual(beforeContainer[field], afterContainer[field])) {
          changes.push({
            project,
            container,
            field,
            before: beforeContainer[field] ?? null,
            after: afterContainer[field] ?? null,
          });
        }
      }
    }
  }

  return { ok: changes.length === 0, changes };
}

/** Resumo curto (sem segredos) para o log do rollout. */
function formatSnapshotSummary(snapshot) {
  const lines = [];
  for (const [project, data] of Object.entries(snapshot.projects ?? {})) {
    for (const [container, info] of Object.entries(data.containers ?? {})) {
      lines.push(
        `  ${project}/${container}: id=${shortId(info.id)} image=${info.image ?? "?"} ` +
          `startedAt=${info.startedAt ?? "?"} restarts=${info.restartCount ?? "?"} ` +
          `mem=${info.memoryLimitBytes ?? 0} swap=${info.memorySwapBytes ?? 0} ` +
          `restart=${info.restartPolicy ?? "?"} health=${info.health ?? "n/a"} ` +
          `networks=[${(info.networks ?? []).join(",")}] ports=[${(info.ports ?? []).join(",")}]`,
      );
    }
  }
  for (const error of Array.isArray(snapshot.errors) ? snapshot.errors : []) {
    lines.push(`  ERRO ${error.project ?? "?"}/${error.container ?? "-"}: ${error.message ?? "inspeção inválida"}`);
  }
  return lines.join("\n");
}

function shortId(id) {
  return id ? String(id).slice(0, 12) : "?";
}

module.exports = {
  captureProjectSnapshot,
  compareProjectSnapshots,
  formatSnapshotSummary,
  listProjectContainers,
  inspectContainer,
  normalizeContainerName,
  COMPARED_FIELDS,
};
