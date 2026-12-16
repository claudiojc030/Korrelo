import { safeHostResourceProvider } from "../../../infrastructure/host-resources";
import type { Project } from "../domain/project.entity";
import { BuildResourcePlannerService } from "./build-resource-planner.service";

function project(overrides: Partial<Project> = {}): Project {
  return {
    id: "proj-auto",
    name: "Mesatta",
    detectedStack: JSON.stringify({
      language: "Node.js",
      framework: "Next.js",
      packageManager: "npm",
      recommendedPort: 3000,
      startCommand: "npm run start",
      buildCommand: "npm run build",
      entryPoint: null,
    }),
    status: "running",
    productionMemoryLimitMb: 1024,
    stagingMemoryLimitMb: 512,
    memoryLimitMb: 1024,
    containerName: "korrelo-mesatta-proj-auto",
    ...overrides,
  } as unknown as Project;
}

function service(options: {
  memAvailableMb?: number;
  diskFreeMb?: number;
  records?: Array<{ log: string; startedAt?: Date }>;
} = {}) {
  const provider = safeHostResourceProvider({
    memAvailableMb: options.memAvailableMb ?? 9000,
    memTotalMb: 16384,
    diskFreeMb: options.diskFreeMb ?? 40_000,
    containerMemoryUsageMb: 450,
  });
  const records = {
    findByProjectId: jest.fn().mockResolvedValue(options.records ?? []),
  };
  return new BuildResourcePlannerService(
    records as never,
    undefined,
    provider,
    undefined,
  );
}

describe("BuildResourcePlannerService", () => {
  it("lê telemetria persistida do projeto e dimensiona pelo pico observado", async () => {
    const telemetry = {
      outcome: "completed",
      diagnosis: "none",
      samples: 4,
      startedAt: "2026-12-16T09:00:00.000Z",
      build: { memoryMb: 6144, profile: "auto" },
      builder: { peakMemoryMb: 2200, anonPeakMb: 1800, cgroupPeakMemoryMb: 5000, maxMemoryMb: 6144 },
    };
    const planner = service({
      records: [{ log: `[build] telemetria: ${JSON.stringify(telemetry)}`, startedAt: new Date() }],
    });
    const plan = await planner.planForBuild({
      project: project(),
      productionLimitMb: 1024,
      stagingReservationMb: 0,
      env: {},
    });
    expect(plan.mode).toBe("auto");
    expect(plan.source).toBe("measured-build");
    expect(plan.memoryMb).toBe(2816); // 2200 * 1.25 = 2750 -> 2816
    expect(plan.measuredPeakMb).toBe(2200);
    expect(plan.blocked).toBe(false);
  });

  it("quando o host não comporta o fallback padrão usa o plano de baixa memória", async () => {
    const planner = service({ memAvailableMb: 1800, diskFreeMb: 40_000 });
    const plan = await planner.planForBuild({
      project: project(),
      productionLimitMb: 1024,
      stagingReservationMb: 0,
      env: {},
    });
    expect(plan.blocked).toBe(false);
    expect(plan.lowMemory).toBe(true);
    expect(plan.memoryMb).toBe(1024);
    expect(plan.diagnosis.code).toBe("low_memory_build");
  });

  it("bloqueia com recomendação quando o host não comporta nem o fallback de baixa memória", async () => {
    const planner = service({ memAvailableMb: 1000, diskFreeMb: 40_000 });
    const plan = await planner.planForBuild({
      project: project(),
      productionLimitMb: 1024,
      stagingReservationMb: 0,
      env: { KORRELO_BUILD_LOW_MEMORY: "0" },
    });
    expect(plan.blocked).toBe(true);
    expect(plan.diagnosis.code).toBe("host_memory_insufficient");
    expect(plan.diagnosis.recommendation.kind).toBe("increase_ram");
    expect(plan.diagnosis.recommendation.recommendedVpsRamGb).toBeGreaterThanOrEqual(8);
  });
});
