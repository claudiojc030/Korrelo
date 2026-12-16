/**
 * DIMENSIONAMENTO AUTOMÁTICO DO BUILD (Resource Manager V1 — decisão).
 *
 * Substitui o uso normal de perfis fixos (Economy 1024 MB / Extended 1280 MB)
 * por um plano calculado a partir de:
 *  - histórico real de builds do projeto (telemetria de DeployRecord e perfis
 *    de laboratório válidos);
 *  - stack/framework detectada (estimativa conservadora somente quando ainda
 *    não existe medição);
 *  - recursos REAIS do host: RAM total/livre, CPUs, produção e staging.
 *
 * Garantias:
 *  - overrides explícitos (KORRELO_BUILD_PROFILE / KORRELO_BUILDKIT_MEMORY_MB)
 *    continuam com o comportamento antigo (compatibilidade);
 *  - `KORRELO_BUILD_AUTO=1` força o modo automático mesmo com variáveis legadas
 *    presentes;
 *  - modo automático nunca reduz margem de segurança, piso do host, watchdog
 *    ou prioridade da produção: apenas escolhe o limite do builder isolado e
 *    bloqueia preventivamente com recomendação quando o host não comporta;
 *  - nenhuma constante de CPU/RAM é aumentada sem medição/derivação explícita;
 *  - o módulo é PURO: não executa Docker, não lê disco e não altera nada.
 */

import { resolveBuildProfile, type BuildProfileName } from "./build-profile";

export type BuildPlanMode = "auto" | "explicit-profile" | "explicit-legacy";

export type BuildPlanSource =
  | "explicit-profile"
  | "explicit-legacy"
  | "measured-build"
  | "failure-lower-bound"
  | "framework-fallback"
  | "auto-minimum"
  | "low-memory-fallback";

export type BuildPlanOptimization = "standard" | "low-memory";

export type BuildDiagnosisCode =
  | "ok"
  | "explicit_profile"
  | "host_memory_insufficient"
  | "host_cpu_insufficient"
  | "host_disk_insufficient"
  | "measurement_unavailable"
  | "low_memory_build";

export interface BuildObservation {
  source: "deploy-telemetry" | "lab-profile";
  at: string | null;
  commitSha?: string | null;
  /** Limite de memória do builder na tentativa. */
  memoryLimitMb: number;
  /** Pico observado no cgroup do builder (memory.current/peak). */
  peakMb: number | null;
  /**
   * Pico de memória anônima (working set não-reclaimável). Quando presente é
   * a melhor evidência para dimensionar; page cache não deve inflar o limite.
   */
  anonPeakMb?: number | null;
  outcome: "completed" | "failed" | "cancelled";
  diagnosis: string | null;
  durationMs?: number | null;
  samples?: number;
  confidence?: "low" | "medium" | "high";
}

export interface BuildPlanHost {
  totalMemMb: number;
  memAvailableMb: number | null;
  cpuCount: number;
  diskFreeMb?: number | null;
  load1?: number | null;
  swapTotalMb?: number | null;
  swapFreeMb?: number | null;
}

export interface BuildPlanProject {
  id: string;
  name: string;
  stack: {
    language?: string | null;
    framework?: string | null;
    packageManager?: string | null;
  };
  productionLimitMb: number;
  productionUsageMb: number | null;
  productionRunning?: boolean;
  stagingLimitMb: number;
}

export interface BuildResourcePlanInput {
  env?: NodeJS.ProcessEnv;
  host: BuildPlanHost;
  project: BuildPlanProject;
  observations?: BuildObservation[];
  /**
   * Reserva de staging somada ao requisito do host. Pipeline sequencial usa 0
   * na fase de build; fluxo legado passa o limite do container de teste.
   */
  stagingReservationMb?: number;
  /** Requisito de disco calculado pela política existente, quando disponível. */
  requiredDiskMb?: number | null;
}

export interface BuildInfraRecommendation {
  kind:
    | "none"
    | "increase_ram"
    | "increase_cpu"
    | "increase_disk"
    | "increase_ram_and_cpu"
    | "review_explicit_profile"
    | "measure_build";
  summary: string;
  /** Memória total mínima estimada da VPS (MB), arredondada para tamanho comercial. */
  minimumTotalRamMb: number | null;
  recommendedVpsRamGb: number | null;
  minimumCpuCores: number | null;
  evidence: string[];
}

export interface BuildResourceDiagnosis {
  code: BuildDiagnosisCode;
  severity: "info" | "warning" | "blocked";
  summary: string;
  requiredHostMemoryMb: number;
  availableHostMemoryMb: number | null;
  shortfallMemoryMb: number;
  measuredBuildPeakMb: number | null;
  selectedBuilderMb: number;
  cpuCount: number;
  minimumCpuCores: number;
  reason: string;
  evidence: string[];
  recommendation: BuildInfraRecommendation;
}

