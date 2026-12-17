import type { DeployConfig } from "../domain/container-orchestrator";
import type { BuildResourceWatchdog } from "../infrastructure/build-resource-watchdog";
import type { BuildCgroupSample } from "../infrastructure/build-cgroup";
import type {
  LowMemoryBuildStageInvocation,
  LowMemoryStagedBuildConfig,
} from "../domain/low-memory-staged-build";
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
  /** Build de uma etapa cacheavel ou da imagem final (low memory). */
  buildLowMemoryStage?(
    config: DeployConfig,
    stage: LowMemoryBuildStageInvocation,
  ): Promise<string>;
  /** Libera o container do builder entre etapas mantendo cache (--keep-state). */
  releaseBuildResources?(reason: string): Promise<unknown>;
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
    /** Log parcial da construção (preservado no DeployRecord em falha/cancelamento). */
    readonly buildLog: string = "",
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
      const stagedConfig = input.config.lowMemoryStaged ?? null;
      if (stagedConfig) {
        if (
          typeof this.orchestrator.buildLowMemoryStage !== "function" ||
          typeof this.orchestrator.releaseBuildResources !== "function"
        ) {
          throw new SequentialDeployError(
            "build",
            "Manifesto de build em etapas presente, mas o orquestrador nao suporta build em etapas cacheaveis. Nada foi construido.",
          );
        }
        const stagedResult = await this.runStagedLowMemoryBuild({
          input,
          staged: stagedConfig,
          telemetry,
          buildStartedAt,
        });
        buildLog = stagedResult.buildLog;
        buildTelemetry = telemetry.summary();
        buildDurationMs = stagedResult.buildDurationMs;
      } else {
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
        const rawError = error instanceof Error ? error.message : String(error);
        telemetry.finish("failed", rawError);
        telemetryLine = formatBuildTelemetry(telemetry.summary());
        const partialBuildLog = `[build-stage] name=legacy status=${
          watchdogCancelReason ? "cancelled" : "failed"
        } elapsedMs=${Date.now() - buildStartedAt} reason=${JSON.stringify(
          watchdogCancelReason ?? "build-error",
        )}\n${rawError}\n${telemetryLine}`;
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
              `Nenhum container de producao foi tocado.\n${telemetryLine}`,
            false,
            false,
            partialBuildLog,
          );
        }
        throw new SequentialDeployError(
          "build",
          `Build falhou antes de qualquer container: ${rawError}\n${telemetryLine}`,
          false,
          false,
          partialBuildLog,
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
            `Nenhum container de producao foi tocado.\n${telemetryLine}`,
          false,
          false,
          `${buildLog}\n${telemetryLine}`,
        );
      }
      buildLog = `${buildLog}\n${telemetryLine}`;
      buildTelemetry = telemetry.summary();
      buildDurationMs = Date.now() - buildStartedAt;
      }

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
  /**
   * Build em etapas cacheaveis no builder isolado: cada etapa roda em uma
   * invocacao buildx propria, com watchdog proprio; o builder e liberado
   * (--keep-state) entre etapas e o host e reavaliado antes de continuar.
   */
  private async runStagedLowMemoryBuild(params: {
    input: SequentialPrepareInput;
    staged: LowMemoryStagedBuildConfig;
    telemetry: BuildTelemetryRecorder;
    buildStartedAt: number;
  }): Promise<{ buildLog: string; buildDurationMs: number }> {
    const { input, staged, telemetry, buildStartedAt } = params;
    const orchestrator = this.orchestrator;
    const canCancelBuild = typeof orchestrator.cancelBuild === "function";
    const cgroupProvider =
      typeof orchestrator.readBuildCgroup === "function"
        ? () => orchestrator.readBuildCgroup!()
        : undefined;
    const stages: LowMemoryBuildStageInvocation[] = [
      ...staged.stages.map((item) => ({
        name: item.name,
        target: item.target,
        phase: "cacheonly" as const,
      })),
      { name: "image", target: staged.finalTarget, phase: "final" as const },
    ];
    const logLines: string[] = [];
    const appendLog = (line: string) => {
      logLines.push(line);
    };
    const log = (line: string) => {
      logLines.push(line);
      input.log(line);
    };
    let currentStage = "preflight";
    try {
      for (let i = 0; i < stages.length; i++) {
        const stage = stages[i];
        currentStage = stage.name;
        if (i > 0) {
          const wait = await this.preflight.waitForSafeHost({
            phase: "build",
            productionLimitMb: input.productionLimitMb,
            productionContainerName: input.productionContainerName,
            requiredMemoryMb: input.buildRequirementMb,
            stagingReservationMb: 0,
            log: input.log,
          });
          if (!wait.safe) {
            throw new SequentialDeployError(
              "preflight-build",
              `Recursos insuficientes antes da etapa ${stage.name} (${wait.reason ?? "sem folga"}). ` +
                "Etapas ja concluidas ficaram preservadas no cache; producao intocada.",
              false,
              false,
              logLines.join("\n"),
            );
          }
        }
        log(
          `[build-stage] name=${stage.name} phase=${stage.phase} target=${stage.target ?? "(default)"} ` +
            `status=started at=${new Date().toISOString()}`,
        );
        const stageStartedAt = Date.now();
        let stageCancelReason: string | null = null;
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
                  stageCancelReason = reason;
                  input.log(`[build] cancelando builder isolado na etapa ${stage.name}: ${reason}`);
                  try {
                    const pending = orchestrator.cancelBuild!();
                    stageCancelPromise = Promise.resolve(pending).then(
                      () => undefined,
                      () => undefined,
                    );
                    await pending;
                  } catch (error) {
                    input.log(
                      `[build] falha ao cancelar builder isolado: ${
                        error instanceof Error ? error.message : String(error)
                      }`,
                    );
                  }
                },
              })
            : null;
        let stageOutput = "";
        let stageCancelPromise: Promise<void> | null = null;
        try {
          stageOutput = await orchestrator.buildLowMemoryStage!(input.config, stage);
        } catch (error) {
          watchdogHandle?.stop();
          const elapsedMs = Date.now() - stageStartedAt;
          const rawMessage = error instanceof Error ? error.message : String(error);
          const status = stageCancelReason ? "cancelled" : "failed";
          appendLog(
            `[build-stage] name=${stage.name} phase=${stage.phase} target=${
              stage.target ?? "(default)"
            } status=${status} elapsedMs=${elapsedMs} reason=${JSON.stringify(
              stageCancelReason ?? "build-error",
            )}`,
          );
          if (rawMessage) appendLog(rawMessage);
          if (!stageCancelReason) {
            try {
              await orchestrator.releaseBuildResources!(`erro na etapa ${stage.name}`);
            } catch (releaseError) {
              appendLog(
                `[build-stage] release-warning: ${
                  releaseError instanceof Error ? releaseError.message : String(releaseError)
                }`,
              );
            }
            telemetry.finish("failed", rawMessage);
          }
          const telemetryText = formatBuildTelemetry(telemetry.summary());
          appendLog(telemetryText);
          if (stageCancelReason) {
            throw new SequentialDeployError(
              "build",
              `Build interrompido pelo watchdog na etapa ${stage.name} para proteger a VPS: ${stageCancelReason}. ` +
                `Etapas concluidas ja estao no cache; nenhum container de producao foi tocado.\n${telemetryText}`,
              false,
              false,
              logLines.join("\n"),
            );
          }
          throw new SequentialDeployError(
            "build",
            `Build falhou na etapa ${stage.name} antes de qualquer container: ${rawMessage}\n${telemetryText}`,
            false,
            false,
            logLines.join("\n"),
          );
        }
        watchdogHandle?.stop();
        const elapsedMs = Date.now() - stageStartedAt;
        if (stageOutput) {
          appendLog(`--- etapa ${stage.name} (${stage.target ?? "default"}) ---`);
          appendLog(stageOutput);
        }
        if (stageCancelReason) {
          // O watchdog disparou durante a etapa, mas o comando buildx pode
          // terminar antes do container do builder ser removido. Mesmo com
          // retorno do comando, a etapa e tratada como CANCELADA: nunca
          // promove staging/producao e preserva o log parcial.
          if (stageCancelPromise) await stageCancelPromise;
          appendLog(
            `[build-stage] name=${stage.name} phase=${stage.phase} target=${
              stage.target ?? "(default)"
            } status=cancelled elapsedMs=${elapsedMs} reason=${JSON.stringify(stageCancelReason)}`,
          );
          const telemetryText = formatBuildTelemetry(telemetry.summary());
          appendLog(telemetryText);
          throw new SequentialDeployError(
            "build",
            `Build interrompido pelo watchdog na etapa ${stage.name} para proteger a VPS: ${stageCancelReason}. ` +
              `Etapas concluidas ja estao no cache; nenhum container de producao foi tocado.\n${telemetryText}`,
            false,
            false,
            logLines.join("\n"),
          );
        }
        log(
          `[build-stage] name=${stage.name} phase=${stage.phase} target=${stage.target ?? "(default)"} ` +
            `status=completed elapsedMs=${elapsedMs}${/\bCACHED\b/.test(stageOutput) ? " cacheHint=CACHED" : ""}`,
        );
        try {
          await orchestrator.releaseBuildResources!(`fim da etapa ${stage.name}`);
        } catch (releaseError) {
          log(
            `[build-stage] release-warning name=${stage.name}: ${
              releaseError instanceof Error ? releaseError.message : String(releaseError)
            }`,
          );
        }
      }
      telemetry.finish("completed", null);
      const telemetryText = formatBuildTelemetry(telemetry.summary());
      return {
        buildLog: `${logLines.join("\n")}\n${telemetryText}`,
        buildDurationMs: Date.now() - buildStartedAt,
      };
    } catch (error) {
      if (error instanceof SequentialDeployError) {
        if (!error.buildLog) {
          throw new SequentialDeployError(
            error.phase,
            error.message,
            error.imageBuilt,
            error.stagingStarted,
            logLines.join("\n"),
          );
        }
        throw error;
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      telemetry.finish("failed", rawMessage);
      const telemetryText = formatBuildTelemetry(telemetry.summary());
      appendLog(`[build-stage] name=${currentStage} status=failed reason=unexpected-error`);
      appendLog(rawMessage);
      appendLog(telemetryText);
      try {
        await orchestrator.releaseBuildResources!(`erro inesperado na etapa ${currentStage}`);
      } catch {
        /* best effort */
      }
      throw new SequentialDeployError(
        "build",
        `Build falhou na etapa ${currentStage} antes de qualquer container: ${rawMessage}\n${telemetryText}`,
        false,
        false,
        logLines.join("\n"),
      );
    }
  }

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
