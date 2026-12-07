import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import * as os from "node:os";
import { readFileSync } from "node:fs";
import { runCommand } from "../../../infrastructure/command-runner";
import {
  computeBuildMemoryRequirementMb,
  evaluateHostResources,
  readBuildThresholds,
  readHostResources,
  realHostResourceProvider,
  type HostResourceEvaluation,
  type HostResourceProvider,

} from "../../../infrastructure/host-resources";
import {
  evaluateBuildDiskPolicy,
  type BuildDiskDecision,
} from "./build-disk-policy";
import {
  computeAdaptiveBuildMemoryRequirement,
  type AdaptiveMemoryResult,
} from "../domain/adaptive-memory";
import {
  computeDeployPhaseMemoryMb,
  type DeployPhase,
} from "../domain/deploy-phase-memory";
import { readContainerCgroupPeakMb } from "../../monitoring/infrastructure/container-cgroup-peak";
import { ResourceHistoryService } from "./resource-history.service";

/**
 * Verificação de recursos ANTES de começar um build.
 *
 * Regra da Wave 2: nunca iniciar um build pesado quando o host está sem
 * folga. O job volta pra fila (ou falha com mensagem clara) - a produção
 * continua intocada.
 *
 * O que é medido:
 * - RAM total e RAM livre (o build precisa de RAM livre, não de swap);
 * - swap (informativo: conta como folga parcial, não como recurso planejado);
 * - disco livre (build + imagem + cache);
 * - Docker respondendo (sem daemon, não dá pra buildar);
 * - builds ativos (a fila global já garante 1, mas é uma defesa extra).
 */
export interface PreflightMetrics {
  totalMemMb: number;
  freeMemMb: number;
  swapTotalMb: number;
  swapFreeMb: number;
  /** null = não deu pra medir o disco. */
  diskFreeMb: number | null;
  dockerReachable: boolean;
  activeBuilds: number;
  requiredMemoryMb: number;
  requiredDiskMb: number;
  /** Memória que os containers de PRODUÇÃO já reservam (intocável). */
  productionReservedMb: number;
  /** Limite do container de produção do projeto (diagnóstico). */
  productionLimitMb: number;
  /** Consumo ATUAL da produção em MB (null = não foi possível medir). */
  productionUsageMb: number | null;
  /** Pico medido da produção em MB (null = sem medição confiável). */
  productionPeakMb: number | null;
  /** Reserva de crescimento da produção usada nesta fase. */
  productionGrowthReserveMb: number;
  /** Fase avaliada (null = política legada de build). */
  phase: DeployPhase | null;
  /** Requisito final de MemAvailable (mesma política da espera do job). */
  requiredHostMemoryMb: number;
  /** Memória que o container de teste vai reservar. */
  stagingReservationMb: number;
  /** Memória realmente disponível para o build. */
  availableForBuildMb: number;
  /** Decisão da política de disco (reserva + estimativa + margem). */
  buildDiskPolicy?: BuildDiskDecision;
  /**
   * FASE B (SIMULAÇÃO): o que a política adaptativa exigiria com o histórico
   * observado. NUNCA altera `ok`/`reason` - é comparação para o painel.
   */
  memoryPolicyShadow?: AdaptiveMemoryResult | null;
}

export interface PreflightResult {
  ok: boolean;
  reason: string | null;
  metrics: PreflightMetrics;
  /** Avaliação detalhada dos sinais do host (load, swap, PSI). */
  host?: HostResourceEvaluation;
}

const DOCKER_CHECK_TIMEOUT_MS = 3_000;
const DISK_CHECK_TIMEOUT_MS = 5_000;

/** Token do provider de métricas do host (injetável nos testes). */
export const HOST_RESOURCE_PROVIDER = Symbol("HOST_RESOURCE_PROVIDER");

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** RAM (em MB) que um build precisa livre para não derrubar a VPS. */
export const DEFAULT_BUILD_MEMORY_REQUIREMENT_MB = envInt("KORRELO_BUILD_MEMORY_REQUIREMENT_MB", 1_024);
/** Disco livre (em MB) que o build precisa. */
export const DEFAULT_BUILD_DISK_REQUIREMENT_MB = envInt("KORRELO_BUILD_DISK_REQUIREMENT_MB", 2_000);
/** Margem de segurança mantida livre durante o build. */
export const DEFAULT_BUILD_SAFETY_MARGIN_MB = envInt("KORRELO_BUILD_SAFETY_MARGIN_MB", 256);

