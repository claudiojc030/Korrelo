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

export type BuildProfileName = "economy" | "extended" | "auto";

export interface BuildProfile {
  name: BuildProfileName;
  memoryMb: number;
  cpuPercent: number;
  /** true apenas para o perfil Ampliado com autorização explícita. */
  extendedAuthorized: boolean;
  /** Compatibilidade: memória explícita sem KORRELO_BUILD_PROFILE. */
  legacyOverride?: boolean;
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
  const rawProfile = env.KORRELO_BUILD_PROFILE?.trim().toLowerCase();
  const explicitMemoryRaw = env.KORRELO_BUILDKIT_MEMORY_MB?.trim() ?? "";
  const explicitMemory = /^\d+$/.test(explicitMemoryRaw)
    ? Number.parseInt(explicitMemoryRaw, 10)
    : 0;
  if (explicitMemoryRaw && explicitMemory <= 0) {
    throw new BuildProfileNotAuthorizedError(
      `KORRELO_BUILDKIT_MEMORY_MB inválido: "${explicitMemoryRaw}". ` +
        "Use um inteiro positivo ou remova a variável.",
    );
  }

  // Compatibilidade: instalações antigas sem KORRELO_BUILD_PROFILE continuam
  // usando o override explícito de memória que já existia. Isso não "ativa"
  // o perfil ampliado; é um override legado do operador.
  if (!rawProfile) {
    return {
      name: "economy",
      memoryMb: explicitMemory > 0 ? explicitMemory : BUILD_PROFILES.economy.memoryMb,
      cpuPercent: BUILD_PROFILES.economy.cpuPercent,
      extendedAuthorized: false,
      legacyOverride: explicitMemory > 0,
    };
  }

  if (rawProfile !== "economy" && rawProfile !== "extended") {
    throw new BuildProfileNotAuthorizedError(
      `Perfil de build inválido: "${rawProfile}". Use "economy" ou "extended".`,
    );
  }

  if (rawProfile === "economy") {
    if (explicitMemory > 0 && explicitMemory !== BUILD_PROFILES.economy.memoryMb) {
      throw new BuildProfileNotAuthorizedError(
        `Perfil Economy exige ${BUILD_PROFILES.economy.memoryMb} MB, mas ` +
          `KORRELO_BUILDKIT_MEMORY_MB=${explicitMemory}. ` +
          "Nenhum build foi iniciado; remova ou corrija a variável conflitante.",
      );
    }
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

  if (explicitMemory > 0 && explicitMemory !== BUILD_PROFILES.extended.memoryMb) {
    throw new BuildProfileNotAuthorizedError(
      `Perfil Ampliado exige ${BUILD_PROFILES.extended.memoryMb} MB, mas ` +
        `KORRELO_BUILDKIT_MEMORY_MB=${explicitMemory}. ` +
        "Nenhum build foi iniciado; remova ou corrija a variável conflitante.",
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
