/**
 * REQUISITO DE MEMÓRIA POR FASE (Smart Deploy V3).
 *
 * O pipeline sequencial já separa build e staging. Esta função define apenas
 * QUANTO cada fase exige, sem criar uma segunda política de recursos:
 *
 *   build   -> não reserva staging;
 *   staging -> não reserva build;
 *   promote -> não reserva build nem staging.
 *
 * O crescimento da produção usa o pico observado no cgroup (via histórico ou
 * leitura ao vivo feita pelo preflight). Sem pico confiável, cai no headroom
 * conservador antigo (`limite - uso`). O piso do host e a margem continuam
 * valendo; nada aqui reduz margem artificialmente.
 */

export type DeployPhase = "build" | "staging" | "promote";

export interface DeployPhaseMemoryParams {
  phase: DeployPhase;
  hostFloorMb: number;
  buildRequirementMb: number;
  safetyMarginMb: number;
  stagingReservationMb: number;
  productionLimitMb: number;
  productionUsageMb: number | null;
  productionPeakMb: number | null;
}

export interface DeployPhaseMemoryResult {
  phase: DeployPhase;
  requiredMb: number;
  productionHeadroomMb: number;
  productionGrowthReserveMb: number;
  usageKnown: boolean;
  peakKnown: boolean;
  basis: "host-floor" | "build" | "production-growth" | "staging" | "promote";
}

export function computeDeployPhaseMemoryMb(
  params: DeployPhaseMemoryParams,
): DeployPhaseMemoryResult {
  const usage = params.productionUsageMb;
  const usageKnown = typeof usage === "number" && Number.isFinite(usage) && usage >= 0;
  const limit = Math.max(0, params.productionLimitMb);
  const peakRaw = params.productionPeakMb;
  const peakKnown =
    typeof peakRaw === "number" &&
    Number.isFinite(peakRaw) &&
    peakRaw >= 0 &&
    // Pico menor que o uso atual é inconsistente: ignora e usa o fallback.
    (!usageKnown || peakRaw >= (usage as number));

  const productionHeadroomMb = usageKnown
    ? Math.max(0, limit - (usage as number))
    : limit;

  const productionGrowthReserveMb = usageKnown
    ? peakKnown
      ? Math.max(0, Math.min(limit, peakRaw as number) - (usage as number))
      : productionHeadroomMb
    : limit;

  let base: number;
  let basis: DeployPhaseMemoryResult["basis"];
  switch (params.phase) {
    case "build":
      base = Math.max(params.buildRequirementMb, productionGrowthReserveMb);
      basis =
        productionGrowthReserveMb >= params.buildRequirementMb
          ? "production-growth"
          : "build";
      break;
    case "staging":
      base = productionGrowthReserveMb + params.stagingReservationMb;
      basis = "staging";
      break;
    case "promote":
      base = productionGrowthReserveMb;
      basis = "promote";
      break;
  }

  const requiredMb = Math.max(params.hostFloorMb, base + params.safetyMarginMb);
  return {
    phase: params.phase,
    requiredMb,
    productionHeadroomMb,
    productionGrowthReserveMb,
    usageKnown,
    peakKnown,
    basis: requiredMb === params.hostFloorMb ? "host-floor" : basis,
  };
}
