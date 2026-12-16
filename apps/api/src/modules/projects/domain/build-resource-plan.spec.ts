import {
  AUTO_BUILD_MIN_MEMORY_MB,
  FRAMEWORK_FALLBACK_BUILD_MEMORY_MB,
  automaticBuildCpuPercent,
  resolveBuildResourcePlan,
  type BuildObservation,
  type BuildResourcePlanInput,
} from "./build-resource-plan";

function baseInput(overrides: Partial<BuildResourcePlanInput> = {}): BuildResourcePlanInput {
  return {
    env: {},
    host: {
      totalMemMb: 16384,
      memAvailableMb: 12000,
      cpuCount: 2,
      diskFreeMb: 30_000,
    },
    project: {
      id: "proj-1",
      name: "Mesatta",
      stack: { language: "Node.js", framework: "Next.js", packageManager: "npm" },
      productionLimitMb: 1024,
      productionUsageMb: 500,
      productionRunning: true,
      stagingLimitMb: 512,
    },
    observations: [],
    stagingReservationMb: 0,
    ...overrides,
  };
}

const completed = (peakMb: number, anonPeakMb?: number): BuildObservation => ({
  source: "deploy-telemetry",
  at: "2026-12-16T12:00:00.000Z",
  memoryLimitMb: 6144,
  peakMb,
  anonPeakMb: anonPeakMb ?? null,
  outcome: "completed",
  diagnosis: null,
  samples: 30,
  confidence: "medium",
});

