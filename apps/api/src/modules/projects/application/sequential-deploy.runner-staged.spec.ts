import {
  SequentialDeployError,
  SequentialDeployRunner,
  type SequentialPhaseOrchestrator,
  type SequentialPhasePreflight,
} from "./sequential-deploy.runner";
import type { DeployConfig } from "../domain/container-orchestrator";

const IMAGE_ID = `sha256:${"1".repeat(64)}`;

function config(): DeployConfig {
  return {
    projectPath: "/tmp/proj",
    containerName: "korrelo-mesatta-proj",
    hostPort: 3100,
    containerPort: 3000,
    memoryLimitMb: 1024,
    buildFingerprint: "f".repeat(64),
    imageName: "korrelo-mesatta-proj",
    imageTag: "commit-aaaaaaabbbbb",
    composeFilePath: "docker-compose.korrelo.job-1.yml",
    composeEnvFilePath: "/tmp/compose.env",
    projectId: "proj-1",
    commitSha: "a".repeat(40),
    buildResources: {
      memoryMb: 1280,
      cpuPercent: 60,
      profileName: "auto",
      lowMemory: true,
      nodeHeapMb: 576,
      nodeOptions: "--max-old-space-size=576 --max-semi-space-size=2 --v8-pool-size=1",
    },
    lowMemoryStaged: {
      version: 1,
      stages: [
        { name: "compile", target: "lowmem-compile" },
        { name: "generate", target: "lowmem-generate" },
      ],
      finalTarget: "runner",
    },
    staging: { containerName: "korrelo-mesatta-proj-staging", hostPort: 3101, memoryLimitMb: 768 },
    databases: [],
  };
}

function harness(options: {
  stageImpl?: (stage: { name: string; target: string | null; phase: string }) => Promise<string>;
  watchdog?: unknown;
} = {}) {
  const calls: string[] = [];
  let imageIdCalls = 0;
  const orchestrator: SequentialPhaseOrchestrator = {
    buildCandidate: jest.fn(async () => {
      calls.push("legacy-build");
      return "legacy";
    }),
    buildLowMemoryStage: jest.fn(async (_cfg, stage) => {
      calls.push(`stage:${stage.name}:${stage.phase}:${stage.target ?? "null"}`);
      return options.stageImpl ? options.stageImpl(stage) : `log ${stage.name}`;
    }),
    releaseBuildResources: jest.fn(async (reason: string) => {
      calls.push(`release:${reason}`);
      return { released: true };
    }),
    cancelBuild: jest.fn(async () => {
      calls.push("cancel");
      return { cancelled: true };
    }),
    startStaging: jest.fn(async () => {
      calls.push("staging");
      return "staging log";
    }),
    imageId: jest.fn(async () => {
      imageIdCalls += 1;
      calls.push(`image:${imageIdCalls}`);
      return imageIdCalls === 1 ? null : IMAGE_ID;
    }),
    containerImageId: jest.fn(async () => IMAGE_ID),
  };
  const preflight: SequentialPhasePreflight = {
    waitForSafeHost: jest.fn(async (opts: { phase?: string }) => {
      calls.push(`wait:${opts.phase ?? "?"}`);
      return { safe: true, reason: null, waitedSec: 0, attempts: 1 };
    }),
  };
  const runner = new SequentialDeployRunner(orchestrator, preflight, (options.watchdog ?? null) as never);
  return { runner, orchestrator, preflight, calls };
}

function input() {
  return {
    config: config(),
    productionLimitMb: 1024,
    productionContainerName: "korrelo-mesatta-proj",
    buildRequirementMb: 1536,
    stagingRequirementMb: 768,
    buildOnly: true,
    log: jest.fn(),
  };
}

