import { Inject, Injectable, Optional } from "@nestjs/common";
import * as os from "node:os";
import type { DetectedStack } from "@korrelo/shared-types";
import {
  readHostResources,
  realHostResourceProvider,
  type HostResourceProvider,
} from "../../../infrastructure/host-resources";
import { PROJECT_REPOSITORY, type ProjectRepository } from "../domain/project.repository";
import { DEPLOY_RECORD_REPOSITORY, type DeployRecordRepository } from "../domain/deploy-record.repository";
import type { Project } from "../domain/project.entity";
import {
  extractBuildObservationsFromLogs,
} from "../domain/build-observations";
import {
  resolveBuildResourcePlan,
  type BuildObservation,
  type BuildResourcePlan,
} from "../domain/build-resource-plan";
import { evaluateBuildDiskPolicy } from "./build-disk-policy";
import { ResourceProfileService } from "./resource-profile.service";
import { HOST_RESOURCE_PROVIDER } from "./resource-preflight.service";

export interface PlanForBuildParams {
  project: Project;
  productionLimitMb: number;
  stagingReservationMb?: number;
  commitSha?: string | null;
  /** Opcional: permite medir consumo atual do container de produção. */
  containerName?: string | null;
  productionUsageMb?: number | null;
  env?: NodeJS.ProcessEnv;
}

/**
 * SERVIÇO DE DIMENSIONAMENTO AUTOMÁTICO DO BUILD.
 *
 * Junta as evidências que já existem no Core (telemetria dos DeployRecords e
 * perfis de laboratório válidos) com a leitura REAL do host e decide o limite
 * do builder isolado. Nunca executa build, nunca altera produção/containers e
 * nunca persiste decisão: é cálculo read-only reutilizado pelo executor, pelo
 * dry-run e pelo painel.
 */
@Injectable()
export class BuildResourcePlannerService {
  constructor(
    @Inject(DEPLOY_RECORD_REPOSITORY) private readonly deployRecords: DeployRecordRepository,
    @Optional() private readonly profiles?: ResourceProfileService,
    @Optional()
    @Inject(HOST_RESOURCE_PROVIDER)
    private readonly provider?: HostResourceProvider,
    @Optional()
    @Inject(PROJECT_REPOSITORY)
    private readonly projects?: ProjectRepository,
  ) {}

  async collectObservations(projectId: string): Promise<BuildObservation[]> {
    const observations: BuildObservation[] = [];
    try {
      const records = await this.deployRecords.findByProjectId(projectId, 20);
      observations.push(...extractBuildObservationsFromLogs(records));
    } catch {
      // Histórico indisponível não derruba o planejamento: cai no fallback.
    }
    if (this.profiles) {
      try {
        for (const profile of this.profiles.list(projectId)) {
          if (profile.status !== "valid" || profile.oomKilled) continue;
          if (typeof profile.buildPeakMb !== "number" || profile.buildPeakMb <= 0) continue;
          observations.push({
            source: "lab-profile",
            at: profile.measuredAt,
            memoryLimitMb: profile.buildMemoryLimitMb,
            peakMb: profile.buildPeakMb,
            outcome: "completed",
            diagnosis: null,
            samples: 1,
            confidence: profile.confidence,
          });
        }
      } catch {
        // Perfis corruptos/ilegíveis são ausência de evidência.
      }
    }
    return observations;
  }

  async planForBuild(params: PlanForBuildParams & { observations?: BuildObservation[] }): Promise<BuildResourcePlan> {
    const provider = this.provider ?? realHostResourceProvider;
    const hostResources = await readHostResources({
      provider,
      measureSwapActivity: false,
    });
    let totalMemMb = Math.round(os.totalmem() / 1024 / 1024);
    try {
      const info = await provider.getMemInfo();
      if (typeof info?.memTotalMb === "number" && info.memTotalMb > 0) {
        totalMemMb = Math.round(info.memTotalMb);
      }
    } catch {
      // mantém os.totalmem
    }
    const stack = parseStack(params.project.detectedStack);

    let productionUsageMb = params.productionUsageMb;
    if (
      productionUsageMb === undefined &&
      typeof provider.getContainerMemoryUsageMb === "function"
    ) {
      const containerName = params.containerName ?? params.project.containerName;
      if (containerName) {
        try {
          productionUsageMb = await provider.getContainerMemoryUsageMb([containerName]);
        } catch {
          productionUsageMb = null;
        }
      } else {
        productionUsageMb = null;
      }
    }

    const stagingLimitMb =
      params.project.stagingMemoryLimitMb ??
      Math.max(128, Math.round((params.project.productionMemoryLimitMb ?? params.productionLimitMb) * 0.25));

    const diskDecision = evaluateBuildDiskPolicy({
      freeMb: hostResources.diskAvailableMb,
    });

    const observations = params.observations ?? (await this.collectObservations(params.project.id));
    return resolveBuildResourcePlan({
      env: params.env,
      host: {
        totalMemMb,
        memAvailableMb: hostResources.memAvailableMb,
        cpuCount: Math.max(1, os.cpus().length),
        diskFreeMb: hostResources.diskAvailableMb,
        load1: hostResources.load1,
        swapTotalMb: hostResources.swapTotalMb,
        swapFreeMb:
          hostResources.swapTotalMb !== null && hostResources.swapUsedMb !== null
            ? Math.max(0, hostResources.swapTotalMb - hostResources.swapUsedMb)
            : null,
      },
      project: {
        id: params.project.id,
        name: params.project.name,
        stack: {
          language: stack.language ?? null,
          framework: stack.framework ?? null,
          packageManager: stack.packageManager ?? null,
        },
        productionLimitMb: params.productionLimitMb,
        productionUsageMb: productionUsageMb ?? null,
        productionRunning: params.project.status === "running",
        stagingLimitMb,
      },
      observations,
      stagingReservationMb: params.stagingReservationMb ?? 0,
      requiredDiskMb: diskDecision.requiredMb,
    });
  }

  /** Diagnóstico atual para o painel (sem executar nada). */
  async diagnoseProject(projectId: string): Promise<{
    projectId: string;
    plan: BuildResourcePlan;
    observations: BuildObservation[];
  } | null> {
    if (!this.projects) return null;
    const project = await this.projects.findById(projectId);
    if (!project) return null;
    const productionLimitMb =
      project.productionMemoryLimitMb ?? project.memoryLimitMb ?? 1024;
    const observations = await this.collectObservations(project.id);
    const plan = await this.planForBuild({
      project,
      productionLimitMb,
      stagingReservationMb: 0,
      containerName: project.containerName,
      observations,
    });
    return { projectId: project.id, plan, observations };
  }
}

function parseStack(raw: string | null): Partial<DetectedStack> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Partial<DetectedStack>) : {};
  } catch {
    return {};
  }
}
