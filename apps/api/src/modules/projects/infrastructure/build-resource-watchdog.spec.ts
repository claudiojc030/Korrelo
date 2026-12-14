import { BuildResourceWatchdog } from "./build-resource-watchdog";
import type { BuildCgroupSample } from "./build-cgroup";
import { safeHostResourceProvider } from "../../../infrastructure/host-resources";

function provider(overrides: Parameters<typeof safeHostResourceProvider>[0]) {  return safeHostResourceProvider({
    memAvailableMb: 4096,
    load1: 0.1,
    swapActivity: { available: true, swapInDelta: 0, swapOutDelta: 0 },
    memoryPressure: { available: true, someAvg10: 0, fullAvg10: 0 },
    cpuPressure: { available: true, someAvg10: 0, fullAvg10: 0 },
    diskFreeMb: 20 * 1024,
    ...overrides,
  });
}

function cpuSequence(values: Array<{ some: number; full: number }>) {
  const base = provider({});
  let index = 0;
  return {
    ...base,
    async getCpuPressure() {
      const value = values[Math.min(index, values.length - 1)] ?? { some: 0, full: 0 };
      index += 1;
      return { available: true, someAvg10: value.some, fullAvg10: value.full };
    },
  };
}

function memorySequence(values: Array<{ some: number; full: number }>) {
  const base = provider({});
  let index = 0;
  return {
    ...base,
    async getMemoryPressure() {
      const value = values[Math.min(index, values.length - 1)] ?? { some: 0, full: 0 };
      index += 1;
      return { available: true, someAvg10: value.some, fullAvg10: value.full };
    },
  };
}

function cgroup(overrides: Partial<BuildCgroupSample> = {}): BuildCgroupSample {  return {
    available: true,
    containerId: "builder-container",
    cgroupPath: "/sys/fs/cgroup/system.slice/docker-builder.scope",
    memoryCurrentMb: 700,
    memoryPeakMb: 950,
    memoryMaxMb: 1024,
    memoryHighMb: null,
    memoryEvents: { low: 0, high: 1, max: 0, oom: 0, oomKill: 0, oomGroupKill: 0 },
    memoryPressure: { available: true, someAvg10: 20, fullAvg10: 8 },
    cpuStat: { usageUsec: 1_000_000, nrPeriods: 100, nrThrottled: 20, throttledUsec: 500_000 },
    ...overrides,
  };
}