@Injectable()
export class ResourcePreflightService {
  private readonly logger = new Logger(ResourcePreflightService.name);

  /**
   * Provider das métricas do host (injetável para os testes; em produção
   * é o provider real).
   */
  private readonly resourceProvider: HostResourceProvider;

  constructor(
    @Optional()
    @Inject(HOST_RESOURCE_PROVIDER)
    resourceProvider?: HostResourceProvider,
    @Optional()
    private readonly resourceHistory?: ResourceHistoryService,
  ) {
    this.resourceProvider = resourceProvider ?? realHostResourceProvider;
  }

  /**
   * Espera (com cooldown) o host ficar seguro para um build pesado.
   *
   * Não é o mesmo que o preflight: aqui a espera acontece NOVAIS, dentro
   * do job de deploy, logo antes do build começar. A pressão depois do
   * `npm ci`/fetch é transitória - abortar o deploy por causa dela é
   * desperdício.
   *
   * A produção em execução NUNCA é parada, reduzida ou reiniciada para
   * liberar recurso: no máximo o build espera.
   */
  async waitForSafeHost(options: {
    timeoutSec?: number;
    intervalSec?: number;
    /** RAM que o BUILD precisa por si (requisito base, o mesmo do check()). */
    requiredMemoryMb?: number;
    requiredDiskMb?: number;
    /** Memória que o container de teste vai reservar (sobe junto do build). */
    stagingReservationMb?: number;
    /** Limite do container de produção do projeto (entra como HEADROOM). */
    productionLimitMb?: number;
    /** Container de produção cujo consumo atual é medido (somente leitura). */
    productionContainerName?: string | null;
    /** Fase do pipeline. Sem fase, mantém a política legada de build. */
    phase?: DeployPhase;
    /** Pico já medido (testes). undefined = mede; null = sem medição. */
    productionPeakMb?: number | null;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    log?: (message: string) => void;
  } = {}): Promise<{ safe: boolean; reason: string | null; waitedSec: number; attempts: number }> {
    const timeoutSec = options.timeoutSec ?? envInt("KORRELO_BUILD_WAIT_TIMEOUT_SEC", 180);
    const intervalSec = Math.max(1, options.intervalSec ?? envInt("KORRELO_BUILD_WAIT_INTERVAL_SEC", 10));
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const now = options.now ?? (() => Date.now());
    const log = options.log ?? ((message: string) => this.logger.warn(message));
    const thresholds = readBuildThresholds();
    const buildRequirementMb = options.requiredMemoryMb ?? DEFAULT_BUILD_MEMORY_REQUIREMENT_MB;

    const startedAt = now();
    let attempts = 0;
    let lastReason: string | null = null;

    for (;;) {
      attempts += 1;
      const resources = await readHostResources({
        provider: this.resourceProvider,
        measureSwapActivity: true,
      });
      // Consumo ATUAL da produção: MemAvailable já o desconta. Só o que
      // ainda pode crescer (headroom) precisa continuar livre.
      const productionUsageMb = await this.measureProductionUsageMb(options.productionContainerName);
      const productionPeakMb =
        options.productionPeakMb !== undefined
          ? options.productionPeakMb
          : options.phase
            ? await this.measureProductionPeakMb(options.productionContainerName)
            : null;
      // O provider pode não medir disco (ex.: provider legado devolvia null).
      // A espera NUNCA assume folga: mede pelo caminho `df -kP /` e, se ainda
      // assim for null, a política bloqueia (fail-closed).
      const measuredDiskMb =
        resources.diskAvailableMb !== null ? resources.diskAvailableMb : await this.readDiskFreeMb();
      const resourcesForEvaluation =
        measuredDiskMb === resources.diskAvailableMb
          ? resources
          : { ...resources, diskAvailableMb: measuredDiskMb };
      const requirement = options.phase
        ? computeDeployPhaseMemoryMb({
            phase: options.phase,
            hostFloorMb: thresholds.memAvailableMb,
            buildRequirementMb,
            safetyMarginMb: DEFAULT_BUILD_SAFETY_MARGIN_MB,
            stagingReservationMb: options.stagingReservationMb ?? 0,
            productionLimitMb: options.productionLimitMb ?? 0,
            productionUsageMb,
            productionPeakMb,
          })
        : computeBuildMemoryRequirementMb({
            hostFloorMb: thresholds.memAvailableMb,
            buildRequirementMb,
            safetyMarginMb: DEFAULT_BUILD_SAFETY_MARGIN_MB,
            stagingReservationMb: options.stagingReservationMb ?? 0,
            productionLimitMb: options.productionLimitMb ?? 0,
            productionUsageMb,
          });
      const diskDecision = evaluateBuildDiskPolicy({
        freeMb: measuredDiskMb,
        explicitRequiredMb: options.requiredDiskMb,
      });
      const evaluation = evaluateHostResources({
        resources: resourcesForEvaluation,
        thresholds: {
          ...thresholds,
          // PISO do host e necessidade do build continuam um PISO, nunca
          // um teto (ver computeBuildMemoryRequirementMb).
          memAvailableMb: requirement.requiredMb,
          diskFreeMb: diskDecision.requiredMb,
        },
      });
      if (evaluation.safe && diskDecision.ok) {
        if (attempts > 1) {
          log(
            `[deploy] recursos normalizados após ${Math.round((now() - startedAt) / 1000)}s ` +
              `(${evaluation.reason})`,
          );
        }
        return {
          safe: true,
          reason: null,
          waitedSec: Math.round((now() - startedAt) / 1000),
          attempts,
        };
      }

      lastReason = evaluation.safe ? diskDecision.reason : evaluation.reason;
      const elapsedSec = Math.round((now() - startedAt) / 1000);
      if (elapsedSec + intervalSec > timeoutSec) {
        return { safe: false, reason: lastReason, waitedSec: elapsedSec, attempts };
      }
      log(
        `[deploy] aguardando recursos para o build (${lastReason}); ` +
          `tentativa=${attempts}, próxima checagem em ${intervalSec}s`,
      );
      await sleep(intervalSec * 1000);
    }
  }