describe("dimensionamento automático do build", () => {
  it("sem histórico usa fallback conservador do framework e não usa perfil fixo 1024/1280", () => {
    const plan = resolveBuildResourcePlan(baseInput());
    expect(plan.mode).toBe("auto");
    expect(plan.auto).toBe(true);
    expect(plan.source).toBe("framework-fallback");
    expect(plan.memoryMb).toBe(FRAMEWORK_FALLBACK_BUILD_MEMORY_MB["Next.js"]);
    expect(plan.memoryMb).toBe(5376);
    expect(plan.cpuPercent).toBe(100);
    expect(plan.blocked).toBe(false);
    expect(plan.diagnosis.recommendation.kind).toBe("measure_build");
  });

  it("usa pico real medido com margem e arredonda em degraus de 256 MB", () => {
    const plan = resolveBuildResourcePlan(
      baseInput({ observations: [completed(1800, 1800)] }),
    );
    expect(plan.source).toBe("measured-build");
    expect(plan.measuredPeakMb).toBe(1800);
    expect(plan.memoryMb).toBe(2304); // 1800 * 1.25 = 2250 -> 2304
    expect(plan.reason).toContain("pico medido");
  });

  it("não reduz o limite quando o pico bem-sucedido ficou próximo do limite (censurado)", () => {
    const plan = resolveBuildResourcePlan(
      baseInput({ observations: [completed(5600, 3000)] }),
    );
    expect(plan.source).toBe("measured-build");
    expect(plan.memoryMb).toBe(6144);
    expect(plan.reason).toMatch(/mantém o limite comprovado/);
  });

  it("ignora pico antigo censurado no limite e usa a falha anterior como limite inferior", () => {
    const failed: BuildObservation = {
      source: "deploy-telemetry",
      at: "2026-12-16T11:00:00.000Z",
      memoryLimitMb: 1280,
      peakMb: 1280,
      outcome: "failed",
      diagnosis: "builder_memory_saturation",
      samples: 4,
    };
    const censored = completed(1024, undefined);
    const plan = resolveBuildResourcePlan(
      baseInput({
        observations: [{ ...censored, memoryLimitMb: 1024 }, failed],
      }),
    );
    expect(plan.source).toBe("failure-lower-bound");
    expect(plan.memoryMb).toBe(1536);
    expect(plan.evidence.join(" ")).toMatch(/saturaram o builder em 1280 MB/);
  });

  it("bloqueia preventivamente em VPS insuficiente com diagnóstico e recomendação de RAM", () => {
    const plan = resolveBuildResourcePlan(
      baseInput({
        host: {
          totalMemMb: 4096,
          memAvailableMb: 1900,
          cpuCount: 2,
          diskFreeMb: 30_000,
        },
      }),
    );
    expect(plan.blocked).toBe(true);
    expect(plan.diagnosis.code).toBe("host_memory_insufficient");
    expect(plan.diagnosis.severity).toBe("blocked");
    expect(plan.diagnosis.requiredHostMemoryMb).toBeGreaterThan(1900);
    expect(plan.diagnosis.shortfallMemoryMb).toBe(
      plan.diagnosis.requiredHostMemoryMb - 1900,
    );
    expect(plan.diagnosis.recommendation.kind).toBe("increase_ram");
    expect(plan.diagnosis.recommendation.minimumTotalRamMb).toBeGreaterThan(4096);
    expect(plan.diagnosis.recommendation.recommendedVpsRamGb).toBeGreaterThanOrEqual(8);
    expect(plan.diagnosis.recommendation.summary).toMatch(/RAM:/);
    expect(plan.diagnosis.recommendation.summary).toMatch(/VPS mínima estimada/);
  });

  it("recomenda CPU mínima quando 1 vCPU não atende Next.js", () => {
    const plan = resolveBuildResourcePlan(
      baseInput({
        host: { totalMemMb: 8192, memAvailableMb: 6144, cpuCount: 1, diskFreeMb: 30_000 },
        observations: [completed(4500, 2000)],
      }),
    );
    expect(plan.blocked).toBe(true);
    expect(plan.diagnosis.code).toBe("host_cpu_insufficient");
    expect(plan.diagnosis.recommendation.minimumCpuCores).toBe(2);
    expect(plan.diagnosis.recommendation.summary).toMatch(/CPU:/);
  });

  it("mantém perfis explícitos antigos sem alterar o limite escolhido", () => {
    const plan = resolveBuildResourcePlan(
      baseInput({
        env: { KORRELO_BUILD_PROFILE: "extended", KORRELO_BUILD_EXTENDED_AUTHORIZED: "1" },
        host: { totalMemMb: 4096, memAvailableMb: 1000, cpuCount: 1, diskFreeMb: 30_000 },
        observations: [completed(3000, 3000)],
      }),
    );
    expect(plan.mode).toBe("explicit-profile");
    expect(plan.memoryMb).toBe(1280);
    expect(plan.cpuPercent).toBe(60);
    expect(plan.blocked).toBe(false);
    expect(plan.diagnosis.code).toBe("explicit_profile");
    expect(plan.diagnosis.recommendation.kind).toBe("review_explicit_profile");
  });

  it("KORRELO_BUILD_AUTO=1 força o plano automático sobre override legado de memória", () => {
    const plan = resolveBuildResourcePlan(
      baseInput({
        env: { KORRELO_BUILD_AUTO: "1", KORRELO_BUILDKIT_MEMORY_MB: "1024" },
        observations: [completed(3000, 2000)],
      }),
    );
    expect(plan.mode).toBe("auto");
    expect(plan.memoryMb).toBe(3840); // 3000 * 1.25 = 3750 -> 3840
    expect(plan.evidence.join(" ")).toMatch(/forçou o modo automático/);
  });

  it("CPU automática protege 1 vCPU e usa até 2 núcleos em hosts maiores", () => {
    expect(automaticBuildCpuPercent(1)).toBe(60);
    expect(automaticBuildCpuPercent(2)).toBe(100);
    expect(automaticBuildCpuPercent(3)).toBe(200);
    expect(automaticBuildCpuPercent(8)).toBe(200);
    expect(AUTO_BUILD_MIN_MEMORY_MB).toBe(1024);
  });

  it("planeja staging separado sem somar staging na fase de build", () => {
    const sequential = resolveBuildResourcePlan(baseInput({ stagingReservationMb: 0 }));
    const legacy = resolveBuildResourcePlan(baseInput({ stagingReservationMb: 512 }));
    expect(sequential.requiredHostMemoryMb).toBeLessThan(legacy.requiredHostMemoryMb);
    expect(legacy.requiredHostMemoryMb - sequential.requiredHostMemoryMb).toBe(512);
  });
});
