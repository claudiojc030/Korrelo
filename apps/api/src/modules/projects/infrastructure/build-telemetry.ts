import type { HostResources } from "../../../infrastructure/host-resources";
import type { BuildCgroupSample } from "./build-cgroup";

/**
 * TELEMETRIA POR BUILD.
 *
 * Coleta o que o watchdog já amostra (host + cgroup do builder) e produz um
 * resumo compacto, persistível no log do deploy. Não altera decisões: é
 * evidência para o operador e para o laboratório.
 */

export type BuildTelemetryOutcome = "running" | "completed" | "cancelled" | "failed";

export interface BuildTelemetrySample {
  resources: HostResources;
  cgroup: BuildCgroupSample | null;
}

export interface BuildTelemetrySummary {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  outcome: BuildTelemetryOutcome;
  cancelReason: string | null;
  samples: number;
  host: {
    minMemAvailableMb: number | null;
    maxMemoryPsiSome: number | null;
    maxMemoryPsiFull: number | null;
    maxCpuPsiFull: number | null;
    maxSwapActivityPages: number | null;
  };
  builder: {
    available: boolean;
    containerId: string | null;
    peakMemoryMb: number | null;
    /** Pico histórico do cgroup (memory.peak); pode incluir builds anteriores. */
    cgroupPeakMemoryMb: number | null;
    maxMemoryMb: number | null;
    oomEvents: number;
    oomKillEvents: number;
    maxPsiSome: number | null;
    maxPsiFull: number | null;
    maxThrottledUsec: number | null;
    maxNrThrottled: number | null;
  };
}

export interface BuildTelemetryRecorderOptions {
  now?: () => number;
}

function maxNullable(current: number | null, value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return current;
  return current === null ? value : Math.max(current, value);
}

function minNullable(current: number | null, value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return current;
  return current === null ? value : Math.min(current, value);
}

export class BuildTelemetryRecorder {
  private readonly now: () => number;
  private readonly startedAtMs: number;
  private finishedAtMs: number | null = null;
  private outcome: BuildTelemetryOutcome = "running";
  private cancelReason: string | null = null;
  private samples = 0;

  private minMemAvailableMb: number | null = null;
  private maxMemoryPsiSome: number | null = null;
  private maxMemoryPsiFull: number | null = null;
  private maxCpuPsiFull: number | null = null;
  private maxSwapActivityPages: number | null = null;

  private builderAvailable = false;
  private builderContainerId: string | null = null;
  private builderPeakMemoryMb: number | null = null;
  private builderCgroupPeakMb: number | null = null;
  private builderMaxMemoryMb: number | null = null;
  private builderOomEvents = 0;
  private builderOomKillEvents = 0;
  private builderEventBaseline: { oom: number; oomKill: number } | null = null;
  private builderMaxPsiSome: number | null = null;
  private builderMaxPsiFull: number | null = null;
  private builderMaxThrottledUsec: number | null = null;
  private builderMaxNrThrottled: number | null = null;

  constructor(options: BuildTelemetryRecorderOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.startedAtMs = this.now();
  }

  record(sample: BuildTelemetrySample): void {
    this.samples += 1;
    const { resources, cgroup } = sample;

    this.minMemAvailableMb = minNullable(this.minMemAvailableMb, resources.memAvailableMb);
    this.maxMemoryPsiSome = maxNullable(this.maxMemoryPsiSome, resources.memoryPressure.someAvg10);
    this.maxMemoryPsiFull = maxNullable(this.maxMemoryPsiFull, resources.memoryPressure.fullAvg10);
    this.maxCpuPsiFull = maxNullable(this.maxCpuPsiFull, resources.cpuPressure.fullAvg10);

    const swapPages =
      resources.swapActivity.available && resources.swapActivity.swapInDelta !== null
        ? (resources.swapActivity.swapInDelta ?? 0) + (resources.swapActivity.swapOutDelta ?? 0)
        : null;
    this.maxSwapActivityPages = maxNullable(this.maxSwapActivityPages, swapPages);

    if (!cgroup?.available) return;

    this.builderAvailable = true;
    this.builderContainerId = cgroup.containerId ?? this.builderContainerId;
    this.builderPeakMemoryMb = maxNullable(this.builderPeakMemoryMb, cgroup.memoryCurrentMb);
    this.builderCgroupPeakMb = maxNullable(this.builderCgroupPeakMb, cgroup.memoryPeakMb);
    this.builderMaxMemoryMb = cgroup.memoryMaxMb ?? this.builderMaxMemoryMb;
    if (!this.builderEventBaseline && cgroup.memoryEvents) {
      this.builderEventBaseline = {
        oom: cgroup.memoryEvents.oom,
        oomKill: cgroup.memoryEvents.oomKill,
      };
    }
    const baseline = this.builderEventBaseline;
    if (baseline && cgroup.memoryEvents) {
      this.builderOomEvents = Math.max(
        this.builderOomEvents,
        Math.max(0, cgroup.memoryEvents.oom - baseline.oom),
      );
      this.builderOomKillEvents = Math.max(
        this.builderOomKillEvents,
        Math.max(0, cgroup.memoryEvents.oomKill - baseline.oomKill),
      );
    }
    this.builderMaxPsiSome = maxNullable(this.builderMaxPsiSome, cgroup.memoryPressure.someAvg10);
    this.builderMaxPsiFull = maxNullable(this.builderMaxPsiFull, cgroup.memoryPressure.fullAvg10);
    this.builderMaxThrottledUsec = maxNullable(
      this.builderMaxThrottledUsec,
      cgroup.cpuStat?.throttledUsec,
    );
    this.builderMaxNrThrottled = maxNullable(
      this.builderMaxNrThrottled,
      cgroup.cpuStat?.nrThrottled,
    );
  }

  finish(outcome: Exclude<BuildTelemetryOutcome, "running">, cancelReason: string | null = null): void {
    if (this.outcome !== "running") return;
    this.outcome = outcome;
    this.cancelReason = cancelReason;
    this.finishedAtMs = this.now();
  }

  summary(): BuildTelemetrySummary {
    const finishedAtMs = this.finishedAtMs ?? this.now();
    return {
      startedAt: new Date(this.startedAtMs).toISOString(),
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: Math.max(0, finishedAtMs - this.startedAtMs),
      outcome: this.outcome,
      cancelReason: this.cancelReason,
      samples: this.samples,
      host: {
        minMemAvailableMb: this.minMemAvailableMb,
        maxMemoryPsiSome: this.maxMemoryPsiSome,
        maxMemoryPsiFull: this.maxMemoryPsiFull,
        maxCpuPsiFull: this.maxCpuPsiFull,
        maxSwapActivityPages: this.maxSwapActivityPages,
      },
      builder: {
        available: this.builderAvailable,
        containerId: this.builderContainerId,
        peakMemoryMb: this.builderPeakMemoryMb,
        cgroupPeakMemoryMb: this.builderCgroupPeakMb,
        maxMemoryMb: this.builderMaxMemoryMb,
        oomEvents: this.builderOomEvents,
        oomKillEvents: this.builderOomKillEvents,
        maxPsiSome: this.builderMaxPsiSome,
        maxPsiFull: this.builderMaxPsiFull,
        maxThrottledUsec: this.builderMaxThrottledUsec,
        maxNrThrottled: this.builderMaxNrThrottled,
      },
    };
  }
}

/** Linha compacta para o log do deploy (persistida no DeployRecord). */
export function formatBuildTelemetry(summary: BuildTelemetrySummary): string {
  return `[build] telemetria: ${JSON.stringify(summary)}`;
}