  /**
   * Verifica se há headroom para um build + container de teste.
   *
   * PRIORIDADE: a produção existente. O cálculo é (ver
   * computeBuildMemoryRequirementMb - a MESMA política de waitForSafeHost):
   *
   *   headroom da produção = consumo atual já descontado do MemAvailable;
   *     só o que ela ainda pode crescer precisa continuar livre;
   *   + requisito do build (ou o headroom, o que for maior)
   *   + margem de segurança
   *   + reserva do container de teste
   *
   * Se não sobrar, o build NÃO começa. A produção nunca é reduzida,
   * parada ou reiniciada pra "cabar" espaço.
   */
  async check(params: {
    /** RAM que o BUILD precisa por si (requisito base). */
    requiredMemoryMb?: number;
    requiredDiskMb?: number;
    activeBuilds?: number;
    /** Memória que o container de teste vai reservar. */
    stagingReservationMb?: number;
    /** Soma dos limites dos containers de produção já rodando (diagnóstico). */
    productionReservedMb?: number;
    /** Limite do container de produção do projeto (entra como HEADROOM). */
    productionLimitMb?: number;
    /** Consumo atual da produção medido pelo chamador (null = desconhecido). */
    productionUsageMb?: number | null;
    /** Container de produção cujo consumo é medido (somente leitura). */
    productionContainerName?: string | null;
    /** Fase do pipeline. Sem fase, mantém a política legada de build. */
    phase?: DeployPhase;
    /** Pico já medido (testes). undefined = mede; null = sem medição. */
    productionPeakMb?: number | null;
    /** Informa se o Docker responde (evita a sonda real - usado nos testes). */
    dockerReachable?: boolean;
  }): Promise<PreflightResult> {
    const requiredMemoryMb = params.requiredMemoryMb ?? DEFAULT_BUILD_MEMORY_REQUIREMENT_MB;
    const activeBuilds = params.activeBuilds ?? 0;
    const stagingReservationMb = params.stagingReservationMb ?? 0;
    const productionReservedMb = params.productionReservedMb ?? 0;

    const totalMemMb = Math.round(os.totalmem() / 1024 / 1024);
    // A memória livre vem do PROVIDER (mesma fonte dos outros sinais do
    // host: /proc/meminfo). O os.freemem() fica como fallback quando o
    // provider não tem a métrica.
    const providerMem = await this.resourceProvider.getMemInfo();
    const freeMemMb = providerMem?.memAvailableMb ?? Math.round(os.freemem() / 1024 / 1024);
    const { swapTotalMb, swapFreeMb } = this.readSwap();

    const diskFreeMb = await this.readDiskFreeMb();
    // Política de disco: reserva operacional + estimativa do build + margem.
    // Medição indisponível BLOQUEIA (não dá para provar folga).
    const diskDecision = evaluateBuildDiskPolicy({
      freeMb: diskFreeMb,
      explicitRequiredMb:
        params.requiredDiskMb ??
        (process.env.KORRELO_BUILD_DISK_REQUIREMENT_MB
          ? DEFAULT_BUILD_DISK_REQUIREMENT_MB
          : undefined),
    });
    const requiredDiskMb = diskDecision.requiredMb;
    const dockerReachable =
      params.dockerReachable ?? (await this.isDockerReachable());

    const availableForBuildMb = Math.max(
      0,
      freeMemMb - DEFAULT_BUILD_SAFETY_MARGIN_MB - stagingReservationMb,
    );

    const metrics: PreflightMetrics = {
      totalMemMb,
      freeMemMb,
      swapTotalMb,
      swapFreeMb,
      diskFreeMb,
      dockerReachable,
      activeBuilds,
      requiredMemoryMb,
      requiredDiskMb,
      productionReservedMb,
      productionLimitMb: params.productionLimitMb ?? 0,
      productionUsageMb: null,
      productionPeakMb: null,
      productionGrowthReserveMb: 0,
      phase: params.phase ?? null,
      requiredHostMemoryMb: 0,
      stagingReservationMb,
      availableForBuildMb,
      buildDiskPolicy: diskDecision,
    };

    if (activeBuilds > 0) {
      return {
        ok: false,
        reason: `já existe ${activeBuilds} build(s) em andamento`,
        metrics,
      };
    }

    // ------------------------------------------------------------------
    // Sinais do HOST (MemAvailable, load, swap, PSI) - o mesmo conjunto
    // validado no rollout do Core. Uma VPS saturada NÃO deve começar um
    // build: é exatamente o que derrubou o Mesatta no incidente.
    //
    // FÓRMULA FINAL (a MESMA de waitForSafeHost, ver
    // computeBuildMemoryRequirementMb):
    //
    //   headroom = usoConhecido
    //       ? max(0, productionLimit - productionUsage)   <- produção só
    //       : productionLimit                             <- fallback
    //   required = max(
    //       1200 MB                                       <- piso do host
    //       max(requiredMemoryMb, headroom) + 256 MB      <- build OU headroom
    //         + stagingReservationMb                      <- reserva do teste
    //   )
    //
    // MemAvailable já desconta o consumo atual: somar o limite inteiro da
    // produção contaria esse consumo duas vezes.
    // bloqueia se memAvailable < required
    // ------------------------------------------------------------------
    const hostThresholds = readBuildThresholds();
    const hostResources = await readHostResources({
      provider: this.resourceProvider,
      measureSwapActivity: true,
    });
    const productionUsageMb =
      params.productionUsageMb !== undefined
        ? params.productionUsageMb
        : await this.measureProductionUsageMb(params.productionContainerName);
    const productionPeakMb =
      params.productionPeakMb !== undefined
        ? params.productionPeakMb
        : params.phase
          ? await this.measureProductionPeakMb(params.productionContainerName)
          : null;
    const phaseRequirement = params.phase
      ? computeDeployPhaseMemoryMb({
          phase: params.phase,
          hostFloorMb: hostThresholds.memAvailableMb,
          buildRequirementMb: requiredMemoryMb,
          safetyMarginMb: DEFAULT_BUILD_SAFETY_MARGIN_MB,
          stagingReservationMb,
          productionLimitMb: params.productionLimitMb ?? 0,
          productionUsageMb,
          productionPeakMb,
        })
      : null;
    const requirement = phaseRequirement
      ? phaseRequirement
      : computeBuildMemoryRequirementMb({
          hostFloorMb: hostThresholds.memAvailableMb,
          buildRequirementMb: requiredMemoryMb,
          safetyMarginMb: DEFAULT_BUILD_SAFETY_MARGIN_MB,
          stagingReservationMb,
          productionLimitMb: params.productionLimitMb ?? 0,
          productionUsageMb,
        });
    const memRequiredMb = requirement.requiredMb;
    metrics.requiredHostMemoryMb = memRequiredMb;
    metrics.productionUsageMb = productionUsageMb;
    metrics.productionPeakMb = productionPeakMb;
    metrics.productionGrowthReserveMb = phaseRequirement?.productionGrowthReserveMb ?? 0;
    metrics.productionLimitMb = params.productionLimitMb ?? 0;
    // FASE B - SOMBRA: calcula o que a reserva adaptativa pediria com o
    // histórico já coletado. O resultado é apenas informativo; a decisão
    // abaixo continua usando `requirement` (política conservadora).
    metrics.memoryPolicyShadow = this.shadowMemoryRequirement({
      productionContainerName: params.productionContainerName,
      productionUsageMb,
      productionLimitMb: params.productionLimitMb ?? 0,
      stagingReservationMb,
      buildRequirementMb: requiredMemoryMb,
      currentRequiredMb: memRequiredMb,
    });
    const hostEvaluation = evaluateHostResources({
      resources: hostResources,
      thresholds: { ...hostThresholds, memAvailableMb: memRequiredMb },
    });
    if (!hostEvaluation.safe) {
      return {
        ok: false,
        reason: `host sobrecarregado para build (${hostEvaluation.reason}). A produção não é tocada.`,
        metrics,
        host: hostEvaluation,
      };
    }

    if (!dockerReachable) {
      return { ok: false, reason: "Docker não respondeu", metrics };
    }

    if ((!params.phase || params.phase === "build") && availableForBuildMb < requiredMemoryMb) {
      return {
        ok: false,
        reason:
          `memória livre insuficiente para o build (${availableForBuildMb} MB disponíveis após a margem ` +
          `e a reserva do container de teste; o build precisa de ${requiredMemoryMb} MB. ` +
          `A produção em execução (${productionReservedMb} MB reservados) não é tocada).`,
        metrics,
      };
    }

    if (!diskDecision.ok) {
      return {
        ok: false,
        reason: diskDecision.reason ?? "política de disco bloqueou o build",
        metrics,
      };
    }

    return { ok: true, reason: null, metrics };
  }

