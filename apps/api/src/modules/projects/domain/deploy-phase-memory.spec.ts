import { computeDeployPhaseMemoryMb } from "./deploy-phase-memory";

const BASE = {
  hostFloorMb: 1200,
  buildRequirementMb: 1024,
  safetyMarginMb: 256,
  stagingReservationMb: 600,
  productionLimitMb: 1757,
  productionUsageMb: 311,
  productionPeakMb: 803,
} as const;

describe("computeDeployPhaseMemoryMb", () => {
  it("build não reserva staging", () => {
    const result = computeDeployPhaseMemoryMb({ ...BASE, phase: "build" });
    expect(result.productionGrowthReserveMb).toBe(492);
    expect(result.requiredMb).toBe(1280);
  });

  it("staging não reserva build", () => {
    const result = computeDeployPhaseMemoryMb({ ...BASE, phase: "staging" });
    expect(result.requiredMb).toBe(1348);
  });

  it("promoção não reserva build nem staging", () => {
    expect(computeDeployPhaseMemoryMb({ ...BASE, phase: "promote" }).requiredMb).toBe(1200);
  });

  it("valores reais da VPS: peak 620, uso 495, limite 1757", () => {
    const peakMb = Math.round(650211328 / 1024 / 1024);
    const usageMb = Math.round(518676480 / 1024 / 1024);
    const limitMb = Math.round(1842348032 / 1024 / 1024);

    const staging = computeDeployPhaseMemoryMb({
      ...BASE,
      phase: "staging",
      productionLimitMb: limitMb,
      productionUsageMb: usageMb,
      productionPeakMb: peakMb,
    });
    expect(staging.productionGrowthReserveMb).toBe(125);
    expect(staging.requiredMb).toBe(1200);

    const build = computeDeployPhaseMemoryMb({
      ...BASE,
      phase: "build",
      productionLimitMb: limitMb,
      productionUsageMb: usageMb,
      productionPeakMb: peakMb,
    });
    expect(build.requiredMb).toBe(1280);
  });

  it("sem pico confiável cai no headroom conservador", () => {
    const result = computeDeployPhaseMemoryMb({
      ...BASE,
      phase: "staging",
      productionPeakMb: null,
    });
    expect(result.peakKnown).toBe(false);
    expect(result.productionGrowthReserveMb).toBe(1446);
    expect(result.requiredMb).toBe(2302);
  });

  it("pico inconsistente é ignorado", () => {
    const result = computeDeployPhaseMemoryMb({
      ...BASE,
      phase: "staging",
      productionPeakMb: 100,
    });
    expect(result.peakKnown).toBe(false);
    expect(result.productionGrowthReserveMb).toBe(1446);
  });

  it("pico acima do limite não aumenta a reserva", () => {
    const result = computeDeployPhaseMemoryMb({
      ...BASE,
      phase: "staging",
      productionPeakMb: 5000,
    });
    expect(result.productionGrowthReserveMb).toBe(1446);
    expect(result.requiredMb).toBe(2302);
  });
});
