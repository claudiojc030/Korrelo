import type { DeployConfig } from "../domain/container-orchestrator";
import type { BuildResourceWatchdog } from "../infrastructure/build-resource-watchdog";
import type { BuildCgroupSample } from "../infrastructure/build-cgroup";
import {
  BuildTelemetryRecorder,
  formatBuildTelemetry,
  type BuildTelemetrySummary,
} from "../infrastructure/build-telemetry";
import { readBuildThresholds } from "../../../infrastructure/host-resources";
import { readIsolatedBuildConfig } from "../infrastructure/isolated-buildkit-builder";

/**
 * PIPELINE SEQUENCIAL (Smart Deploy V2) — preparação de build e staging.
 *
 * Executa, em ordem e com reavaliação entre as fases:
 *   1. preflight de build (sem reservar staging);
 *   2. build da imagem, sem criar container;
 *   3. verificação de identidade da imagem construída;
 *   4. preflight de staging (build já terminou, memória liberada);
 *   5. subida do staging com `--no-build`;
 *   6. reverificação da imagem antes de devolver o controle.
 *
 * Nunca promove, nunca remove volume, nunca toca no container de produção.
 * A flag que o habilita é lida FORA deste módulo (default desligada).
 */

export interface SequentialPhaseOrchestrator {
  buildCandidate(config: DeployConfig): Promise<string>;
  /** Cancela SOMENTE o builder isolado; nunca produção/daemon. */
  cancelBuild?(): Promise<unknown>;
  /** Amostra somente-leitura do cgroup do builder; nunca toca produção. */
  readBuildCgroup?(): Promise<BuildCgroupSample | null>;
  startStaging(config: DeployConfig): Promise<string>;
  imageId(reference: string): Promise<string | null>;
  containerImageId(containerName: string): Promise<string | null>;
  /** Metadados/labels da imagem; opcional para compatibilidade com fakes. */
  imageMetadata?(reference: string): Promise<{
    imageId: string;
    labels: Record<string, string>;
    architecture: string | null;
    os: string | null;
  } | null>;
}

export interface SequentialPhasePreflight {
  waitForSafeHost(options: {
    productionLimitMb: number;
    productionContainerName?: string | null;
    requiredMemoryMb?: number;
    requiredDiskMb?: number;
    stagingReservationMb?: number;
    phase?: "build" | "staging" | "promote";
    log?: (message: string) => void;
  }): Promise<{ safe: boolean; reason: string | null; waitedSec: number; attempts: number }>;
}

export interface SequentialPrepareInput {
  config: DeployConfig;
  productionLimitMb: number;
  productionContainerName: string | null;
  /** Tag atualmente usada pela produção (não pode ser sobrescrita). */
  productionImage?: string | null;
  /** Permite desligar o reuso explicitamente (default: ligado). */
  imageReuseEnabled?: boolean;
  /** Build Only: para após construir e verificar a imagem; nunca sobe staging. */
  buildOnly?: boolean;
  /** Plano automático do builder (ausente = perfil explícito/legado). */
  buildResources?: {
    memoryMb: number;
    cpuPercent: number;
    profileName: "economy" | "extended" | "auto";
    legacyOverride?: boolean;
  };
  /** Pico/limite da fase de build (default do preflight quando omitido). */
  buildRequirementMb: number;
  /** Limite do container de staging (vira o requisito da fase). */
  stagingRequirementMb: number;
  log: (message: string) => void;
}

export interface SequentialPrepareResult {
  imageId: string;
  buildLog: string;
  stagingLog: string;
  buildDurationMs: number;
  stagingWaitSec: number;
  /** true somente quando o container de staging foi realmente criado. */
  stagingStarted: boolean;
  /** Resumo do host + cgroup do build, persistido no log do deploy. */
  buildTelemetry?: BuildTelemetrySummary;
}

export type SequentialPhaseFailure = "preflight-build" | "build" | "image-missing" | "preflight-staging" | "staging" | "image-changed";

export class SequentialDeployError extends Error {
  constructor(
    readonly phase: SequentialPhaseFailure,
    message: string,
    readonly imageBuilt = false,
    readonly stagingStarted = false,
  ) {
    super(message);
    this.name = "SequentialDeployError";
  }
}

export function sequentialCandidateReference(config: DeployConfig): string | null {
  if (!config.imageName || !config.imageTag) return null;
  return `${config.imageName}:${config.imageTag}`;
}