  /**
   * FASE B - SIMULAÇÃO: compara a política conservadora com a adaptativa.
   *
   * Sem histórico injetado ou sem container de produção, devolve null. Com
   * histórico insuficiente, a função pura devolve o MESMO valor conservador
   * e explica o motivo. Em nenhum caso o preflight usa este número para
   * decidir.
   */
  private shadowMemoryRequirement(params: {
    productionContainerName?: string | null;
    productionUsageMb: number | null;
    productionLimitMb: number;
    stagingReservationMb: number;
    buildRequirementMb: number;
    currentRequiredMb: number;
  }): AdaptiveMemoryResult | null {
    if (!this.resourceHistory || !params.productionContainerName) return null;
    try {
      return computeAdaptiveBuildMemoryRequirement({
        params: {
          hostFloorMb: readBuildThresholds().memAvailableMb,
          buildRequirementMb: params.buildRequirementMb,
          safetyMarginMb: DEFAULT_BUILD_SAFETY_MARGIN_MB,
          stagingReservationMb: params.stagingReservationMb,
          productionLimitMb: params.productionLimitMb,
          productionUsageMb: params.productionUsageMb,
        },
        summary: this.resourceHistory.summary(params.productionContainerName),
        currentRequiredMb: params.currentRequiredMb,
      });
    } catch {
      // Sombra nunca pode derrubar o preflight real.
      return null;
    }
  }

