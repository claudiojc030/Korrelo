import { Injectable, Logger, Optional } from "@nestjs/common";
import {
  readBuildThresholds,
  readHostResources,
  realHostResourceProvider,
  type HostResourceProvider,
} from "../../../infrastructure/host-resources";
import type { BuildCgroupSample } from "./build-cgroup";
import { BuildTelemetryRecorder, type BuildDiagnosis } from "./build-telemetry";

/**
 * WATCHDOG CONTÍNUO DO BUILD.
 *
 * O preflight só olha o host ANTES do build. Este serviço amostra o host e o
 * cgroup do builder DURANTE o build e dispara o cancelamento do builder
 * isolado quando a pressão ameaça a disponibilidade.
 *
 * PSI de `/proc/pressure/memory` é global. Numa VPS de 1 vCPU, reclaim do
 * próprio build eleva esse PSI sem que a produção esteja em risco. Por isso o
 * watchdog compara host e cgroup: pressão confinada ao builder é registrada,
 * mas só cancela quando há sinal de risco real do host ou quando a pressão
 * global crítica persiste por uma janela longa.
 *
 * Ele NÃO toca em containers de produção. A ação de cancelamento é injetada
 * pelo runner e é restrita ao builder BuildKit dedicado.
 */

const DEFAULT_INTERVAL_MS = 2_000;
const DEFAULT_CONSECUTIVE_BREACHES = 2;
const DEFAULT_MEMORY_GUARD_MB = 256;
const DEFAULT_MEMORY_TREND_DROP_MB = 200;
const DEFAULT_BUILDER_PRESSURE_RATIO = 0.9;

export interface BuildWatchdogOptions {
  onCritical: (reason: string) => Promise<void> | void;
  log?: (message: string) => void;
  intervalMs?: number;
  consecutiveBreaches?: number;
  minimumMemAvailableMb?: number;
  /** PSI de CPU full sustained; some é apenas diagnóstico, nunca gatilho. */
  cpuFullAvg10Max?: number;
  cpuConsecutiveBreaches?: number;
  /** PSI de memória do HOST: exige janela sustentada, separada do preflight. */
  memorySomeAvg10Max?: number;
  memoryFullAvg10Max?: number;
  memoryConsecutiveBreaches?: number;
  /** PSI full crítico persistente: janela longa, mesmo com pressão confinada. */
  memoryCriticalBreaches?: number;
  /** Folga acima do piso para considerar MemAvailable "perto do limite". */
  memoryGuardMb?: number;
  /** Queda de MemAvailable dentro da janela que corrobora pressão real. */
  memoryTrendDropMb?: number;
  /** Fração do memory.max em que o builder é considerado sob pressão. */
  builderPressureRatio?: number;
  provider?: HostResourceProvider;
  /** Leitura somente-leitura do cgroup do builder (opcional). */
  cgroupProvider?: () => Promise<BuildCgroupSample | null>;
  /** Coletor de telemetria (opcional; o runner injeta para persistir). */
  telemetry?: BuildTelemetryRecorder;
}

export interface BuildWatchdogHandle {
  stop: () => void;
  tripped: () => string | null;
  telemetry: () => ReturnType<BuildTelemetryRecorder["summary"]>;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function builderTelemetryLabel(cgroup: BuildCgroupSample | null): string {
  if (!cgroup) return "provider não configurado";
  if (cgroup.available) {
    return cgroup.partial ? `ok parcial${cgroup.detail ? `: ${cgroup.detail}` : ""}` : "ok";
  }
  const detail = cgroup.detail ? `: ${cgroup.detail}` : "";
  return `${cgroup.reason ?? "indisponível"}${detail}`;
}

@Injectable()
export class BuildResourceWatchdog {
  private readonly logger = new Logger(BuildResourceWatchdog.name);

  constructor(@Optional() private readonly defaultProvider?: HostResourceProvider) {}