export interface BuildResourcePlan {
  mode: BuildPlanMode;
  profileName: BuildProfileName;
  legacyOverride: boolean;
  auto: boolean;
  optimization: BuildPlanOptimization;
  lowMemory: boolean;
  /** Heap explícito do Node no build de baixa memória; null no modo padrão. */
  nodeHeapMb: number | null;
  /** NODE_OPTIONS do build de baixa memória; null no modo padrão. */
  nodeOptions: string | null;
  memoryMb: number;
  cpuPercent: number;
  maxParallelism: number;
  pidsLimit: number;
  /** Memória exigida do builder + auxiliares (entra no preflight). */
  builderRequirementMb: number;
  /** MemAvailable exigido pela mesma fórmula do preflight/fase build. */
  requiredHostMemoryMb: number;
  availableHostMemoryMb: number | null;
  shortfallMemoryMb: number;
  source: BuildPlanSource;
  measuredPeakMb: number | null;
  measuredSource: "deploy-telemetry" | "lab-profile" | null;
  confidence: "none" | "low" | "medium" | "high";
  samples: number;
  reason: string;
  evidence: string[];
  blocked: boolean;
  diagnosis: BuildResourceDiagnosis;
}

export const AUTO_BUILD_MIN_MEMORY_MB = 1_024;
export const AUTO_BUILD_MEMORY_STEP_MB = 256;
export const AUTO_BUILD_SAFETY_FACTOR = 1.25;
export const AUTO_BUILD_MAX_MEMORY_MB = 8_192;
export const AUTO_BUILD_AUX_MEMORY_MB = 256;
export const DEFAULT_AUTO_SAFETY_MARGIN_MB = 256;
export const DEFAULT_HOST_MEM_AVAILABLE_FLOOR_MB = 1_200;

/**
 * Estimativa conservadora de fallback por framework quando o projeto ainda
 * não tem nenhuma medição bem-sucedida. Next.js usa o menor limite PROVADO
 * no laboratório real com Mesatta: 5120 MB falhou (OOM no next build, exit
 * 102) e 5376 MB concluiu build frio; ver docs/ops/build-auto-sizing.md.
 */
export const FRAMEWORK_FALLBACK_BUILD_MEMORY_MB: Record<string, number> = {
  "Next.js": 5_376,
};
export const DEFAULT_FALLBACK_BUILD_MEMORY_MB = 1_024;

/** CPU mínima recomendada por framework (1 vCPU limita o build na VPS). */
export const FRAMEWORK_MIN_CPU_CORES: Record<string, number> = {
  "Next.js": 2,
};
export const DEFAULT_MIN_CPU_CORES = 1;

/**
 * Build de baixa memória (Next.js): quando o perfil padrão não cabe no host,
 * o Korrelo tenta um plano econômico com menor heap/limite e opções de
 * compilação serial. Valores derivados do laboratório real de 1 vCPU / 4 GB
 * em docs/ops/build-low-memory.md.
 */
export const FRAMEWORK_LOW_MEMORY_BUILD_MEMORY_MB: Record<string, number> = {
  "Next.js": 1_024,
};
export const FRAMEWORK_LOW_MEMORY_NODE_HEAP_MB: Record<string, number> = {
  "Next.js": 576,
};
export const LOW_MEMORY_MIN_CPU_CORES = 1;

export function lowMemorySupportedForStack(stack: BuildPlanProject["stack"]): boolean {
  return Boolean(stack.framework && stack.framework in FRAMEWORK_LOW_MEMORY_BUILD_MEMORY_MB);
}

export function frameworkLowMemoryMemoryMb(
  stack: BuildPlanProject["stack"],
  env: NodeJS.ProcessEnv = process.env,
): number {
  const override = envPositiveInt(env, "KORRELO_AUTO_BUILD_LOW_MEMORY_MB", 0);
  if (override > 0) return override;
  const byFramework = stack.framework ? FRAMEWORK_LOW_MEMORY_BUILD_MEMORY_MB[stack.framework] : undefined;
  return byFramework ?? AUTO_BUILD_MIN_MEMORY_MB;
}

export function frameworkLowMemoryNodeHeapMb(
  stack: BuildPlanProject["stack"],
  env: NodeJS.ProcessEnv = process.env,
): number {
  const override = envPositiveInt(env, "KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB", 0);
  if (override > 0) return override;
  const byFramework = stack.framework ? FRAMEWORK_LOW_MEMORY_NODE_HEAP_MB[stack.framework] : undefined;
  return byFramework ?? 512;
}

