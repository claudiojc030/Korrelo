import { Injectable, Logger, Optional } from "@nestjs/common";
import {
  readBuildThresholds,
  readHostResources,
  realHostResourceProvider,
  type HostResourceProvider,
} from "../../../infrastructure/host-resources";

/**
 * WATCHDOG CONTÍNUO DO BUILD.
 *
 * O preflight só olha o host ANTES do build. Este serviço amostra o host
 * durante o build e dispara o cancelamento do builder isolado quando a
 * pressão ameaça a disponibilidade.
 *
 * Ele NÃO toca em containers de produção. A ação de cancelamento é injetada
 * pelo runner e é restrita ao builder BuildKit dedicado.
 */

const DEFAULT_INTERVAL_MS = 2_000;
const DEFAULT_CONSECUTIVE_BREACHES = 2;

export interface BuildWatchdogOptions {
  onCritical: (reason: string) => Promise<void> | void;
  log?: (message: string) => void;
  intervalMs?: number;
  consecutiveBreaches?: number;
  minimumMemAvailableMb?: number;
  /** PSI de CPU sustained; load1 é apenas diagnóstico, nunca gatilho. */
  cpuSomeAvg10Max?: number;
  cpuFullAvg10Max?: number;
  provider?: HostResourceProvider;
}

export interface BuildWatchdogHandle {
  stop: () => void;
  tripped: () => string | null;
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
    const cpuSomeMax =
      options.cpuSomeAvg10Max ??
      envNumber("KORRELO_BUILD_WATCHDOG_CPU_PSI_SOME_MAX", 50);
    const cpuFullMax =
      options.cpuFullAvg10Max ??
      envNumber("KORRELO_BUILD_WATCHDOG_CPU_PSI_FULL_MAX", 5);
    const log = options.log ?? ((message: string) => this.logger.warn(message));

    let stopped = false;
    let trippedReason: string | null = null;
    let breaches = 0;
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
        const thresholds = readBuildThresholds();
        const reasons: string[] = [];
        if (resources.memAvailableMb !== null && resources.memAvailableMb < minimumMem) {
          reasons.push(`MemAvailable ${resources.memAvailableMb} MB < piso ${minimumMem} MB`);
        }
        // Load1 NÃO é gatilho: em 1 vCPU ele sobe naturalmente com build e
        // trabalho de I/O, sem indicar necessariamente CPU saturada. O sinal
        // correto é PSI de CPU, que mede tempo real de tarefas stalled.
        if (resources.cpuPressure.available) {
          const some = resources.cpuPressure.someAvg10 ?? 0;
          const full = resources.cpuPressure.fullAvg10 ?? 0;
          if (some > cpuSomeMax || full > cpuFullMax) {
            reasons.push(`PSI CPU some=${some} full=${full} > ${cpuSomeMax}/${cpuFullMax}`);
          }
        }
        const swapPages = resources.swapActivity.available
          ? (resources.swapActivity.swapInDelta ?? 0) + (resources.swapActivity.swapOutDelta ?? 0)
          : null;
        if (swapPages !== null && swapPages > thresholds.swapActivityMaxPages) {
          reasons.push(`swap in/out ${swapPages} páginas > ${thresholds.swapActivityMaxPages}`);
        }
        if (resources.memoryPressure.available) {
          const some = resources.memoryPressure.someAvg10 ?? 0;
          const full = resources.memoryPressure.fullAvg10 ?? 0;
          if (some > thresholds.psiMemorySomeMax || full > thresholds.psiMemoryFullMax) {
            reasons.push(`PSI memória some=${some} full=${full}`);
          }
        }
        if (resources.diskAvailableMb !== null && resources.diskAvailableMb < thresholds.diskFreeMb) {
          reasons.push(`disco ${resources.diskAvailableMb} MB < ${thresholds.diskFreeMb} MB`);
        }

        if (reasons.length === 0) {
          breaches = 0;
          return;
        }
        breaches += 1;
        log(
          `[build] watchdog: pressão detectada (${reasons.join("; ")}); ` +
            `amostra ${breaches}/${requiredBreaches}`,
        );
        if (breaches < requiredBreaches) return;

        trippedReason = reasons.join("; ");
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
    };
  }
}