  start(options: BuildWatchdogOptions): BuildWatchdogHandle {
    const provider = options.provider ?? this.defaultProvider ?? realHostResourceProvider;
    const intervalMs = options.intervalMs ?? envInt("KORRELO_BUILD_WATCHDOG_INTERVAL_MS", DEFAULT_INTERVAL_MS);
    const requiredBreaches =
      options.consecutiveBreaches ?? envInt("KORRELO_BUILD_WATCHDOG_BREACHES", DEFAULT_CONSECUTIVE_BREACHES);
    const minimumMem =
      options.minimumMemAvailableMb ??
      envInt("KORRELO_BUILD_WATCHDOG_MEM_MB", readBuildThresholds().memAvailableMb);
    const cpuFullMax =
      options.cpuFullAvg10Max ??
      envNumber("KORRELO_BUILD_WATCHDOG_CPU_PSI_FULL_MAX", 5);
    const requiredCpuBreaches =
      options.cpuConsecutiveBreaches ??
      envInt("KORRELO_BUILD_WATCHDOG_CPU_BREACHES", 10);
    const memorySomeMax =
      options.memorySomeAvg10Max ??
      envNumber("KORRELO_BUILD_WATCHDOG_MEMORY_PSI_SOME_MAX", 10);
    const memoryFullMax =
      options.memoryFullAvg10Max ??
      envNumber("KORRELO_BUILD_WATCHDOG_MEMORY_PSI_FULL_MAX", 5);
    const requiredMemoryBreaches =
      options.memoryConsecutiveBreaches ??
      envInt("KORRELO_BUILD_WATCHDOG_MEMORY_BREACHES", 6);
    const requiredCriticalMemoryBreaches =
      options.memoryCriticalBreaches ??
      envInt("KORRELO_BUILD_WATCHDOG_MEMORY_CRITICAL_BREACHES", requiredMemoryBreaches * 5);
    const memoryGuardMb =
      options.memoryGuardMb ??
      envInt("KORRELO_BUILD_WATCHDOG_MEMORY_GUARD_MB", DEFAULT_MEMORY_GUARD_MB);
    const memoryTrendDropMb =
      options.memoryTrendDropMb ??
      envInt("KORRELO_BUILD_WATCHDOG_MEMORY_TREND_DROP_MB", DEFAULT_MEMORY_TREND_DROP_MB);
    const builderPressureRatio =
      options.builderPressureRatio ??
      envNumber("KORRELO_BUILD_WATCHDOG_BUILDER_RATIO", DEFAULT_BUILDER_PRESSURE_RATIO);
    const telemetry = options.telemetry ?? new BuildTelemetryRecorder();
    const log = options.log ?? ((message: string) => this.logger.warn(message));

    let stopped = false;
    let trippedReason: string | null = null;
    let breaches = 0;
    let memoryBreaches = 0;
    let globalMemoryBreaches = 0;
    let memoryWindowStartMb: number | null = null;
    let cpuBreaches = 0;
    let builderEventBaseline: { oom: number; oomKill: number } | null = null;
    let builderTelemetryState: string | null = null;
    let inFlight = false;
    let timer: NodeJS.Timeout | undefined;

    const stop = () => {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    };

    const evaluate = async () => {
      if (stopped || inFlight || trippedReason) return;
      inFlight = true;
      try {
        const resources = await readHostResources({ provider, measureSwapActivity: true });
        const cgroup = options.cgroupProvider
          ? await options.cgroupProvider().catch(() => null)
          : null;
        telemetry.record({ resources, cgroup });

        const telemetryState = cgroup
          ? cgroup.available
            ? "ok"
            : `unavailable:${cgroup.reason ?? "read_failed"}`
          : "no_provider";
        if (telemetryState !== builderTelemetryState) {
          builderTelemetryState = telemetryState;
          if (telemetryState === "ok") {
            log("[build] watchdog: telemetria do cgroup do builder disponível.");
          } else {
            log(
              `[build] watchdog: telemetria do cgroup do builder INDISPONÍVEL ` +
                `(${builderTelemetryLabel(cgroup)}). ` +
                "Mantendo a proteção conservadora pelos sinais do host.",
            );
          }
        }

        const thresholds = readBuildThresholds();
        const swapPages = resources.swapActivity.available
          ? (resources.swapActivity.swapInDelta ?? 0) + (resources.swapActivity.swapOutDelta ?? 0)
          : null;
        const reasons: string[] = [];

        if (resources.memAvailableMb !== null && resources.memAvailableMb < minimumMem) {
          reasons.push(`MemAvailable ${resources.memAvailableMb} MB < piso ${minimumMem} MB`);
        }
        if (swapPages !== null && swapPages > thresholds.swapActivityMaxPages) {
          reasons.push(`swap in/out ${swapPages} páginas > ${thresholds.swapActivityMaxPages}`);
        }

        const events = cgroup?.memoryEvents ?? null;
        if (events && !builderEventBaseline) {
          builderEventBaseline = { oom: events.oom, oomKill: events.oomKill };
        }
        const oomDelta = events && builderEventBaseline
          ? Math.max(0, events.oom - builderEventBaseline.oom)
          : 0;
        const oomKillDelta = events && builderEventBaseline
          ? Math.max(0, events.oomKill - builderEventBaseline.oomKill)
          : 0;
        const builderOom = oomKillDelta > 0 || oomDelta > 0;
        if (builderOom) {
          reasons.push(
            `OOM no builder (oom=${oomDelta}, oom_kill=${oomKillDelta})`,
          );
        }

        // CPU: `some` conta qualquer tarefa esperando CPU, incluindo as do
        // próprio builder limitado a 60%. Numa VPS de 1 vCPU isso fica alto
        // durante build legítimo, então `some` é apenas diagnóstico. `full`
        // só sobe quando TODAS as tarefas ficam paradas por CPU, o que é
        // indisponibilidade real. Mesmo assim exigimos janela sustentada.
        let cpuPsiReason: string | null = null;
        if (resources.cpuPressure.available) {
          const some = resources.cpuPressure.someAvg10 ?? 0;
          const full = resources.cpuPressure.fullAvg10 ?? 0;
          if (full > cpuFullMax) {
            cpuBreaches += 1;
            cpuPsiReason = `PSI CPU full=${full} > ${cpuFullMax} (some=${some})`;
            log(
              `[build] watchdog: PSI CPU ` +
                `full elevado; amostra ${cpuBreaches}/${requiredCpuBreaches}`,
            );
          } else {
            cpuBreaches = 0;
          }
        } else {
          cpuBreaches = 0;
        }

        // PSI de memória global: distingue pressão do host de reclaim do
        // builder. Sem nenhuma evidência do cgroup, mantém a política antiga
        // (só que com janela crítica mais longa).
        const builderCurrentMb = cgroup?.memoryCurrentMb ?? null;
        const builderNearLimit =
          cgroup?.memoryMaxMb !== null &&
          cgroup?.memoryMaxMb !== undefined &&
          builderCurrentMb !== null &&
          builderCurrentMb >= cgroup.memoryMaxMb * builderPressureRatio;
        const builderPsiHigh = Boolean(
          cgroup?.memoryPressure.available &&
            ((cgroup.memoryPressure.someAvg10 ?? 0) > memorySomeMax ||
              (cgroup.memoryPressure.fullAvg10 ?? 0) > memoryFullMax),
        );
        const builderPressure = builderNearLimit || builderPsiHigh;

        let memoryPsiReason: string | null = null;
        if (resources.memoryPressure.available) {
          const some = resources.memoryPressure.someAvg10 ?? 0;
          const full = resources.memoryPressure.fullAvg10 ?? 0;
          const psiHigh = some > memorySomeMax || full > memoryFullMax;

          if (psiHigh) {
            if (memoryWindowStartMb === null) {
              memoryWindowStartMb = resources.memAvailableMb;
            }
            const memDrop =
              memoryWindowStartMb !== null && resources.memAvailableMb !== null
                ? memoryWindowStartMb - resources.memAvailableMb
                : 0;
            const hostNearFloor =
              resources.memAvailableMb !== null &&
              resources.memAvailableMb < minimumMem + memoryGuardMb;
            const swapCritical =
              swapPages !== null && swapPages > thresholds.swapActivityMaxPages;
            const corroborated = hostNearFloor || memDrop >= memoryTrendDropMb || swapCritical || builderOom;

            if (corroborated) {
              memoryBreaches += 1;
              memoryPsiReason =
                `PSI memória some=${some} full=${full} > ${memorySomeMax}/${memoryFullMax} ` +
                `(MemAvailable=${resources.memAvailableMb ?? "?"} MB, builder=${
                  builderPressure ? "pressionado" : "livre"
                })`;
              log(
                `[build] watchdog: PSI memória global corroborado pelo host; ` +
                  `amostra ${memoryBreaches}/${requiredMemoryBreaches}`,
              );
            } else {
              memoryBreaches = 0;
              if (builderPressure) {
                log(
                  `[build] watchdog: PSI memória global alto (some=${some} full=${full}), ` +
                    `mas pressão confinada ao builder ` +
                    `(current=${builderCurrentMb ?? "?"} MB / max=${cgroup?.memoryMaxMb ?? "?"} MB); ` +
                    `host MemAvailable=${resources.memAvailableMb ?? "?"} MB, swap=${swapPages ?? "?"} páginas`,
                );
              }
            }

            if (full > memoryFullMax) globalMemoryBreaches += 1;
            else globalMemoryBreaches = 0;
          } else {
            memoryBreaches = 0;
            globalMemoryBreaches = 0;
            memoryWindowStartMb = null;
          }
        } else {
          memoryBreaches = 0;
          globalMemoryBreaches = 0;
          memoryWindowStartMb = null;
        }

        if (resources.diskAvailableMb !== null && resources.diskAvailableMb < thresholds.diskFreeMb) {
          reasons.push(`disco ${resources.diskAvailableMb} MB < ${thresholds.diskFreeMb} MB`);
        }

        if (reasons.length === 0) {
          breaches = 0;
        } else {
          breaches += 1;
          log(
            `[build] watchdog: pressão detectada (${reasons.join("; ")}); ` +
              `amostra ${breaches}/${requiredBreaches}`,
          );
        }

        const hardTrip = reasons.length > 0 && breaches >= requiredBreaches;
        const memoryTrip =
          memoryPsiReason !== null && memoryBreaches >= requiredMemoryBreaches;
        const memoryCriticalTrip =
          globalMemoryBreaches >= requiredCriticalMemoryBreaches &&
          (resources.memoryPressure.fullAvg10 ?? 0) > memoryFullMax;
        const cpuTrip = cpuPsiReason !== null && cpuBreaches >= requiredCpuBreaches;
        if (!hardTrip && !memoryTrip && !memoryCriticalTrip && !cpuTrip) return;

        const memoryCriticalReason =
          memoryCriticalTrip && !memoryTrip
            ? `PSI memória full crítico persistente por ${globalMemoryBreaches} amostras ` +
              `(telemetria do builder: ${builderTelemetryLabel(cgroup)})`
            : null;

        trippedReason = [
          ...reasons,
          ...(memoryTrip ? [memoryPsiReason!] : []),
          ...(memoryCriticalReason ? [memoryCriticalReason] : []),
          ...(cpuTrip ? [cpuPsiReason!] : []),
        ].join("; ");
        const hostHard =
          reasons.some(
            (reason) => reason.startsWith("MemAvailable") || reason.startsWith("swap"),
          ) || memoryCriticalTrip;
        const diagnosis: BuildDiagnosis = builderOom
          ? "builder_oom"
          : cgroup?.available &&
              (builderNearLimit || builderPsiHigh) &&
              (resources.memAvailableMb ?? 0) >= minimumMem
            ? "builder_memory_saturation"
            : hostHard
              ? "host_memory_pressure"
              : !cgroup || !cgroup.available
                ? "telemetry_unavailable"
                : reasons.some((reason) => reason.startsWith("disco"))
                  ? "disk_pressure"
                  : "unknown";
        telemetry.finish("cancelled", trippedReason, diagnosis, trippedReason);
        log(`[build] watchdog CRÍTICO: ${trippedReason}. Cancelando somente o builder isolado.`);
        await options.onCritical(trippedReason);
        stop();
      } finally {
        inFlight = false;
      }
    };

    timer = setInterval(() => {
      void evaluate();
    }, intervalMs);
    timer.unref?.();
    // Primeira amostra imediata: não espera o primeiro intervalo.
    void evaluate();

    return {
      stop,
      tripped: () => trippedReason,
      telemetry: () => telemetry.summary(),
    };
  }
}
