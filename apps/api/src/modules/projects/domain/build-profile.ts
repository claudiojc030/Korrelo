/**
 * PERFIS DE BUILD.
 *
 * Economia é o padrão e nunca é alterado implicitamente. O perfil Ampliado
 * serve para homologação controlada e exige DUAS condições explícitas:
 *   KORRELO_BUILD_PROFILE=extended
 *   KORRELO_BUILD_EXTENDED_AUTHORIZED=1
 *
 * O perfil não substitui o preflight: mesmo autorizado, o build só começa se
 * houver margem de memória, CPU, swap, PSI e disco.
 */

export type BuildProfileName = "economy" | "extended";

export interface BuildProfile {
  name: BuildProfileName;
  memoryMb: number;
  cpuPercent: number;
  /** true apenas para o perfil Ampliado com autorização explícita. */
  extendedAuthorized: boolean;
}

export const BUILD_PROFILES = {
  economy: { memoryMb: 1024, cpuPercent: 60 },
  extended: { memoryMb: 1280, cpuPercent: 60 },
} as const;

export class BuildProfileNotAuthorizedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BuildProfileNotAuthorizedError";
  }
}

function truthy(value: string | undefined): boolean {
  const normalized = (value ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function resolveBuildProfile(env: NodeJS.ProcessEnv = process.env): BuildProfile {
  const requested = (env.KORRELO_BUILD_PROFILE ?? "economy").trim().toLowerCase();
  if (requested !== "economy" && requested !== "extended") {
    throw new BuildProfileNotAuthorizedError(
      `Perfil de build inválido: "${requested}". Use "economy" ou "extended".`,
    );
  }

  if (requested === "economy") {
    return {
      name: "economy",
      ...BUILD_PROFILES.economy,
      extendedAuthorized: false,
    };
  }

  if (!truthy(env.KORRELO_BUILD_EXTENDED_AUTHORIZED)) {
    throw new BuildProfileNotAuthorizedError(
      "Perfil de build Ampliado exige autorização explícita " +
        "(KORRELO_BUILD_PROFILE=extended e KORRELO_BUILD_EXTENDED_AUTHORIZED=1). " +
        "Nenhum build foi iniciado.",
    );
  }

  return {
    name: "extended",
    ...BUILD_PROFILES.extended,
    extendedAuthorized: true,
  };
}

/** Descrição estável para logs/painel, sem lançar. */
export function describeBuildProfile(env: NodeJS.ProcessEnv = process.env): string {
  try {
    const profile = resolveBuildProfile(env);
    return `${profile.name} (${profile.memoryMb} MB / ${profile.cpuPercent}% CPU)`;
  } catch (error) {
    return `inválido (${error instanceof Error ? error.message : String(error)})`;
  }
}
