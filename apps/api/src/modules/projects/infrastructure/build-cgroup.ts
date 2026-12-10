import { readFile as fsReadFile } from "node:fs/promises";
import * as path from "node:path";
import { runCommand } from "../../../infrastructure/command-runner";
import { parsePsiMemory, type MemoryPressure } from "../../../infrastructure/host-resources";

/**
 * MÉTRICAS DO CGROUP DO BUILDER BUILDKIT.
 *
 * O PSI de `/proc/pressure/memory` é global: ele não diz se a pressão vem do
 * build ou da produção. Este leitor abre o cgroup do container do builder
 * (docker-container driver) e devolve memória, OOM, PSI e throttling daquele
 * cgroup isolado.
 *
 * Somente leitura. Nunca altera cgroup, container ou daemon.
 */

export interface BuildCgroupEvents {
  low: number;
  high: number;
  max: number;
  oom: number;
  oomKill: number;
  oomGroupKill: number;
}

export interface BuildCgroupCpuStat {
  usageUsec: number | null;
  nrPeriods: number | null;
  nrThrottled: number | null;
  throttledUsec: number | null;
}

export interface BuildCgroupSample {
  available: boolean;
  containerId: string | null;
  cgroupPath: string | null;
  memoryCurrentMb: number | null;
  memoryPeakMb: number | null;
  memoryMaxMb: number | null;
  memoryHighMb: number | null;
  memoryEvents: BuildCgroupEvents | null;
  memoryPressure: MemoryPressure;
  cpuStat: BuildCgroupCpuStat | null;
}

export interface BuildCgroupReaderOptions {
  containerName: string;
  cgroupRoot?: string;
  platform?: NodeJS.Platform;
  readFile?: (filePath: string) => Promise<string>;
  command?: (
    args: string[],
    options: { timeoutMs: number },
  ) => Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>;
}

const INSPECT_TIMEOUT_MS = 5_000;
const DEFAULT_CGROUP_ROOT = "/sys/fs/cgroup";

function unavailable(): BuildCgroupSample {
  return {
    available: false,
    containerId: null,
    cgroupPath: null,
    memoryCurrentMb: null,
    memoryPeakMb: null,
    memoryMaxMb: null,
    memoryHighMb: null,
    memoryEvents: null,
    memoryPressure: { available: false, someAvg10: null, fullAvg10: null },
    cpuStat: null,
  };
}

function parseMb(raw: string | null): number | null {
  if (!raw) return null;
  const value = raw.trim();
  if (value === "max") return null;
  const bytes = Number.parseInt(value, 10);
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  return Math.round(bytes / 1024 / 1024);
}

export function parseMemoryEvents(raw: string): BuildCgroupEvents {
  const events: BuildCgroupEvents = {
    low: 0,
    high: 0,
    max: 0,
    oom: 0,
    oomKill: 0,
    oomGroupKill: 0,
  };
  for (const line of raw.split(/\r?\n/)) {
    const [key, value] = line.trim().split(/\s+/);
    if (!key || value === undefined) continue;
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) continue;
    if (key === "low") events.low = parsed;
    if (key === "high") events.high = parsed;
    if (key === "max") events.max = parsed;
    if (key === "oom") events.oom = parsed;
    if (key === "oom_kill") events.oomKill = parsed;
    if (key === "oom_group_kill") events.oomGroupKill = parsed;
  }
  return events;
}

export function parseCpuStat(raw: string): BuildCgroupCpuStat {
  const values = new Map<string, number>();
  for (const line of raw.split(/\r?\n/)) {
    const [key, value] = line.trim().split(/\s+/);
    if (!key || value === undefined) continue;
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed)) values.set(key, parsed);
  }
  return {
    usageUsec: values.get("usage_usec") ?? null,
    nrPeriods: values.get("nr_periods") ?? null,
    nrThrottled: values.get("nr_throttled") ?? null,
    throttledUsec: values.get("throttled_usec") ?? null,
  };
}

export class BuildCgroupReader {
  private readonly containerName: string;
  private readonly cgroupRoot: string;
  private readonly platform: NodeJS.Platform;
  private readonly readFile: (filePath: string) => Promise<string>;
  private readonly command: NonNullable<BuildCgroupReaderOptions["command"]>;

  private cachedContainerId: string | null = null;
  private cachedCgroupPath: string | null = null;

