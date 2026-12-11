import * as path from "node:path";
import {
  BuildCgroupReader,
  parseCpuStat,
  parseMemoryEvents,
} from "./build-cgroup";

function files(entries: Record<string, string>) {
  return async (filePath: string) => {
    if (!(filePath in entries)) {
      const error = new Error(`ENOENT: ${filePath}`) as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    }
    return entries[filePath];
  };
}

function inspector(overrides: { running?: boolean; name?: string; missing?: boolean } = {}) {
  return async (args: string[]) => {
    if (args[0] !== "inspect") {
      return { exitCode: 1, stdout: "", stderr: "unsupported", timedOut: false };
    }
    if (overrides.missing) {
      return { exitCode: 1, stdout: "", stderr: "Error: No such object: builder", timedOut: false };
    }
    const name = overrides.name ?? "/buildx_buildkit_builder0";
    const running = overrides.running === false ? "false" : "true";
    return {
      exitCode: 0,
      stdout: `builder-id|4242|${running}|${name}\n`,
      stderr: "",
      timedOut: false,
    };
  };
}

describe("BuildCgroupReader", () => {
  const root = path.join(path.sep, "sys", "fs", "cgroup");
  const cgroupPath = path.join(root, "system.slice", "docker-builder.scope");

  function reader(overrides: Record<string, string> = {}) {
    const entries: Record<string, string> = {
      "/proc/4242/cgroup": "0::/system.slice/docker-builder.scope\n",
      [path.join(cgroupPath, "memory.current")]: "734003200\n",
      [path.join(cgroupPath, "memory.peak")]: "1017118720\n",
      [path.join(cgroupPath, "memory.max")]: "1073741824\n",
      [path.join(cgroupPath, "memory.high")]: "805306368\n",
      [path.join(cgroupPath, "memory.events")]:
        "low 0\nhigh 12\nmax 3\noom 1\noom_kill 1\noom_group_kill 0\n",
      [path.join(cgroupPath, "memory.pressure")]:
        "some avg10=18.50 avg60=9.00 avg300=2.00 total=123\nfull avg10=6.25 avg60=1.00 avg300=0.10 total=45\n",
      [path.join(cgroupPath, "cpu.stat")]:
        "usage_usec 5000000\nuser_usec 4000000\nsystem_usec 1000000\nnr_periods 100\nnr_throttled 40\nthrottled_usec 2500000\n",
      ...overrides,
    };
    return new BuildCgroupReader({
      containerName: "buildx_buildkit_builder0",
      cgroupRoot: root,
      platform: "linux",
      readFile: files(entries),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      command: inspector() as any,
    });
  }

  it("lê memória, OOM, PSI e throttling do cgroup do builder", async () => {
    const sample = await reader().sample();

    expect(sample.available).toBe(true);
    expect(sample.containerId).toBe("builder-id");
    expect(sample.memoryCurrentMb).toBe(700);
    expect(sample.memoryPeakMb).toBe(970);
    expect(sample.memoryMaxMb).toBe(1024);
    expect(sample.memoryHighMb).toBe(768);
    expect(sample.memoryEvents?.oomKill).toBe(1);
    expect(sample.memoryPressure.someAvg10).toBe(18.5);
    expect(sample.memoryPressure.fullAvg10).toBe(6.25);
    expect(sample.cpuStat?.nrThrottled).toBe(40);
    expect(sample.cpuStat?.throttledUsec).toBe(2_500_000);
  });

  it("retorna indisponível quando o container do builder não existe", async () => {
    const missing = new BuildCgroupReader({
      containerName: "ausente",
      cgroupRoot: root,
      platform: "linux",
      readFile: files({}),
      command: inspector({ missing: true }),
    });

    const sample = await missing.sample();
    expect(sample.available).toBe(false);
    expect(sample.reason).toBe("container_not_found");
    expect(sample.memoryEvents).toBeNull();
  });

  it("trata memory.max=max como sem teto e não quebra parse", async () => {
    const sample = await reader({
      [path.join(cgroupPath, "memory.max")]: "max\n",
    }).sample();
    expect(sample.memoryMaxMb).toBeNull();
  });

  it("sobe do sub-cgroup init para o scope do container", async () => {
    const entries: Record<string, string> = {
      "/proc/4242/cgroup": "0::/system.slice/docker-builder.scope/init\n",
      [path.join(cgroupPath, "memory.current")]: "734003200\n",
      [path.join(cgroupPath, "memory.max")]: "1073741824\n",
      [path.join(cgroupPath, "memory.events")]: "oom_kill 0\n",
    };
    const sample = await new BuildCgroupReader({
      containerName: "buildx_buildkit_builder0",
      cgroupRoot: root,
      platform: "linux",
      readFile: files(entries),
      command: inspector(),
    }).sample();

    expect(sample.available).toBe(true);
    expect(sample.cgroupPath).toBe(cgroupPath);
    expect(sample.memoryMaxMb).toBe(1024);
  });

  it("distingue builder parado, identidade divergente e permissão negada", async () => {
    const stopped = await new BuildCgroupReader({
      containerName: "buildx_buildkit_builder0",
      cgroupRoot: root,
      platform: "linux",
      readFile: files({}),
      command: inspector({ running: false }),
    }).sample();
    expect(stopped.available).toBe(false);
    expect(stopped.reason).toBe("container_not_running");

    const mismatch = await new BuildCgroupReader({
      containerName: "buildx_buildkit_builder0",
      cgroupRoot: root,
      platform: "linux",
      readFile: files({}),
      command: inspector({ name: "/outro-container" }),
    }).sample();
    expect(mismatch.available).toBe(false);
    expect(mismatch.reason).toBe("container_identity_mismatch");

    const denied = await new BuildCgroupReader({
      containerName: "buildx_buildkit_builder0",
      cgroupRoot: root,
      platform: "linux",
      readFile: async () => {
        const error = new Error("EACCES") as NodeJS.ErrnoException;
        error.code = "EACCES";
        throw error;
      },
      command: inspector(),
    }).sample();
    expect(denied.available).toBe(false);
    expect(denied.reason).toBe("permission_denied");
    expect(denied.detail).toContain("EACCES");
  });

  it("marca leitura parcial quando memory.events falta, sem inventar OOM", async () => {
    const entries: Record<string, string> = {
      "/proc/4242/cgroup": "0::/system.slice/docker-builder.scope\n",
      [path.join(cgroupPath, "memory.current")]: "734003200\n",
      [path.join(cgroupPath, "memory.max")]: "1073741824\n",
    };
    const sample = await new BuildCgroupReader({
      containerName: "buildx_buildkit_builder0",
      cgroupRoot: root,
      platform: "linux",
      readFile: files(entries),
      command: inspector(),
    }).sample();

    expect(sample.available).toBe(true);
    expect(sample.partial).toBe(true);
    expect(sample.memoryEvents).toBeNull();
    expect(sample.detail).toContain("memory.events");
  });
});

describe("parsers do cgroup", () => {
  it("parseia memory.events", () => {
    expect(parseMemoryEvents("high 2\nmax 1\noom 3\noom_kill 4\n")).toEqual({
      low: 0,
      high: 2,
      max: 1,
      oom: 3,
      oomKill: 4,
      oomGroupKill: 0,
    });
  });

  it("parseia cpu.stat", () => {
    expect(parseCpuStat("nr_periods 10\nnr_throttled 2\nthrottled_usec 500\n")).toEqual({
      usageUsec: null,
      nrPeriods: 10,
      nrThrottled: 2,
      throttledUsec: 500,
    });
  });
});
