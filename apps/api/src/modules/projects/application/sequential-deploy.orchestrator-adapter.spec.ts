import type { ContainerOrchestrator } from "../domain/container-orchestrator";
import { adaptContainerOrchestrator } from "./sequential-deploy.orchestrator-adapter";

function sample() {
  return {
    available: true,
    containerId: "builder-id",
    cgroupPath: "/sys/fs/cgroup/system.slice/docker-builder.scope",
    memoryCurrentMb: 700,
    memoryPeakMb: 900,
    memoryMaxMb: 1024,
    memoryHighMb: null,
    memoryEvents: { low: 0, high: 0, max: 0, oom: 0, oomKill: 0, oomGroupKill: 0 },
    memoryPressure: { available: true, someAvg10: 1, fullAvg10: 0 },
    cpuStat: { usageUsec: 1, nrPeriods: 1, nrThrottled: 0, throttledUsec: 0 },
  };
}

describe("adaptContainerOrchestrator", () => {
  it("encaminha readBuildCgroup e imageMetadata (regressão do Build Only)", async () => {
    const cgroup = sample();
    const readBuildCgroup = jest.fn(async () => cgroup);
    const imageMetadata = jest.fn(async () => ({
      imageId: "sha256:abc",
      labels: { "korrelo.projectId": "p" },
      architecture: "amd64",
      os: "linux",
    }));

    const adapted = adaptContainerOrchestrator({
      readBuildCgroup,
      imageMetadata,
    } as unknown as ContainerOrchestrator);

    expect(adapted.readBuildCgroup).toBeDefined();
    await expect(adapted.readBuildCgroup?.()).resolves.toBe(cgroup);
    expect(readBuildCgroup).toHaveBeenCalledTimes(1);
    await expect(adapted.imageMetadata?.("ref")).resolves.toMatchObject({ imageId: "sha256:abc" });
    expect(imageMetadata).toHaveBeenCalledWith("ref");
  });

  it("não inventa dados quando o orquestrador não oferece leitura", async () => {
    const adapted = adaptContainerOrchestrator({} as unknown as ContainerOrchestrator);
    await expect(adapted.readBuildCgroup?.()).resolves.toBeNull();
    expect(adapted.imageMetadata).toBeUndefined();
  });
});
