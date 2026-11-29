/**
 * Ativação POR PROJETO do pipeline sequencial (Smart Deploy V2).
 *
 * Default absoluto: DESLIGADO.
 *
 * Regras:
 *  - `KORRELO_SEQUENTIAL_PROJECTS` é uma lista de projectIds separada por
 *    vírgula; somente esses projetos usam o pipeline sequencial;
 *  - `KORRELO_SEQUENTIAL_BUILD=1|true|yes` continua funcionando como opt-in
 *    global para laboratório/rollout amplo;
 *  - `KORRELO_SEQUENTIAL_BUILD=0|false|no|off` é KILL SWITCH: desliga tudo,
 *    mesmo que o projeto esteja na lista;
 *  - ausência de configuração = fluxo antigo.
 */
export function isSequentialBuildEnabledForProject(
  projectId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const id = (projectId ?? "").trim();
  if (!id) return false;

  const global = (env.KORRELO_SEQUENTIAL_BUILD ?? "").trim().toLowerCase();
  if (global === "0" || global === "false" || global === "no" || global === "off") {
    return false;
  }
  if (global === "1" || global === "true" || global === "yes") return true;

  const allowlist = (env.KORRELO_SEQUENTIAL_PROJECTS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return allowlist.includes(id);
}

/**
 * Estratégia AUTORIZADA para decidir o preflight da fila.
 *
 * Regras (as mesmas que o executor aplica):
 *  - sem `KORRELO_SEQUENTIAL_PROJECTS`/opt-in global => legacy;
 *  - projeto autorizado, mas sem SHA completo fixado => legacy (o executor
 *    recusa rodar o sequencial sem SHA, nunca "cai" em silêncio);
 *  - projeto autorizado + SHA completo => sequential.
 *
 * Não avalia recursos; apenas autorização e commit. O executor continua
 * reavaliando staging/promoção e o isolamento de staging.
 */
export function isSequentialDeployCandidate(
  projectId: string,
  commitSha: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { eligible: boolean; reason: string } {
  if (!isSequentialBuildEnabledForProject(projectId, env)) {
    return { eligible: false, reason: "projeto fora da allowlist ou pipeline desligado" };
  }
  const sha = (commitSha ?? "").trim();
  if (!/^[a-f0-9]{40}$/i.test(sha)) {
    return { eligible: false, reason: "commit não fixado (SHA completo é obrigatório)" };
  }
  return { eligible: true, reason: "allowlist + commit fixado" };
}

/** Texto estável para o painel/prévia (não decide recursos). */
export function describeSequentialBuildMode(
  projectId: string,
  env: NodeJS.ProcessEnv = process.env,
): { enabled: boolean; reason: string } {
  const enabled = isSequentialBuildEnabledForProject(projectId, env);
  if (enabled) {
    return {
      enabled: true,
      reason: "pipeline sequencial habilitado para este projeto",
    };
  }
  const global = (env.KORRELO_SEQUENTIAL_BUILD ?? "").trim().toLowerCase();
  if (global === "0" || global === "false" || global === "no" || global === "off") {
    return { enabled: false, reason: "pipeline sequencial desativado globalmente" };
  }
  return {
    enabled: false,
    reason: "projeto não está na allowlist KORRELO_SEQUENTIAL_PROJECTS",
  };
}