export class SequentialDeployRunner {
  constructor(
    private readonly orchestrator: SequentialPhaseOrchestrator,
    private readonly preflight: SequentialPhasePreflight,
    private readonly watchdog: BuildResourceWatchdog | null = null,
  ) {}

  async prepare(input: SequentialPrepareInput): Promise<SequentialPrepareResult> {
    const reference = sequentialCandidateReference(input.config);
    if (!reference) {
      throw new SequentialDeployError(
        "build",
        "Imagem/tag do candidato não definidas; o pipeline sequencial foi recusado.",
      );
    }

    const productionImage = input.productionImage ?? null;
    const reuseEnabled = input.imageReuseEnabled !== false;
    const metadata =
      reuseEnabled && typeof this.orchestrator.imageMetadata === "function"
        ? await this.orchestrator.imageMetadata(reference).catch(() => null)
        : null;
    let reused = reuseEnabled && this.isReusableMetadata(input.config, metadata);
    let reuseReason: "labels" | "observed-id" | null = reused ? "labels" : null;
    if (!reused && productionImage === reference) {
      // A imagem ESTÁ em uso. Se as labels estiverem ausentes/parciais, ainda
      // podemos reutilizá-la quando o Docker comprova que o container executa
      // exatamente o ID dessa referência. NUNCA buildamos por cima da tag em
      // uso nesse caso.
      const observed = reuseEnabled && (await this.isObservedProductionImage(input, reference, metadata));
      if (!observed) {
        throw new SequentialDeployError(
          "build",
          `A imagem em produção (${reference}) existe, mas não pôde ser validada. ` +
            "O deploy não vai sobrescrever a tag em uso.",
        );
      }
      reused = true;
      reuseReason = "observed-id";
    }

    let buildLog = "";
    let buildDurationMs = 0;
    let builtImageId: string | null = null;
    let buildTelemetry: BuildTelemetrySummary | undefined;

    if (!reused && input.buildOnly) {
      // Build Only NUNCA sobrescreve uma tag existente sem identidade
      // comprovada. O deploy comercial mantém a política atual; o modo de
      // homologação é mais restritivo.
      const existingImageId = await this.orchestrator.imageId(reference);
      if (existingImageId) {
        throw new SequentialDeployError(
          "build",
          `A tag ${reference} já existe, mas a identidade (labels/commit/fingerprint) não foi comprovada. ` +
            "Build Only não sobrescreve tags existentes.",
          false,
        );
      }
    }

    if (reused) {
      builtImageId = await this.orchestrator.imageId(reference);
      if (!builtImageId) {
        throw new SequentialDeployError(
          "image-missing",
          "A imagem reutilizável desapareceu antes do staging; build não foi feito.",
        );
      }
      input.log(
        reuseReason === "observed-id"
          ? "Imagem em produção validada pelo ID real do container; build será pulado."
          : "Imagem do commit já existe e é reutilizável; build será pulado.",
      );
    } else {
      // FASE 1 — build. Não reserva staging: ele ainda não existe.
      const buildWait = await this.preflight.waitForSafeHost({
        phase: "build",
        productionLimitMb: input.productionLimitMb,
        productionContainerName: input.productionContainerName,
        requiredMemoryMb: input.buildRequirementMb,
        stagingReservationMb: 0,
        log: input.log,
      });
      if (!buildWait.safe) {
        throw new SequentialDeployError(
          "preflight-build",
          `Recursos insuficientes para o build (${buildWait.reason ?? "sem folga"}). Produção intocada.`,
        );
      }

      const buildStartedAt = Date.now();
      let watchdogCancelReason: string | null = null;
      let telemetryLine = "";
      const buildConfig = readIsolatedBuildConfig(process.env, input.buildResources);
      const telemetry = new BuildTelemetryRecorder({
        build: {
          profile: buildConfig.legacyOverride ? "economy/legacy-override" : buildConfig.profileName,
          memoryMb: buildConfig.memoryMb,
          cpuPercent: buildConfig.cpuPercent,
          swapMb: 0,
          pidsLimit: buildConfig.pidsLimit,
          builderName: buildConfig.name,
          legacyOverride: buildConfig.legacyOverride,
        },
      });
      const buildPromise = this.orchestrator.buildCandidate(input.config);
      const canCancelBuild = typeof this.orchestrator.cancelBuild === "function";
      const cgroupProvider =
        typeof this.orchestrator.readBuildCgroup === "function"
          ? () => this.orchestrator.readBuildCgroup!()
          : undefined;
      const watchdogHandle =
        this.watchdog && canCancelBuild
          ? this.watchdog.start({
              log: input.log,
              telemetry,
              cgroupProvider,
              minimumMemAvailableMb: Math.max(
                input.buildRequirementMb,
                readBuildThresholds().memAvailableMb,
              ),
              onCritical: async (reason) => {
                watchdogCancelReason = reason;
                input.log(`[build] cancelando builder isolado: ${reason}`);
                try {
                  await this.orchestrator.cancelBuild!();
                } catch (error) {
                  input.log(
                    `[build] falha ao cancelar builder isolado: ${error instanceof Error ? error.message : String(error)}`,
                  );
                }
              },
            })
          : null;
      try {
        buildLog = await buildPromise;
      } catch (error) {
        watchdogHandle?.stop();
        telemetry.finish("failed", error instanceof Error ? error.message : String(error));
        telemetryLine = formatBuildTelemetry(telemetry.summary());
        // Timeout do cliente não garante que o BuildKit parou. Em QUALQUER
        // falha, remove o builder isolado para encerrar trabalho pesado.
        if (!watchdogCancelReason && canCancelBuild) {
          try {
            await this.orchestrator.cancelBuild!();
          } catch (cancelError) {
            input.log(
              `[build] falha ao limpar builder após erro: ${
                cancelError instanceof Error ? cancelError.message : String(cancelError)
              }`,
            );
          }
        }
        if (watchdogCancelReason) {
          throw new SequentialDeployError(
            "build",
            `Build interrompido pelo watchdog para proteger a VPS: ${watchdogCancelReason}. ` +
              `Nenhum container de produção foi tocado.\n${telemetryLine}`,
          );
        }
        throw new SequentialDeployError(
          "build",
          `Build falhou antes de qualquer container: ${error instanceof Error ? error.message : String(error)}\n${telemetryLine}`,
        );
      } finally {
        watchdogHandle?.stop();
        telemetry.finish("completed", null);
        if (!telemetryLine) telemetryLine = formatBuildTelemetry(telemetry.summary());
      }
      if (watchdogCancelReason) {
        throw new SequentialDeployError(
          "build",
          `Build interrompido pelo watchdog para proteger a VPS: ${watchdogCancelReason}. ` +
            `Nenhum container de produção foi tocado.\n${telemetryLine}`,
        );
      }
      buildLog = `${buildLog}\n${telemetryLine}`;
      buildTelemetry = telemetry.summary();
      buildDurationMs = Date.now() - buildStartedAt;

      builtImageId = await this.orchestrator.imageId(reference);
      if (!builtImageId) {
        throw new SequentialDeployError(
          "image-missing",
          "A imagem construída não pôde ser verificada; staging bloqueado.",
          true,
        );
      }
    }

    if (input.buildOnly) {
      if (!builtImageId) {
        throw new SequentialDeployError(
          "image-missing",
          "Build Only não conseguiu verificar a imagem; nada foi promovido.",
          Boolean(buildLog),
        );
      }
      return {
        imageId: builtImageId,
        buildLog:
          `${buildLog}\n[build] Build Only concluído: imagem verificada; ` +
          "staging e promoção não foram executados.",
        stagingLog: "",
        buildDurationMs,
        stagingWaitSec: 0,
        stagingStarted: false,
        buildTelemetry,
      };
    }

    // FASE 2 — staging. O build terminou; a reserva dele não é mais somada.
    const stagingWait = await this.preflight.waitForSafeHost({
      phase: "staging",
      productionLimitMb: input.productionLimitMb,
      productionContainerName: input.productionContainerName,
      requiredMemoryMb: 0,
      stagingReservationMb: input.stagingRequirementMb,
      log: input.log,
    });
    if (!stagingWait.safe) {
      throw new SequentialDeployError(
        "preflight-staging",
        `Build concluído, mas não há memória segura para o staging (${stagingWait.reason ?? "sem folga"}). ` +
          "Nenhum container de teste foi criado e a produção não foi tocada.",
        true,
      );
    }

    let stagingLog: string;
    try {
      stagingLog = await this.orchestrator.startStaging(input.config);
    } catch (error) {
      throw new SequentialDeployError(
        "staging",
        `Staging não subiu a partir da imagem construída: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    }

    // Prova dupla: a referência ainda aponta para a imagem construída E o
    // container de staging está rodando exatamente essa imagem.
    const stagingImageId = await this.orchestrator.imageId(reference);
    const stagingContainerImageId = await this.orchestrator.containerImageId(
      input.config.staging.containerName,
    );
    if (
      !stagingImageId ||
      stagingImageId !== builtImageId ||
      !stagingContainerImageId ||
      stagingContainerImageId !== builtImageId
    ) {
      throw new SequentialDeployError(
        "image-changed",
        "A imagem do staging não corresponde à imagem construída; promoção bloqueada.",
        true,
        true,
      );
    }

    return {
      imageId: builtImageId,
      buildLog,
      stagingLog,
      buildDurationMs,
      stagingWaitSec: stagingWait.waitedSec,
      stagingStarted: true,
      buildTelemetry,
    };
  }

  /** Reuso por labels completas (prova máxima: projeto+commit+fingerprint). */
  private isReusableMetadata(
    config: DeployConfig,
    metadata: {
      imageId: string;
      labels: Record<string, string>;
      architecture: string | null;
      os: string | null;
    } | null,
  ): boolean {
    if (!config.buildFingerprint || !config.projectId || !config.commitSha) return false;
    if (!metadata) return false;
    const labels = metadata.labels ?? {};
    if (labels["korrelo.projectId"] !== config.projectId) return false;
    if (labels["korrelo.commitSha"] !== config.commitSha) return false;
    if (labels["korrelo.buildFingerprint"] !== config.buildFingerprint) return false;

    const expectedArch = process.arch === "x64" ? "amd64" : process.arch;
    if (metadata.architecture && metadata.architecture !== expectedArch) return false;
    if (metadata.os && metadata.os !== "linux") return false;
    return true;
  }

  /**
   * Fallback ESTRITO para imagem que JÁ está em produção com labels ausentes
   * (imagens antigas). Não constrói nem sobrescreve nada: exige que o ID da
   * tag seja exatamente o ID que o container de produção executa, além da tag
   * `commit-<sha>-<fingerprint>` bater com o job. Labels presentes que
   * conflitem com projeto/commit/fingerprint bloqueiam o reuso.
   */
  private async isObservedProductionImage(
    input: SequentialPrepareInput,
    reference: string,
    metadata: {
      imageId: string;
      labels: Record<string, string>;
      architecture: string | null;
      os: string | null;
    } | null,
  ): Promise<boolean> {
    const config = input.config;
    if (!metadata || !config.buildFingerprint || !config.projectId || !config.commitSha) return false;
    if (!/^sha256:[a-f0-9]{64}$/i.test(metadata.imageId)) return false;
    if (!input.productionContainerName) return false;
    if (typeof this.orchestrator.containerImageId !== "function") return false;

    const separator = reference.lastIndexOf(":");
    const tag = separator > 0 ? reference.slice(separator + 1) : "";
    const match = /^commit-([a-f0-9]{12})(?:-([a-f0-9]{12}))?$/i.exec(tag);
    if (!match) return false;
    if (match[1].toLowerCase() !== config.commitSha.slice(0, 12).toLowerCase()) return false;
    if (
      match[2] &&
      match[2].toLowerCase() !== config.buildFingerprint.slice(0, 12).toLowerCase()
    ) {
      return false;
    }

    const labels = metadata.labels ?? {};
    const labeledProject = labels["korrelo.projectId"];
    const labeledCommit = labels["korrelo.commitSha"];
    const labeledFingerprint = labels["korrelo.buildFingerprint"];
    if (labeledProject && labeledProject !== config.projectId) return false;
    if (labeledCommit && labeledCommit !== config.commitSha) return false;
    if (labeledFingerprint && labeledFingerprint !== config.buildFingerprint) return false;

    const expectedArch = process.arch === "x64" ? "amd64" : process.arch;
    if (metadata.architecture && metadata.architecture !== expectedArch) return false;
    if (metadata.os && metadata.os !== "linux") return false;

    const containerImageId = await this.orchestrator
      .containerImageId(input.productionContainerName)
      .catch(() => null);
    if (!containerImageId) return false;
    return normalizeImageId(containerImageId) === normalizeImageId(metadata.imageId);
  }
}

function normalizeImageId(id: string): string {
  return id.trim().replace(/^sha256:/i, "").toLowerCase();
}

/** Flag default OFF. Qualquer valor diferente de 1/true/yes mantém o fluxo antigo. */
export function isSequentialBuildEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env.KORRELO_SEQUENTIAL_BUILD ?? "").trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}
