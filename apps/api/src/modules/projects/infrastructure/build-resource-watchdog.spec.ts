import { BuildResourceWatchdog } from "./build-resource-watchdog";
import { safeHostResourceProvider } from "../../../infrastructure/host-resources";

function provider(overrides: Parameters<typeof safeHostResourceProvider>[0]) {
  return safeHostResourceProvider({
    memAvailableMb: 4096,
    load1: 0.1,
    swapActivity: { available: true, swapInDelta: 0, swapOutDelta: 0 },
    memoryPressure: { available: true, someAvg10: 0, fullAvg10: 0 },
    cpuPressure: { available: true, someAvg10: 0, fullAvg10: 0 },
    diskFreeMb: 20 * 1024,
    ...overrides,
  });
}

function cpuSequence(values: number[]) {
  const base = provider({});
  let index = 0;
  return {
    ...base,
    async getCpuPressure() {
      const value = values[Math.min(index, values.length - 1)] ?? 0;
      index += 1;
      return { available: true, someAvg10: value, fullAvg10: 0 };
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

    await new Promise((resolve) => setTimeout(resolve, 20));
    handle.stop();

    expect(reason).toContain("MemAvailable 800 MB");
    expect(handle.tripped()).toContain("MemAvailable");
  });

  it("dispara com PSI de memória em pressão", async () => {
    let reason = "";
    const handle = watchdog.start({
      provider: provider({
        memoryPressure: { available: true, someAvg10: 20, fullAvg10: 10 },
      }),
      minimumMemAvailableMb: 1200,
      memoryConsecutiveBreaches: 1,
      intervalMs: 5,
      onCritical: (value) => {
        reason = value;
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    handle.stop();

    expect(reason).toContain("PSI memória");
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

  it("cancela com PSI de memória sustentado", async () => {
    let reason = "";
    const handle = watchdog.start({
      provider: provider({
        memoryPressure: { available: true, someAvg10: 20, fullAvg10: 10 },
      }),
      minimumMemAvailableMb: 1200,
      intervalMs: 5,
      onCritical: (value) => {
        reason = value;
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 70));
    handle.stop();

    expect(reason).toContain("PSI memória");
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

    await new Promise((resolve) => setTimeout(resolve, 20));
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

  it("cancela com PSI de CPU sustentado", async () => {
    let reason = "";
    const handle = watchdog.start({
      provider: cpuSequence([70, 70, 70, 70]),
      minimumMemAvailableMb: 1200,
      consecutiveBreaches: 2,
      intervalMs: 5,
      onCritical: (value) => {
        reason = value;
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    handle.stop();

    expect(reason).toContain("PSI CPU");
  });

  it("não cancela com pico transitório de PSI de CPU", async () => {
    const onCritical = jest.fn();
    const handle = watchdog.start({
      provider: cpuSequence([70, 0, 0, 0]),
      minimumMemAvailableMb: 1200,
      consecutiveBreaches: 2,
      intervalMs: 5,
      onCritical,
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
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
    await new Promise((resolve) => setTimeout(resolve, 25));
    handle.stop();
    expect(calls).toBe(1);
  });
});