export function lowMemoryNodeOptions(heapMb: number, env: NodeJS.ProcessEnv = process.env): string {
  const semiSpaceMb = envPositiveInt(env, "KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB", 2);
  const v8PoolSize = envPositiveInt(env, "KORRELO_AUTO_BUILD_V8_POOL_SIZE", 1);
  return `--max-old-space-size=${heapMb} --max-semi-space-size=${semiSpaceMb} --v8-pool-size=${v8PoolSize}`;
}

function truthy(value: string | undefined): boolean {
  const normalized = (value ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function envPositiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = (env[name] ?? "").trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function envPositiveFloat(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = (env[name] ?? "").trim();
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function roundUpToStep(value: number, step = AUTO_BUILD_MEMORY_STEP_MB): number {
  return Math.ceil(value / step) * step;
}

function standardVpsRamGb(minMb: number): number {
  const options = [1, 2, 4, 8, 16, 32, 64, 128];
  const neededGb = minMb / 1024;
  return options.find((option) => option >= neededGb) ?? Math.ceil(neededGb);
}

export function frameworkFallbackMemoryMb(stack: BuildPlanProject["stack"], env: NodeJS.ProcessEnv = process.env): number {
  const override = envPositiveInt(env, "KORRELO_AUTO_BUILD_FALLBACK_MEMORY_MB", 0);
  if (override > 0) return override;
  const byFramework = stack.framework ? FRAMEWORK_FALLBACK_BUILD_MEMORY_MB[stack.framework] : undefined;
  return byFramework ?? DEFAULT_FALLBACK_BUILD_MEMORY_MB;
}

export function minimumCpuCoresForStack(stack: BuildPlanProject["stack"]): number {
  const byFramework = stack.framework ? FRAMEWORK_MIN_CPU_CORES[stack.framework] : undefined;
  return byFramework ?? DEFAULT_MIN_CPU_CORES;
}

/**
 * CPU do builder automático (percentual de UM núcleo; >100 usa mais de um).
 * Em 1 vCPU preserva os 60% do perfil Economy. Em máquinas com mais CPUs usa
 * até 2 núcleos deixando pelo menos 1 núcleo para produção (o watchdog PSI de
 * CPU continua valendo e pode cancelar o builder).
 */
export function automaticBuildCpuPercent(cpuCount: number, env: NodeJS.ProcessEnv = process.env): number {
  const maxCores = envPositiveInt(env, "KORRELO_AUTO_BUILD_MAX_CPU_CORES", 2);
  if (cpuCount <= 1) return 60;
  const usable = Math.min(Math.max(1, cpuCount - 1), Math.max(1, maxCores));
  return Math.min(800, Math.round(usable * 100));
}

interface ObservationSummary {
  successfulPeakMb: number | null;
  successfulLimitMb: number | null;
  successfulCensored: boolean;
  successfulSource: "deploy-telemetry" | "lab-profile" | null;
  successfulConfidence: "none" | "low" | "medium" | "high";
  successfulSamples: number;
  failureLowerBoundMb: number | null;
  evidence: string[];
}

function summarizeObservations(observations: BuildObservation[]): ObservationSummary {
  const evidence: string[] = [];
  const successes = observations
    .filter((o) => o.outcome === "completed")
    .filter((o) => {
      const peak = o.peakMb ?? o.anonPeakMb;
      return typeof peak === "number" && Number.isFinite(peak) && peak > 0;
    })
    .sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")))
    .slice(0, 5);

  let successfulPeakMb: number | null = null;
  let successfulLimitMb: number | null = null;
  let successfulCensored = false;
  let successfulSource: ObservationSummary["successfulSource"] = null;
  let successfulSamples = 0;
  let confidence: ObservationSummary["successfulConfidence"] = "none";

  for (const observation of successes) {
    const peak = observation.peakMb ?? observation.anonPeakMb ?? null;
    if (typeof peak !== "number" || !Number.isFinite(peak) || peak <= 0) continue;
    const censored = peak >= observation.memoryLimitMb * 0.85;
    if (successfulPeakMb === null || peak > successfulPeakMb) {
      successfulPeakMb = Math.round(peak);
      successfulLimitMb = observation.memoryLimitMb;
      successfulCensored = censored;
      successfulSource = observation.source;
      successfulSamples = Math.max(1, observation.samples ?? 0);
      confidence = observation.confidence ?? "medium";
    }
  }

  const failedBuilder = observations.filter((o) => {
    if (o.outcome === "completed") return false;
    if (o.diagnosis === "builder_oom" || o.diagnosis === "builder_memory_saturation") return true;
    return false;
  });
  let failureLowerBoundMb: number | null = null;
  if (failedBuilder.length > 0) {
    const maxFailedLimit = Math.max(...failedBuilder.map((o) => o.memoryLimitMb));
    failureLowerBoundMb = roundUpToStep(maxFailedLimit + AUTO_BUILD_MEMORY_STEP_MB);
    evidence.push(
      `tentativa(s) anterior(es) saturaram o builder em ${maxFailedLimit} MB (${failedBuilder
        .map((o) => o.diagnosis)
        .filter(Boolean)
        .slice(0, 2)
        .join(", ")}); limite mínimo acima de ${maxFailedLimit} MB`,
    );
  }

  if (successfulPeakMb !== null) {
    evidence.push(
      `build bem-sucedido observado (${successfulSource ?? "histórico"}): pico ${successfulPeakMb} MB` +
        (successfulLimitMb !== null ? ` sob limite de ${successfulLimitMb} MB` : "") +
        (successfulCensored ? " (pico próximo ao limite: manter o limite comprovado)" : ""),
    );
  }

  return {
    successfulPeakMb,
    successfulLimitMb,
    successfulCensored,
    successfulSource,
    successfulConfidence: confidence,
    successfulSamples,
    failureLowerBoundMb,
    evidence,
  };
}

function hostRequirement(params: {
  env: NodeJS.ProcessEnv;
  memoryMb: number;
  project: BuildPlanProject;
  stagingReservationMb: number;
}): {
  auxMb: number;
  builderRequirementMb: number;
  requiredHostMemoryMb: number;
  productionHeadroomMb: number;
} {
  const auxMb = envPositiveInt(params.env, "KORRELO_BUILD_AUX_MEMORY_MB", AUTO_BUILD_AUX_MEMORY_MB);
  const hostFloorMb = envPositiveInt(
    params.env,
    "KORRELO_BUILD_MEM_AVAILABLE_MB",
    DEFAULT_HOST_MEM_AVAILABLE_FLOOR_MB,
  );
  const safetyMb = DEFAULT_AUTO_SAFETY_MARGIN_MB;
  const builderRequirementMb = params.memoryMb + auxMb;
  const usageKnown =
    typeof params.project.productionUsageMb === "number" &&
    Number.isFinite(params.project.productionUsageMb) &&
    params.project.productionUsageMb >= 0;
  const productionHeadroomMb =
    params.project.productionRunning === false
      ? 0
      : usageKnown
        ? Math.max(0, params.project.productionLimitMb - (params.project.productionUsageMb as number))
        : Math.max(0, params.project.productionLimitMb);
  const requiredHostMemoryMb = Math.max(
    hostFloorMb,
    Math.max(builderRequirementMb, productionHeadroomMb) + safetyMb + Math.max(0, params.stagingReservationMb),
  );
  return { auxMb, builderRequirementMb, requiredHostMemoryMb, productionHeadroomMb };
}

/**
 * Decide o plano de build. Não lança para falta de recursos: devolve plano
 * bloqueado com diagnóstico/recomendação. Pode lançar apenas para configuração
 * explícita inválida (mesma falha fechada do perfil antigo).
 */
export function resolveBuildResourcePlan(input: BuildResourcePlanInput): BuildResourcePlan {
  const env = input.env ?? process.env;
  const hasProfileEnv = Boolean((env.KORRELO_BUILD_PROFILE ?? "").trim());
  const hasLegacyMemoryEnv = Boolean((env.KORRELO_BUILDKIT_MEMORY_MB ?? "").trim());
  const forceAuto = truthy(env.KORRELO_BUILD_AUTO);
  const explicit = !forceAuto && (hasProfileEnv || hasLegacyMemoryEnv);
  const stagingReservationMb = Math.max(0, input.stagingReservationMb ?? 0);

  const observations = input.observations ?? [];
  const summary = summarizeObservations(observations);
  const cpuCount = Math.max(1, Math.floor(input.host.cpuCount || 1));
  const minCpuCores = minimumCpuCoresForStack(input.project.stack);
  const fallbackMemoryMb = frameworkFallbackMemoryMb(input.project.stack, env);
  const maxAutoMemoryMb = envPositiveInt(env, "KORRELO_AUTO_BUILD_MAX_MEMORY_MB", AUTO_BUILD_MAX_MEMORY_MB);

  let mode: BuildPlanMode;
  let profileName: BuildProfileName;
  let legacyOverride = false;
  let optimization: BuildPlanOptimization = "standard";
  let lowMemory = false;
  let nodeHeapMb: number | null = null;
  let nodeOptions: string | null = null;
  let memoryMb: number;
  let cpuPercent: number;
  let source: BuildPlanSource;
  let reason: string;
  const evidence: string[] = [...summary.evidence];
  const available = input.host.memAvailableMb;
  const availableForRequirement =
    typeof available === "number" && Number.isFinite(available) ? Math.max(0, Math.round(available)) : null;
  let diskInsufficient = false;
  let diskShortfall = 0;
  if (typeof input.requiredDiskMb === "number" && input.requiredDiskMb > 0 && typeof input.host.diskFreeMb === "number") {
    diskInsufficient = input.host.diskFreeMb < input.requiredDiskMb;
    diskShortfall = Math.max(0, Math.round(input.requiredDiskMb - input.host.diskFreeMb));
  }

  if (explicit) {
    const profile = resolveBuildProfile(env);
    mode = profile.legacyOverride && !hasProfileEnv ? "explicit-legacy" : "explicit-profile";
    profileName = profile.name;
    legacyOverride = profile.legacyOverride === true && !hasProfileEnv;
    memoryMb = profile.memoryMb;
    cpuPercent = profile.cpuPercent;
    source = legacyOverride ? "explicit-legacy" : "explicit-profile";
    reason = `modo explícito (${mode}): preserva o perfil/override configurado pelo operador`;
    evidence.push(
      `configuração explícita do operador: ${memoryMb} MB / ${cpuPercent}% CPU (${profile.name}${
        legacyOverride ? "/legacy-override" : ""
      })`,
    );
  } else {
    mode = "auto";
    profileName = "auto";
    const factor = Math.min(
      2,
      Math.max(1, envPositiveFloat(env, "KORRELO_AUTO_BUILD_SAFETY_FACTOR", AUTO_BUILD_SAFETY_FACTOR)),
    );
    const candidates: Array<{ memory: number; source: BuildPlanSource; reason: string }> = [];

    if (summary.successfulPeakMb !== null && summary.successfulLimitMb !== null) {
      const measured = summary.successfulCensored
        ? summary.successfulLimitMb
        : Math.max(
            AUTO_BUILD_MIN_MEMORY_MB,
            roundUpToStep(Math.ceil(summary.successfulPeakMb * factor)),
          );
      candidates.push({
        memory: measured,
        source: "measured-build",
        reason: summary.successfulCensored
          ? `build bem-sucedido com pico ${summary.successfulPeakMb} MB próximo do limite; mantém o limite comprovado de ${summary.successfulLimitMb} MB`
          : `pico medido de ${summary.successfulPeakMb} MB × margem ${factor.toFixed(2)} = ${measured} MB`,
      });
    }
    if (summary.failureLowerBoundMb !== null) {
      candidates.push({
        memory: Math.max(AUTO_BUILD_MIN_MEMORY_MB, summary.failureLowerBoundMb),
        source: "failure-lower-bound",
        reason: `falha anterior por saturação do builder exige pelo menos ${summary.failureLowerBoundMb} MB`,
      });
    }
    if (candidates.length === 0) {
      candidates.push({
        memory: Math.max(AUTO_BUILD_MIN_MEMORY_MB, fallbackMemoryMb),
        source: fallbackMemoryMb > AUTO_BUILD_MIN_MEMORY_MB ? "framework-fallback" : "auto-minimum",
        reason:
          fallbackMemoryMb > AUTO_BUILD_MIN_MEMORY_MB
            ? `sem medição bem-sucedida; fallback conservador para ${input.project.stack.framework ?? "stack"}: ${fallbackMemoryMb} MB`
            : `sem medição; piso automático do builder: ${AUTO_BUILD_MIN_MEMORY_MB} MB`,
      });
      evidence.push(
        `sem medição válida para o projeto; usando fallback ${fallbackMemoryMb} MB (${input.project.stack.framework ?? "stack genérica"})`,
      );
    }

    const selected = candidates.sort((a, b) => b.memory - a.memory)[0];
    memoryMb = Math.min(maxAutoMemoryMb, Math.max(AUTO_BUILD_MIN_MEMORY_MB, selected.memory));
    source = selected.source;
    reason = selected.reason;
    cpuPercent = automaticBuildCpuPercent(cpuCount, env);
    if (forceAuto && (hasProfileEnv || hasLegacyMemoryEnv)) {
      evidence.push("KORRELO_BUILD_AUTO=1 forçou o modo automático sobre variáveis legadas");
    }

    // O plano padrão pode não caber no host (RAM, CPU mínima ou disco). Antes
    // de bloquear, tenta o plano de baixa memória apenas para stacks com
    // evidência de laboratório; se ele também não couber, o bloqueio usa o
    // requisito do plano escolhido.
    const standardRequirement = hostRequirement({
      env,
      memoryMb,
      project: input.project,
      stagingReservationMb,
    });
    const standardMemoryInsufficient =
      availableForRequirement !== null &&
      availableForRequirement < standardRequirement.requiredHostMemoryMb;
    const standardCpuInsufficient = cpuCount < minCpuCores;
    const lowMemoryFlag = (env.KORRELO_BUILD_LOW_MEMORY ?? "").trim().toLowerCase();
    const lowMemoryDisabled = lowMemoryFlag === "0" || lowMemoryFlag === "false" || lowMemoryFlag === "no";
    const lowMemoryRequested = truthy(env.KORRELO_BUILD_LOW_MEMORY);
    const lowMemorySupported = lowMemorySupportedForStack(input.project.stack);
    // Disco não é resolvido pelo modo de baixa memória: nesse caso mantém o
    // diagnóstico/plano padrão para não sugerir um modo que não corrige a causa.
    if (
      !lowMemoryDisabled &&
      (lowMemoryRequested || standardMemoryInsufficient || standardCpuInsufficient) &&
      !diskInsufficient &&
      lowMemorySupported
    ) {
      lowMemory = true;
      optimization = "low-memory";
      memoryMb = Math.min(
        maxAutoMemoryMb,
        Math.max(AUTO_BUILD_MIN_MEMORY_MB, frameworkLowMemoryMemoryMb(input.project.stack, env)),
      );
      nodeHeapMb = Math.min(
        memoryMb,
        Math.max(128, frameworkLowMemoryNodeHeapMb(input.project.stack, env)),
      );
      nodeOptions = lowMemoryNodeOptions(nodeHeapMb, env);
      source = "low-memory-fallback";
      const blockedReasons = [
        standardMemoryInsufficient
          ? `RAM ${availableForRequirement ?? "?"} MB < ${standardRequirement.requiredHostMemoryMb} MB`
          : null,
        standardCpuInsufficient ? `CPU ${cpuCount} < ${minCpuCores}` : null,
        diskInsufficient ? `disco faltam ${diskShortfall} MB` : null,
      ].filter((item): item is string => Boolean(item));
      reason =
        `plano padrão não cabe no host (${blockedReasons.join("; ") || "forçado"}); ` +
        `usando build de baixa memória para ${input.project.stack.framework}: ${memoryMb} MB builder, heap Node ${nodeHeapMb} MB`;
      evidence.push(
        lowMemoryRequested
          ? "KORRELO_BUILD_LOW_MEMORY forçou o plano de baixa memória"
          : "plano padrão não cabe no host; fallback automático de baixa memória disponível",
      );
      evidence.push(
        `plano de baixa memória: builder ${memoryMb} MB / ${cpuPercent}% CPU / heap Node ${nodeHeapMb} MB / NODE_OPTIONS=${nodeOptions}`,
      );
    } else {
      evidence.push(`plano automático: builder ${memoryMb} MB / ${cpuPercent}% CPU (${source})`);
      if (lowMemoryRequested && !lowMemorySupported) {
        evidence.push(
          `KORRELO_BUILD_LOW_MEMORY=1 ignorado: framework ${input.project.stack.framework ?? "desconhecido"} sem plano de baixa memória validado`,
        );
      }
    }
  }

  const requirement = hostRequirement({
    env,
    memoryMb,
    project: input.project,
    stagingReservationMb,
  });
  const shortfallMemoryMb =
    availableForRequirement === null
      ? 0
      : Math.max(0, requirement.requiredHostMemoryMb - availableForRequirement);

  const measuredPeakMb =
    summary.successfulPeakMb ?? (summary.failureLowerBoundMb !== null ? summary.failureLowerBoundMb : null);
  const confidence: BuildResourcePlan["confidence"] =
    summary.successfulPeakMb !== null
      ? summary.successfulConfidence === "none"
        ? "medium"
        : summary.successfulConfidence
      : summary.failureLowerBoundMb !== null
        ? "medium"
        : "none";

  const effectiveMinCpuCores = lowMemory ? LOW_MEMORY_MIN_CPU_CORES : minCpuCores;
  const cpuInsufficient = mode === "auto" && cpuCount < effectiveMinCpuCores;
  const memoryInsufficient =
    mode === "auto" &&
    availableForRequirement !== null &&
    availableForRequirement < requirement.requiredHostMemoryMb;
  const blocked = mode === "auto" && (memoryInsufficient || cpuInsufficient || diskInsufficient);

  // Recomendação de RAM: mantém o consumo atual (total - disponível) e soma o
  // requisito de MemAvailable; arredonda para o próximo tamanho comercial.
  let minimumTotalRamMb: number | null = null;
  let recommendedVpsRamGb: number | null = null;
  if (memoryInsufficient) {
    const usedByOtherWorkloadsMb =
      typeof input.host.totalMemMb === "number" && input.host.totalMemMb > 0
        ? Math.max(0, Math.round(input.host.totalMemMb - (availableForRequirement ?? 0)))
        : 0;
    minimumTotalRamMb = Math.ceil(usedByOtherWorkloadsMb + requirement.requiredHostMemoryMb);
    recommendedVpsRamGb = standardVpsRamGb(minimumTotalRamMb);
  }

  const recommendation: BuildInfraRecommendation = (() => {
    if (mode !== "auto") {
      if (
        summary.successfulPeakMb !== null ||
        summary.failureLowerBoundMb !== null
      ) {
        const needed = Math.max(
          memoryMb,
          summary.successfulPeakMb !== null
            ? roundUpToStep(Math.ceil(summary.successfulPeakMb * AUTO_BUILD_SAFETY_FACTOR))
            : summary.failureLowerBoundMb ?? memoryMb,
        );
        if (needed > memoryMb) {
          return {
            kind: "review_explicit_profile",
            summary:
              `Overrides explícitos mantêm ${memoryMb} MB, mas o histórico indica necessidade de pelo menos ${needed} MB. ` +
              "Remova KORRELO_BUILDKIT_MEMORY_MB/KORRELO_BUILD_PROFILE (ou defina KORRELO_BUILD_AUTO=1) para o Korrelo dimensionar automaticamente.",
            minimumTotalRamMb: null,
            recommendedVpsRamGb: null,
            minimumCpuCores: null,
            evidence: summary.evidence,
          };
        }
      }
      return {
        kind: "none",
        summary: "Perfil explícito em uso; nenhuma mudança automática aplicada.",
        minimumTotalRamMb: null,
        recommendedVpsRamGb: null,
        minimumCpuCores: null,
        evidence: [],
      };
    }

    if (memoryInsufficient || cpuInsufficient || diskInsufficient) {
      const parts: string[] = [];
      if (memoryInsufficient) {
        parts.push(
          `RAM: o build${lowMemory ? " de baixa memória" : ""} precisa de ${requirement.requiredHostMemoryMb} MB livres no host ` +
            `(builder ${memoryMb} MB + ${requirement.auxMb} MB auxiliares + margem de 256 MB` +
            `${stagingReservationMb > 0 ? ` + staging ${stagingReservationMb} MB` : ""}); ` +
            `há ${availableForRequirement ?? "?"} MB livres e o consumo atual é ` +
            `${Math.max(0, Math.round(input.host.totalMemMb - (availableForRequirement ?? 0)))} MB. ` +
            `Faltam ${shortfallMemoryMb} MB; VPS mínima estimada: ${minimumTotalRamMb} MB ` +
            `(${recommendedVpsRamGb} GB de RAM).`,
        );
      }
      if (cpuInsufficient) {
        parts.push(`CPU: ${input.project.stack.framework ?? "esta stack"} pede pelo menos ${effectiveMinCpuCores} vCPU; host tem ${cpuCount}.`);
      }
      if (diskInsufficient) {
        parts.push(`Disco: faltam ${diskShortfall} MB para o build seguro (${input.requiredDiskMb} MB exigidos).`);
      }
      const kinds: BuildInfraRecommendation["kind"][] = [];
      if (memoryInsufficient) kinds.push("increase_ram");
      if (cpuInsufficient) kinds.push("increase_cpu");
      if (diskInsufficient) kinds.push("increase_disk");
      const kind =
        kinds.includes("increase_ram") && kinds.includes("increase_cpu")
          ? "increase_ram_and_cpu"
          : kinds[0] ?? "increase_ram";
      return {
        kind,
        summary: parts.join(" "),
        minimumTotalRamMb,
        recommendedVpsRamGb,
        minimumCpuCores: cpuInsufficient ? effectiveMinCpuCores : null,
        evidence: [
          ...evidence,
          `MemAvailable exigido: ${requirement.requiredHostMemoryMb} MB; disponível: ${availableForRequirement ?? "não medido"} MB`,
        ],
      };
    }

    if (lowMemory) {
      return {
        kind: "none",
        summary:
          `Modo de baixa memória ativo: builder ${memoryMb} MB, heap Node ${nodeHeapMb} MB, compilação serial ` +
          `(host exige ${requirement.requiredHostMemoryMb} MB livres e há ${availableForRequirement ?? "?"} MB).`,
        minimumTotalRamMb: null,
        recommendedVpsRamGb: null,
        minimumCpuCores: null,
        evidence,
      };
    }

    if (summary.successfulPeakMb === null && summary.failureLowerBoundMb === null) {
      return {
        kind: "measure_build",
        summary:
          "Ainda não há medição bem-sucedida deste projeto; o primeiro build usa uma estimativa conservadora e, após concluir, o Korrelo passa a dimensionar pelo pico real.",
        minimumTotalRamMb: null,
        recommendedVpsRamGb: null,
        minimumCpuCores: null,
        evidence,
      };
    }

    return {
      kind: "none",
      summary: `Host comporta o build (${availableForRequirement ?? "?"} MB livres para ${requirement.requiredHostMemoryMb} MB exigidos).`,
      minimumTotalRamMb: null,
      recommendedVpsRamGb: null,
      minimumCpuCores: null,
      evidence,
    };
  })();

  const code: BuildDiagnosisCode =
    mode !== "auto"
      ? "explicit_profile"
      : memoryInsufficient
        ? "host_memory_insufficient"
        : cpuInsufficient
          ? "host_cpu_insufficient"
          : diskInsufficient
            ? "host_disk_insufficient"
            : lowMemory
              ? "low_memory_build"
              : summary.successfulPeakMb === null && summary.failureLowerBoundMb === null
                ? "measurement_unavailable"
                : "ok";

  const summaryText = (() => {
    if (mode !== "auto") {
      return (
        `Build em perfil explícito ${memoryMb} MB / ${cpuPercent}% CPU. ` +
        (recommendation.kind === "review_explicit_profile" ? recommendation.summary : "")
      ).trim();
    }
    if (blocked) {
      return (
        `Deploy bloqueado preventivamente: ${recommendation.summary} ` +
        "Nenhum container ou produção foi tocado."
      ).trim();
    }
    if (lowMemory) {
      return (
        `Build automático de baixa memória ${memoryMb} MB / ${cpuPercent}% CPU, heap Node ${nodeHeapMb} MB, ` +
        `compilação serial (${source}); host exige ${requirement.requiredHostMemoryMb} MB livres e há ` +
        `${availableForRequirement ?? "?"} MB. ${recommendation.summary}`
      ).trim();
    }
    const origin =
      source === "measured-build"
        ? `pico medido ${summary.successfulPeakMb} MB`
        : source === "failure-lower-bound"
          ? `limite inferior de falha anterior ${summary.failureLowerBoundMb} MB`
          : `fallback conservador ${fallbackMemoryMb} MB`;
    return (
      `Build automático ${memoryMb} MB / ${cpuPercent}% CPU (${origin}); ` +
      `host exige ${requirement.requiredHostMemoryMb} MB livres e há ${availableForRequirement ?? "?"} MB.`
    );
  })();

  const diagnosis: BuildResourceDiagnosis = {
    code,
    severity: mode !== "auto" ? (recommendation.kind === "review_explicit_profile" ? "warning" : "info") : blocked ? "blocked" : code === "measurement_unavailable" ? "info" : "info",
    summary: summaryText,
    requiredHostMemoryMb: requirement.requiredHostMemoryMb,
    availableHostMemoryMb: availableForRequirement,
    shortfallMemoryMb,
    measuredBuildPeakMb: measuredPeakMb,
    selectedBuilderMb: memoryMb,
    cpuCount,
    minimumCpuCores: effectiveMinCpuCores,
    reason: blocked ? recommendation.summary : reason,
    evidence: recommendation.evidence.length > 0 ? recommendation.evidence : evidence,
    recommendation,
  };

  return {
    mode,
    profileName,
    legacyOverride,
    auto: mode === "auto",
    optimization,
    lowMemory,
    nodeHeapMb,
    nodeOptions,
    memoryMb,
    cpuPercent,
    maxParallelism: Math.max(1, envPositiveInt(env, "KORRELO_BUILDKIT_MAX_PARALLELISM", 1)),
    pidsLimit: Math.max(32, envPositiveInt(env, "KORRELO_BUILDKIT_PIDS_LIMIT", 256)),
    builderRequirementMb: requirement.builderRequirementMb,
    requiredHostMemoryMb: requirement.requiredHostMemoryMb,
    availableHostMemoryMb: availableForRequirement,
    shortfallMemoryMb,
    source,
    measuredPeakMb,
    measuredSource: summary.successfulSource,
    confidence,
    samples: summary.successfulSamples,
    reason,
    evidence,
    blocked,
    diagnosis,
  };
}

/** Formata o plano em uma linha curta para logs/DeployRecord. */
export function formatBuildResourcePlan(plan: BuildResourcePlan): string {
  return (
    `[build-plan] modo=${plan.mode} otimizacao=${plan.optimization} builder=${plan.memoryMb}MB ` +
    `cpu=${plan.cpuPercent}%${plan.nodeHeapMb !== null ? ` heapNode=${plan.nodeHeapMb}MB` : ""} ` +
    `fonte=${plan.source} requisitoHost=${plan.requiredHostMemoryMb}MB ` +
    `disponivel=${plan.availableHostMemoryMb ?? "?"}MB bloqueado=${plan.blocked} ` +
    `diagnostico=${plan.diagnosis.code}`
  );
}