  constructor(options: BuildCgroupReaderOptions) {
    this.containerName = options.containerName;
    this.cgroupRoot = options.cgroupRoot ?? DEFAULT_CGROUP_ROOT;
    this.platform = options.platform ?? process.platform;
    this.readFile = options.readFile ?? ((filePath) => fsReadFile(filePath, "utf-8"));
    this.command =
      options.command ??
      ((args, commandOptions) => runCommand("docker", args, { timeoutMs: commandOptions.timeoutMs }));
  }

  async sample(): Promise<BuildCgroupSample> {
    if (this.platform !== "linux") return unavailable();

    const located = await this.locate();
    if (!located) return unavailable();

    const read = async (file: string): Promise<string | null> => {
      try {
        return await this.readFile(path.join(located.cgroupPath, file));
      } catch {
        return null;
      }
    };

    const [memoryCurrent, memoryPeak, memoryMax, memoryHigh, eventsRaw, pressureRaw, cpuRaw] =
      await Promise.all([
        read("memory.current"),
        read("memory.peak"),
        read("memory.max"),
        read("memory.high"),
        read("memory.events"),
        read("memory.pressure"),
        read("cpu.stat"),
      ]);

    const pressure = pressureRaw ? parsePsiMemory(pressureRaw) : null;

    return {
      available: true,
      containerId: located.containerId,
      cgroupPath: located.cgroupPath,
      memoryCurrentMb: parseMb(memoryCurrent),
      memoryPeakMb: parseMb(memoryPeak),
      memoryMaxMb: parseMb(memoryMax),
      memoryHighMb: parseMb(memoryHigh),
      memoryEvents: eventsRaw ? parseMemoryEvents(eventsRaw) : null,
      memoryPressure: pressure
        ? { available: true, someAvg10: pressure.someAvg10, fullAvg10: pressure.fullAvg10 }
        : { available: false, someAvg10: null, fullAvg10: null },
      cpuStat: cpuRaw ? parseCpuStat(cpuRaw) : null,
    };
  }

  private async locate(): Promise<{ containerId: string; cgroupPath: string } | null> {
    const containerId = await this.inspect("{{.Id}}");
    if (!containerId) {
      this.cachedContainerId = null;
      this.cachedCgroupPath = null;
      return null;
    }

    if (
      this.cachedContainerId === containerId &&
      this.cachedCgroupPath &&
      (await this.exists(this.cachedCgroupPath))
    ) {
      return { containerId, cgroupPath: this.cachedCgroupPath };
    }

    this.cachedContainerId = containerId;
    this.cachedCgroupPath = await this.resolvePath(containerId);
    if (!this.cachedCgroupPath) return null;
    return { containerId, cgroupPath: this.cachedCgroupPath };
  }

  private async resolvePath(containerId: string): Promise<string | null> {
    const pid = Number.parseInt((await this.inspect("{{.State.Pid}}")) ?? "", 10);
    if (Number.isFinite(pid) && pid > 0) {
      try {
        const raw = await this.readFile(`/proc/${pid}/cgroup`);
        const match = /^0::(.+)$/m.exec(raw);
        if (match?.[1]) {
          const candidate = path.join(this.cgroupRoot, match[1]);
          // O PID 1 do container vive em um sub-cgroup `init`; o limite de
          // memória do Docker fica no `.scope` pai. Ler o pai inclui o init
          // e todos os processos do build.
          if (path.basename(candidate) === "init") {
            const parent = path.dirname(candidate);
            if (await this.exists(parent)) return parent;
          }
          if (await this.exists(candidate)) return candidate;
        }
      } catch {
        // cai para os caminhos conhecidos abaixo
      }
    }

    const candidates = [
      path.join(this.cgroupRoot, "system.slice", `docker-${containerId}.scope`),
      path.join(this.cgroupRoot, "docker", containerId),
    ];
    for (const candidate of candidates) {
      if (await this.exists(candidate)) return candidate;
    }
    return null;
  }

  private async inspect(format: string): Promise<string | null> {
    try {
      const result = await this.command(
        ["inspect", "--format", format, this.containerName],
        { timeoutMs: INSPECT_TIMEOUT_MS },
      );
      if (result.exitCode !== 0) return null;
      return result.stdout.trim() || null;
    } catch {
      return null;
    }
  }

  private async exists(cgroupPath: string): Promise<boolean> {
    try {
      await this.readFile(path.join(cgroupPath, "memory.current"));
      return true;
    } catch {
      return false;
    }
  }
}