function memSequence(values: number[]) {
  const base = provider({});
  let index = 0;
  return {
    ...base,
    async getMemInfo() {
      const memAvailableMb = values[Math.min(index, values.length - 1)] ?? values[values.length - 1];
      index += 1;
      return { memTotalMb: 4096, memAvailableMb, swapTotalMb: 2048, swapUsedMb: 0 };
    },
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate() && Date.now() - startedAt < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("BuildResourceWatchdog", () => {
  const watchdog = new BuildResourceWatchdog();

  it("dispara cancelamento com MemAvailable abaixo do piso", async () => {
    let reason = "";
    const handle = watchdog.start({
      provider: provider({ memAvailableMb: 800 }),
      minimumMemAvailableMb: 1200,
      consecutiveBreaches: 1,
      intervalMs: 5,
      onCritical: (value) => {
        reason = value;
      },
    });

    await waitUntil(() => reason.length > 0);
    handle.stop();

    expect(reason).toContain("MemAvailable 800 MB");
    expect(handle.tripped()).toContain("MemAvailable");
  });

  it("dispara com PSI de memória corroborado por MemAvailable perto do piso", async () => {
    let reason = "";
    const handle = watchdog.start({
      provider: provider({
        memAvailableMb: 1300,
        memoryPressure: { available: true, someAvg10: 20, fullAvg10: 10 },
      }),
      minimumMemAvailableMb: 1200,
      memoryConsecutiveBreaches: 1,
      intervalMs: 5,
      onCritical: (value) => {
        reason = value;
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    handle.stop();

    expect(reason).toContain("PSI memória");
    expect(reason).toContain("MemAvailable=1300");
  });

  it("não cancela com PSI de memória baixo do incidente (1.48/1.33)", async () => {
    const onCritical = jest.fn();
    const handle = watchdog.start({
      provider: provider({
        memoryPressure: { available: true, someAvg10: 1.48, fullAvg10: 1.33 },
      }),
      minimumMemAvailableMb: 1200,
      intervalMs: 5,
      onCritical,
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    handle.stop();

    expect(onCritical).not.toHaveBeenCalled();
  });

  it("não cancela com pico transitório de PSI de memória", async () => {
    const onCritical = jest.fn();
    const handle = watchdog.start({
      provider: memorySequence([
        { some: 20, full: 10 },
        { some: 0, full: 0 },
        { some: 0, full: 0 },
      ]),
      minimumMemAvailableMb: 1200,
      intervalMs: 5,
      onCritical,
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    handle.stop();

    expect(onCritical).not.toHaveBeenCalled();
  });

  it("cancela com PSI de memória sustentado corroborado pelo host", async () => {
    let reason = "";
    const handle = watchdog.start({
      provider: provider({
        memAvailableMb: 1300,
        memoryPressure: { available: true, someAvg10: 20, fullAvg10: 10 },
      }),
      minimumMemAvailableMb: 1200,
      intervalMs: 5,
      onCritical: (value) => {
        reason = value;
      },
    });

    await waitUntil(() => reason.length > 0);
    handle.stop();

    expect(reason).toContain("PSI memória");
  });

  it("não cancela com PSI global alto confinado ao builder", async () => {
    jest.useFakeTimers();
    try {
      const onCritical = jest.fn();
      const handle = watchdog.start({
        provider: provider({
          memAvailableMb: 2800,
          memoryPressure: { available: true, someAvg10: 22.77, fullAvg10: 13.77 },
        }),
        cgroupProvider: async () => cgroup(),
        minimumMemAvailableMb: 1200,
        memoryConsecutiveBreaches: 3,
        intervalMs: 5,
        onCritical,
      });

      // 30ms = até 6 ticks + amostra inicial; muito abaixo das 15 amostras
      // exigidas pelo caminho de PSI crítico persistente (que tem teste próprio).
      await jest.advanceTimersByTimeAsync(30);
      handle.stop();

      expect(onCritical).not.toHaveBeenCalled();
      expect(handle.telemetry().builder.peakMemoryMb).toBe(700);
      expect(handle.telemetry().builder.cgroupPeakMemoryMb).toBe(950);
    } finally {
      jest.useRealTimers();
    }
  });

  it("cancela por PSI global crítico persistente mesmo sem cgroup", async () => {
    let reason = "";
    const handle = watchdog.start({
      provider: provider({
        memAvailableMb: 2800,
        memoryPressure: { available: true, someAvg10: 25, fullAvg10: 15 },
      }),
      minimumMemAvailableMb: 1200,
      memoryCriticalBreaches: 3,
      intervalMs: 5,
      onCritical: (value) => {
        reason = value;
      },
    });

    await waitUntil(() => reason.includes("crítico persistente"));
    handle.stop();

    expect(reason).toContain("PSI memória full crítico persistente");
  });

  it("cancela por PSI global quando MemAvailable está caindo", async () => {
    let reason = "";
    const handle = watchdog.start({
      provider: {
        ...memSequence([2800, 2700, 2550, 2500, 2500]),
        async getMemoryPressure() {
          return { available: true, someAvg10: 20, fullAvg10: 10 };
        },
      },
      minimumMemAvailableMb: 1200,
      memoryConsecutiveBreaches: 3,
      intervalMs: 5,
      onCritical: (value) => {
        reason = value;
      },
    });

    await waitUntil(() => reason.length > 0);
    handle.stop();

    expect(reason).toContain("PSI memória");
  });

  it("não cancela por OOM histórico de um build anterior", async () => {
    const onCritical = jest.fn();
    const handle = watchdog.start({
      provider: provider({ memAvailableMb: 2800 }),
      cgroupProvider: async () =>
        cgroup({
          memoryEvents: { low: 0, high: 0, max: 50, oom: 9, oomKill: 9, oomGroupKill: 9 },
        }),
      minimumMemAvailableMb: 1200,
      consecutiveBreaches: 1,
      intervalMs: 5,
      onCritical,
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    handle.stop();

    expect(onCritical).not.toHaveBeenCalled();
    expect(handle.telemetry().builder.oomKillEvents).toBe(0);
  });

  it("classifica saturação do builder quando o cgroup está no teto", async () => {
    let reason = "";
    const handle = watchdog.start({
      provider: provider({
        memAvailableMb: 2800,
        memoryPressure: { available: true, someAvg10: 25, fullAvg10: 15 },
      }),
      cgroupProvider: async () =>
        cgroup({
          memoryCurrentMb: 1000,
          memoryMaxMb: 1024,
          memoryPressure: { available: true, someAvg10: 25, fullAvg10: 15 },
        }),
      minimumMemAvailableMb: 1200,
      memoryCriticalBreaches: 3,
      intervalMs: 5,
      onCritical: (value) => {
        reason = value;
      },
    });

    await waitUntil(() => reason.length > 0);
    handle.stop();

    expect(handle.telemetry().diagnosis).toBe("builder_memory_saturation");
  });

  it("cancela quando o builder sofre OOM", async () => {
    let reason = "";
    let calls = 0;
    const handle = watchdog.start({
      provider: provider({ memAvailableMb: 2800 }),
      cgroupProvider: async () => {
        calls += 1;
        return calls === 1
          ? cgroup({ memoryEvents: { low: 0, high: 0, max: 0, oom: 0, oomKill: 0, oomGroupKill: 0 } })
          : cgroup({
              memoryEvents: { low: 0, high: 0, max: 3, oom: 2, oomKill: 1, oomGroupKill: 1 },
            });
      },
      minimumMemAvailableMb: 1200,
      consecutiveBreaches: 1,
      intervalMs: 5,
      onCritical: (value) => {
        reason = value;
      },
    });

    await waitUntil(() => reason.length > 0);
    handle.stop();

    expect(reason).toContain("OOM no builder");
    expect(handle.telemetry().builder.oomKillEvents).toBeGreaterThan(0);
    expect(handle.telemetry().diagnosis).toBe("builder_oom");
  });

  it("dispara com atividade de swap acima do limite, sem depender de load", async () => {
    let reason = "";
    const handle = watchdog.start({
      provider: provider({
        load1: 0.1,
        swapActivity: { available: true, swapInDelta: 400, swapOutDelta: 400 },
      }),
      minimumMemAvailableMb: 1200,
      consecutiveBreaches: 1,
      intervalMs: 5,
      onCritical: (value) => {
        reason = value;
      },
    });

    await waitUntil(() => reason.length > 0);
    handle.stop();

    expect(reason).toContain("swap in/out");
    expect(reason).not.toContain("load1");
  });

  it("não cancela por pico transitório de load1 em 1 vCPU", async () => {
    const onCritical = jest.fn();
    const handle = watchdog.start({
      provider: provider({ load1: 1.73, cpuPressure: { available: true, someAvg10: 2, fullAvg10: 0 } }),
      minimumMemAvailableMb: 1200,
      consecutiveBreaches: 2,
      intervalMs: 5,
      onCritical,
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    handle.stop();

    expect(onCritical).not.toHaveBeenCalled();
  });

  it("não cancela com o PSI de CPU real do incidente (some=60.7 full=0)", async () => {
    const onCritical = jest.fn();
    const handle = watchdog.start({
      provider: provider({
        cpuPressure: { available: true, someAvg10: 60.7, fullAvg10: 0 },
      }),
      minimumMemAvailableMb: 1200,
      intervalMs: 5,
      onCritical,
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    handle.stop();

    expect(onCritical).not.toHaveBeenCalled();
  });

  it("não cancela com CPU some alto esperado durante build em 1 vCPU", async () => {
    const onCritical = jest.fn();
    const handle = watchdog.start({
      provider: cpuSequence([
        { some: 65, full: 0 },
        { some: 70, full: 0 },
        { some: 68, full: 0 },
        { some: 72, full: 0 },
      ]),
      minimumMemAvailableMb: 1200,
      intervalMs: 5,
      onCritical,
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    handle.stop();

    expect(onCritical).not.toHaveBeenCalled();
  });

  it("cancela com PSI de CPU full sustentado (indisponibilidade real)", async () => {
    let reason = "";
    const handle = watchdog.start({
      provider: cpuSequence([
        { some: 90, full: 20 },
        { some: 95, full: 25 },
        { some: 98, full: 30 },
        { some: 99, full: 30 },
      ]),
      minimumMemAvailableMb: 1200,
      cpuConsecutiveBreaches: 3,
      intervalMs: 5,
      onCritical: (value) => {
        reason = value;
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    handle.stop();

    expect(reason).toContain("PSI CPU");
    expect(reason).toContain("full=");
    expect(reason).not.toContain("PSI memória");
  });

  it("não cancela com pico transitório de PSI de CPU full", async () => {
    const onCritical = jest.fn();
    const handle = watchdog.start({
      provider: cpuSequence([
        { some: 90, full: 30 },
        { some: 20, full: 0 },
        { some: 10, full: 0 },
        { some: 5, full: 0 },
      ]),
      minimumMemAvailableMb: 1200,
      cpuConsecutiveBreaches: 3,
      intervalMs: 5,
      onCritical,
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    handle.stop();

    expect(onCritical).not.toHaveBeenCalled();
  });

  it("não cancela quando a pressão de CPU recupera antes da janela", async () => {
    const onCritical = jest.fn();
    const handle = watchdog.start({
      provider: cpuSequence([
        { some: 90, full: 20 },
        { some: 90, full: 20 },
        { some: 10, full: 0 },
        { some: 90, full: 20 },
        { some: 10, full: 0 },
      ]),
      minimumMemAvailableMb: 1200,
      cpuConsecutiveBreaches: 4,
      intervalMs: 5,
      onCritical,
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    handle.stop();

    expect(onCritical).not.toHaveBeenCalled();
  });

  it("não dispara em host saudável", async () => {
    const onCritical = jest.fn();
    const handle = watchdog.start({
      provider: provider({}),
      minimumMemAvailableMb: 1200,
      consecutiveBreaches: 1,
      intervalMs: 5,
      onCritical,
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    handle.stop();

    expect(onCritical).not.toHaveBeenCalled();
    expect(handle.tripped()).toBeNull();
  });

  it("exige amostras consecutivas antes de cancelar", async () => {
    let calls = 0;
    const handle = watchdog.start({
      provider: provider({ memAvailableMb: 800 }),
      minimumMemAvailableMb: 1200,
      consecutiveBreaches: 3,
      intervalMs: 5,
      onCritical: () => {
        calls += 1;
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 8));
    expect(calls).toBe(0);
    await waitUntil(() => calls === 1);
    handle.stop();
    expect(calls).toBe(1);
  });
});