describe("SequentialDeployRunner - build em etapas cacheaveis", () => {
  it("executa cada etapa, libera o builder e reavalia o host entre etapas; nao usa build legado", async () => {
    const { runner, orchestrator, calls } = harness();

    const result = await runner.prepare(input());

    expect(orchestrator.buildCandidate).not.toHaveBeenCalled();
    expect(orchestrator.buildLowMemoryStage).toHaveBeenCalledTimes(3);
    expect(orchestrator.releaseBuildResources).toHaveBeenCalledTimes(3);
    expect(calls.filter((c) => c.startsWith("stage:"))).toEqual([
      "stage:compile:cacheonly:lowmem-compile",
      "stage:generate:cacheonly:lowmem-generate",
      "stage:image:final:runner",
    ]);
    expect(calls.filter((c) => c.startsWith("wait:build"))).toHaveLength(3);
    expect(result.imageId).toBe(IMAGE_ID);
    expect(result.buildLog).toContain("[build-stage] name=compile");
    expect(result.buildLog).toContain("[build-stage] name=generate");
    expect(result.buildLog).toContain("[build-stage] name=image");
    expect(result.buildLog).toContain("[build] telemetria:");
    expect(result.buildTelemetry?.outcome).toBe("completed");
  });

  it("falha em preflight entre etapas preserva logs concluidos e nao chama imagem/staging", async () => {
    const { runner, orchestrator, preflight } = harness();
    let waits = 0;
    preflight.waitForSafeHost = jest.fn(async () => {
      waits += 1;
      return waits === 2
        ? { safe: false, reason: "MemAvailable baixo", waitedSec: 180, attempts: 30 }
        : { safe: true, reason: null, waitedSec: 0, attempts: 1 };
    });

    await expect(runner.prepare(input())).rejects.toMatchObject({
      phase: "preflight-build",
      buildLog: expect.stringContaining("[build-stage] name=compile"),
    });
    expect(orchestrator.buildLowMemoryStage).toHaveBeenCalledTimes(1);
    expect(orchestrator.releaseBuildResources).toHaveBeenCalledTimes(1);
    expect(orchestrator.startStaging).not.toHaveBeenCalled();
  });

  it("watchdog cancelando uma etapa preserva logs/etapa exata e etapas anteriores", async () => {
    let starts = 0;
    const watchdog = {
      start: (opts: { onCritical: (reason: string) => Promise<void> }) => {
        starts += 1;
        if (starts === 2) void opts.onCritical("PSI memoria critico");
        return { stop: jest.fn(), tripped: () => (starts === 2 ? "PSI memoria critico" : null) };
      },
    };
    const { runner, orchestrator } = harness({
      watchdog,
      stageImpl: async (stage) => {
        if (stage.name === "compile") return "compile log ok";
        throw new Error("saida parcial da etapa generate");
      },
    });

    let caught: SequentialDeployError | null = null;
    try {
      await runner.prepare(input());
    } catch (error) {
      caught = error as SequentialDeployError;
    }
    expect(caught).toBeInstanceOf(SequentialDeployError);
    expect(caught!.phase).toBe("build");
    expect(caught!.message).toMatch(/etapa generate/);
    expect(caught!.buildLog).toContain("compile log ok");
    expect(caught!.buildLog).toContain("saida parcial da etapa generate");
    expect(caught!.buildLog).toMatch(/name=generate[\s\S]*status=cancelled/);
    expect(orchestrator.cancelBuild).toHaveBeenCalled();
    expect(orchestrator.releaseBuildResources).toHaveBeenCalledTimes(1); // compile liberado antes do cancelamento
    expect(orchestrator.startStaging).not.toHaveBeenCalled();
  });

  it("watchdog cancelando durante etapa que ainda resolve nao pode seguir como sucesso", async () => {
    let starts = 0;
    const watchdog = {
      start: (opts: { onCritical: (reason: string) => Promise<void> }) => {
        starts += 1;
        if (starts === 2) void opts.onCritical("PSI memoria critico");
        return { stop: jest.fn(), tripped: () => (starts === 2 ? "PSI memoria critico" : null) };
      },
    };
    const { runner, orchestrator } = harness({
      watchdog,
      stageImpl: async (stage) => {
        if (stage.name === "generate") await new Promise((resolve) => setTimeout(resolve, 5));
        return `${stage.name} output`;
      },
    });
    orchestrator.cancelBuild = jest.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { cancelled: true };
    });

    let caught: SequentialDeployError | null = null;
    try {
      await runner.prepare(input());
    } catch (error) {
      caught = error as SequentialDeployError;
    }
    expect(caught).toBeInstanceOf(SequentialDeployError);
    expect(caught!.phase).toBe("build");
    expect(caught!.message).toMatch(/etapa generate/);
    expect(caught!.buildLog).toContain("compile output");
    expect(caught!.buildLog).toMatch(/name=generate[\s\S]*status=cancelled/);
    expect(orchestrator.cancelBuild).toHaveBeenCalled();
    expect(orchestrator.startStaging).not.toHaveBeenCalled();
  });

  it("erro TypeScript em etapa falha o build, preserva saida e nao gera imagem/staging", async () => {
    const { runner, orchestrator } = harness({
      stageImpl: async (stage) => {
        if (stage.name === "compile") return "compile ok";
        if (stage.name === "typecheck") {
          throw new Error("TS2322 src/bad.ts:1:14 Type 'string' is not assignable to type 'number'.");
        }
        return "other ok";
      },
    });
    const cfg = config();
    cfg.lowMemoryStaged = {
      version: 1,
      stages: [
        { name: "compile", target: "lowmem-compile" },
        { name: "typecheck", target: "lowmem-typecheck" },
      ],
      finalTarget: "runner",
    };
    let caught: SequentialDeployError | null = null;
    try {
      await runner.prepare({ ...input(), config: cfg });
    } catch (error) {
      caught = error as SequentialDeployError;
    }
    expect(caught).toBeInstanceOf(SequentialDeployError);
    expect(caught!.phase).toBe("build");
    expect(caught!.message).toMatch(/etapa typecheck/);
    expect(caught!.buildLog).toContain("TS2322");
    expect(caught!.buildLog).toContain("compile ok");
    expect(caught!.buildLog).toMatch(/name=typecheck[\s\S]*status=failed/);
    expect(orchestrator.startStaging).not.toHaveBeenCalled();
  });
});
