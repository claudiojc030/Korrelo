import { BuildResourceWatchdog } from "./build-resource-watchdog";
import { safeHostResourceProvider } from "../../../infrastructure/host-resources";

function provider(overrides: Parameters<typeof safeHostResourceProvider>[0]) {
  return safeHostResourceProvider({
    memAvailableMb: 4096,
    load1: 0.1,
    swapActivity: { available: true, swapInDelta: 0, swapOutDelta: 0 },
    memoryPressure: { available: true, someAvg10: 0, fullAvg10: 0 },
    diskFreeMb: 20 * 1024,
    ...overrides,
  });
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
        memoryPressure: { available: true, someAvg10: 4, fullAvg10: 0.5 },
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

    expect(reason).toContain("PSI memória");
  });

  it("dispara com load e atividade de swap acima do limite", async () => {
    let reason = "";
    const handle = watchdog.start({
      provider: provider({
        load1: 2.5,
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

    expect(reason).toContain("load1");
    expect(reason).toContain("swap in/out");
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