  /**
   * Consumo atual (MB) do container de produção - SOMENTE LEITURA
   * (`docker stats`). Devolve null quando não há como medir; quem chama
   * cai no fallback conservador (headroom = limite inteiro).
   *
   * NUNCA inicia, para ou altera um container.
   */
  private async measureProductionUsageMb(containerName?: string | null): Promise<number | null> {
    if (!containerName) return null;
    const measure = this.resourceProvider.getContainerMemoryUsageMb;
    if (!measure) return null;
    try {
      return await measure.call(this.resourceProvider, [containerName]);
    } catch {
      return null;
    }
  }

  /**
   * Pico real do container de produção.
   *
   * Reusa o leitor de cgroup já existente (`container-cgroup-peak`). Primeiro
   * tenta a leitura ao vivo; se indisponível, usa o histórico já coletado.
   * null = nenhuma medição confiável; o cálculo cai no fallback conservador.
   */
  private async measureProductionPeakMb(containerName?: string | null): Promise<number | null> {
    if (!containerName) return null;
    try {
      const inspected = await runCommand(
        "docker",
        ["inspect", "--format", "{{.Id}}|{{.State.Pid}}", containerName],
        { timeoutMs: 5_000 },
      );
      if (!inspected.timedOut && inspected.exitCode === 0) {
        const [containerId, pidRaw] = inspected.stdout.trim().split("|");
        const pid = Number.parseInt(pidRaw ?? "", 10);
        const peak = await readContainerCgroupPeakMb(
          { pid: Number.isInteger(pid) ? pid : null, containerId: containerId ?? null },
          { timeoutMs: 500 },
        );
        if (peak !== null) return peak;
      }
    } catch {
      // Cai para o histórico.
    }

    try {
      const summary = this.resourceHistory?.summary(containerName)?.container ?? null;
      const candidates = [summary?.cgroupPeakMb, summary?.sampledPeakMb].filter(
        (value): value is number => typeof value === "number" && Number.isFinite(value),
      );
      return candidates.length > 0 ? Math.max(...candidates) : null;
    } catch {
      return null;
    }
  }

