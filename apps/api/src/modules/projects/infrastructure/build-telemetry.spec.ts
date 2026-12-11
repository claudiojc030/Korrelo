import type { HostResources } from "../../../infrastructure/host-resources";
import type { BuildCgroupSample } from "./build-cgroup";
import { BuildTelemetryRecorder, formatBuildTelemetry } from "./build-telemetry";

function host(overrides: Partial<HostResources> = {}): HostResources {
  return {
    memAvailableMb: 2800,
    memTotalMb: 4096,
    swapUsedMb: 0,
    swapTotalMb: 2048,
    load1: 0.5,
    load5: 0.5,
    load15: 0.5,
    diskAvailableMb: 20_000,
    swapActivity: { available: true, swapInDelta: 0, swapOutDelta: 0 },
    memoryPressure: { available: true, someAvg10: 12, fullAvg10: 4 },
    cpuPressure: { available: true, someAvg10: 30, fullAvg10: 1 },
    ...overrides,
  };
}

function cgroup(overrides: Partial<BuildCgroupSample> = {}): BuildCgroupSample {
  return {
    available: true,
    containerId: "builder-id",
    cgroupPath: "/sys/fs/cgroup/system.slice/docker-builder.scope",
    memoryCurrentMb: 700,
    memoryPeakMb: 950,
    memoryMaxMb: 1024,
    memoryHighMb: null,
    memoryEvents: { low: 0, high: 2, max: 0, oom: 0, oomKill: 0, oomGroupKill: 0 },
    memoryPressure: { available: true, someAvg10: 20, fullAvg10: 8 },
    cpuStat: { usageUsec: 1_000, nrPeriods: 10, nrThrottled: 2, throttledUsec: 500 },
    ...overrides,
  };
}

describe("BuildTelemetryRecorder", () => {
  it("agrega picos de host e builder", () => {
    let now = 1_000;
    const recorder = new BuildTelemetryRecorder({ now: () => now });
    recorder.record({
      resources: host({ memAvailableMb: 2800, memoryPressure: { available: true, someAvg10: 12, fullAvg10: 4 } }),
      cgroup: cgroup({ memoryPeakMb: 900, memoryPressure: { available: true, someAvg10: 20, fullAvg10: 8 } }),
    });
    now = 2_000;
    recorder.record({
      resources: host({
        memAvailableMb: 2400,
        memoryPressure: { available: true, someAvg10: 25, fullAvg10: 13 },
        cpuPressure: { available: true, someAvg10: 40, fullAvg10: 9 },
        swapActivity: { available: true, swapInDelta: 100, swapOutDelta: 200 },
      }),
      cgroup: cgroup({
        memoryCurrentMb: 1000,
        memoryPeakMb: 1100,
        memoryPressure: { available: true, someAvg10: 30, fullAvg10: 12 },
        memoryEvents: { low: 0, high: 5, max: 2, oom: 1, oomKill: 1, oomGroupKill: 1 },
        cpuStat: { usageUsec: 2_000, nrPeriods: 20, nrThrottled: 8, throttledUsec: 2_000 },
      }),
    });
    now = 3_000;
    recorder.finish("cancelled", "OOM no builder", "builder_oom", "oom_kill=1");

    const summary = recorder.summary();
    expect(summary.durationMs).toBe(2_000);
    expect(summary.samples).toBe(2);
    expect(summary.outcome).toBe("cancelled");
    expect(summary.cancelReason).toBe("OOM no builder");
    expect(summary.diagnosis).toBe("builder_oom");
    expect(summary.diagnosisDetail).toBe("oom_kill=1");
    expect(summary.host.minMemAvailableMb).toBe(2400);
    expect(summary.host.maxMemoryPsiFull).toBe(13);
    expect(summary.host.maxCpuPsiFull).toBe(9);
    expect(summary.host.maxSwapActivityPages).toBe(300);
    expect(summary.builder.peakMemoryMb).toBe(1000);
    expect(summary.builder.cgroupPeakMemoryMb).toBe(1100);
    expect(summary.builder.maxMemoryMb).toBe(1024);
    expect(summary.builder.oomKillEvents).toBe(1);
    expect(summary.builder.oomObserved).toBe(true);
    expect(summary.builder.samplesAvailable).toBe(2);
    expect(summary.builder.samplesUnavailable).toBe(0);
    expect(summary.builder.maxThrottledUsec).toBe(2_000);
    expect(formatBuildTelemetry(summary)).toContain('"outcome":"cancelled"');
  });

  it("registra identidade e limites do perfil no resumo", () => {
    const recorder = new BuildTelemetryRecorder({
      now: () => 1,
      build: {
        profile: "extended",
        memoryMb: 1280,
        cpuPercent: 60,
        swapMb: 0,
        pidsLimit: 256,
        builderName: "korrelo-buildkit-v3-1280m-60p-1j",
        legacyOverride: false,
      },
    });
    recorder.record({ resources: host(), cgroup: cgroup() });
    const summary = recorder.summary();

    expect(summary.build).toMatchObject({
      profile: "extended",
      memoryMb: 1280,
      cpuPercent: 60,
      swapMb: 0,
      pidsLimit: 256,
      builderName: "korrelo-buildkit-v3-1280m-60p-1j",
      builderId: "builder-id",
    });
  });

  it("mantém resumo válido quando o cgroup está indisponível", () => {
    const recorder = new BuildTelemetryRecorder({ now: () => 1 });
    recorder.record({
      resources: host(),
      cgroup: { ...cgroup(), available: false, containerId: null, cgroupPath: null },
    });
    recorder.finish("completed");

    const summary = recorder.summary();
    expect(summary.builder.available).toBe(false);
    expect(summary.builder.peakMemoryMb).toBeNull();
    expect(summary.builder.oomObserved).toBe(false);
    expect(summary.builder.oomKillEvents).toBeNull();
    expect(summary.builder.samplesUnavailable).toBe(1);
    expect(summary.builder.unavailableReason).toBe("read_failed");
    expect(summary.host.minMemAvailableMb).toBe(2800);
  });

  it("registra motivo sanitizado e não trata OOM=0 como comprovado", () => {
    const recorder = new BuildTelemetryRecorder({ now: () => 1 });
    recorder.record({
      resources: host(),
      cgroup: {
        ...cgroup(),
        available: false,
        reason: "permission_denied",
        detail: "memory.current:EACCES",
      },
    });
    const summary = recorder.summary();

    expect(summary.builder.available).toBe(false);
    expect(summary.builder.unavailableReason).toBe("permission_denied");
    expect(summary.builder.unavailableDetail).toBe("memory.current:EACCES");
    expect(summary.builder.oomKillEvents).toBeNull();
  });

  it("distingue indisponibilidade temporária de definitiva", () => {
    const recorder = new BuildTelemetryRecorder({ now: () => 1 });
    recorder.record({
      resources: host(),
      cgroup: { ...cgroup(), available: false, reason: "container_not_found" },
    });
    recorder.record({
      resources: host(),
      cgroup: cgroup(),
    });
    const summary = recorder.summary();

    expect(summary.builder.available).toBe(true);
    expect(summary.builder.samplesAvailable).toBe(1);
    expect(summary.builder.samplesUnavailable).toBe(1);
    expect(summary.builder.unavailableReason).toBe("container_not_found");
  });
});
