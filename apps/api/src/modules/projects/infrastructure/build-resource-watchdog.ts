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
  /** PSI de CPU full sustained; some é diagnóstico, não gatilho. */
  cpuFullAvg10Max?: number;
  cpuConsecutiveBreaches?: number;
  /** PSI de memória do HOST: exige janela sustentada, separada do preflight. */
  memorySomeAvg10Max?: number;
  memoryFullAvg10Max?: number;
  memoryConsecutiveBreaches?: number;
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
    const cpuFullMax =
      options.cpuFullAvg10Max ??
      envNumber("KORRELO_BUILD_WATCHDOG_CPU_PSI_FULL_MAX", 5);
    const memorySomeMax =
      options.memorySomeAvg10Max ??
      envNumber("KORRELO_BUILD_WATCHDOG_MEMORY_PSI_SOME_MAX", 10);
    const memoryFullMax =
      options.memoryFullAvg10Max ??
      envNumber("KORRELO_BUILD_WATCHDOG_MEMORY_PSI_FULL_MAX", 5);
    const requiredMemoryBreaches =
      options.memoryConsecutiveBreaches ??
      envInt("KORRELO_BUILD_WATCHDOG_MEMORY_BREACHES", 6);
    const requiredCpuBreaches =
      options.cpuConsecutiveBreaches ??
      envInt("KORRELO_BUILD_WATCHDOG_CPU_BREACHES", 10);
    const log = options.log ?? ((message: string) => this.logger.warn(message));

    let stopped = false;
    let trippedReason: string | null = null;
    let breaches = 0;
    let memoryBreaches = 0;
    let cpuBreaches = 0;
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
        // CPU: `some` conta qualquer tarefa esperando CPU, incluindo as do
        // próprio builder limitado a 60%. Numa VPS de 1 vCPU isso fica alto
        // durante build legítimo, então `some` é apenas diagnóstico. `full`
        // só sobe quando TODAS as tarefas ficam paradas por CPU, o que é
        // indisponibilidade real. Mesmo assim exigimos janela sustentada:
        // avg10 é média de 10 s e um pico curto não deve cancelar nada.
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
        const swapPages = resources.swapActivity.available
          ? (resources.swapActivity.swapInDelta ?? 0) + (resources.swapActivity.swapOutDelta ?? 0)
          : null;
        if (swapPages !== null && swapPages > thresholds.swapActivityMaxPages) {
          reasons.push(`swap in/out ${swapPages} páginas > ${thresholds.swapActivityMaxPages}`);
        }
        // PSI de memória do HOST usa janela própria e mais longa que o
        // preflight. avg10 é uma média de 10 s; duas amostras de 2 s podem
        // pertencer ao MESMO pico transitório. Só cancelamos após ~12 s de
        // pressão sustentada (6 amostras) e em nível realmente crítico.
        let memoryPsiReason: string | null = null;
        if (resources.memoryPressure.available) {
          const some = resources.memoryPressure.someAvg10 ?? 0;
          const full = resources.memoryPressure.fullAvg10 ?? 0;
          if (some > memorySomeMax || full > memoryFullMax) {
            memoryBreaches += 1;
            memoryPsiReason = `PSI memória some=${some} full=${full} > ${memorySomeMax}/${memoryFullMax}`;
            log(
              `[build] watchdog: PSI memória elevado; ` +
                `amostra ${memoryBreaches}/${requiredMemoryBreaches}`,
            );
          } else {
            memoryBreaches = 0;
          }
        } else {
          memoryBreaches = 0;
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
        const cpuTrip = cpuPsiReason !== null && cpuBreaches >= requiredCpuBreaches;
        if (!hardTrip && !memoryTrip && !cpuTrip) return;

        trippedReason = [
          ...reasons,
          ...(memoryTrip ? [memoryPsiReason!] : []),
          ...(cpuTrip ? [cpuPsiReason!] : []),
        ].join("; ");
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