  /** Swap total/livre. Em Linux vem do /proc/meminfo; fora disso, 0/0. */
  private readSwap(): { swapTotalMb: number; swapFreeMb: number } {
    try {
      if (process.platform !== "linux") return { swapTotalMb: 0, swapFreeMb: 0 };
      const content = readFileSync("/proc/meminfo", "utf-8");
      const total = /SwapTotal:\s+(\d+) kB/.exec(content);
      const free = /SwapFree:\s+(\d+) kB/.exec(content);
      return {
        swapTotalMb: total ? Math.round(Number(total[1]) / 1024) : 0,
        swapFreeMb: free ? Math.round(Number(free[1]) / 1024) : 0,
      };
    } catch {
      return { swapTotalMb: 0, swapFreeMb: 0 };
    }
  }

  private async readDiskFreeMb(): Promise<number | null> {
    try {
      const result = await runCommand("df", ["-kP", "/"], { timeoutMs: DISK_CHECK_TIMEOUT_MS });
      if (result.timedOut || result.exitCode !== 0) return null;
      const lastLine = result.stdout.trim().split("\n").at(-1) ?? "";
      const parts = lastLine.split(/\s+/);
      const availableKb = Number(parts[3]);
      if (!availableKb || Number.isNaN(availableKb)) return null;
      return Math.round(availableKb / 1024);
    } catch {
      return null;
    }
  }

  private async isDockerReachable(): Promise<boolean> {
    try {
      const result = await runCommand("docker", ["ps", "--format", "{{.Names}}"], {
        timeoutMs: DOCKER_CHECK_TIMEOUT_MS,
      });
      return !result.timedOut && result.exitCode === 0;
    } catch {
      return false;
    }
  }
}
