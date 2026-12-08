import { ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { apiError } from "../../../infrastructure/api-error";
import { PROJECT_REPOSITORY, type ProjectRepository } from "../domain/project.repository";
import { ENV_VAR_REPOSITORY, type EnvVarRepository } from "../domain/env-var.repository";
import { DEPLOY_JOB_REPOSITORY, type DeployJobRepository } from "../domain/deploy-job.repository";
import type { DeployJob } from "../domain/deploy-job.entity";
import { DeployQueueService } from "../infrastructure/deploy-queue.service";
import {
  computeEnvFingerprint,
  EnvApplyStateStore,
} from "../infrastructure/env-apply-state.store";

export type ProjectEnvApplyStatus = "applied" | "queued" | "running" | "pending" | "failed";

export interface ProjectEnvApplyState {
  status: ProjectEnvApplyStatus;
  jobId: string | null;
  error: string | null;
}

function stateFromOpenJob(job: DeployJob): ProjectEnvApplyState {
  return {
    status: job.status === "running" ? "running" : "queued",
    jobId: job.id,
    error: null,
  };
}

/**
 * Separa CONFIGURAÇÃO de CÓDIGO.
 *
 * Deploys de código continuam idempotentes por (projeto, commit): repetir o
 * mesmo commit não cria job novo. Já a aplicação de variáveis precisa rodar de
 * novo no MESMO commit - senão o container continua com o ambiente antigo.
 * Aqui o reenfileiramento é explícito (`force`) e usa o último commit que já
 * está em produção, nunca o HEAD da branch (que poderia trazer código novo).
 */
@Injectable()
export class ProjectEnvApplyUseCase {
  constructor(
    @Inject(PROJECT_REPOSITORY) private readonly projectRepository: ProjectRepository,
    @Inject(ENV_VAR_REPOSITORY) private readonly envVarRepository: EnvVarRepository,
    @Inject(DEPLOY_JOB_REPOSITORY) private readonly jobRepository: DeployJobRepository,
    private readonly deployQueue: DeployQueueService,
    private readonly stateStore: EnvApplyStateStore,
  ) {}

  async status(projectId: string): Promise<ProjectEnvApplyState> {
    const project = await this.projectRepository.findById(projectId);
    if (!project) {
      throw new NotFoundException(apiError("PROJECT_NOT_FOUND", `Projeto ${projectId} não encontrado`));
    }

    const vars = await this.envVarRepository.findByProjectId(projectId);
    const desired = computeEnvFingerprint(vars);
    const applied = await this.stateStore.read(projectId);
    if (applied?.fingerprint === desired) {
      return { status: "applied", jobId: applied.jobId, error: null };
    }

    const open = await this.jobRepository.findOpenByProject(projectId);
    if (open) return stateFromOpenJob(open);

    const latest = await this.jobRepository.findLatestByProject(projectId);
    if (latest?.status === "failed" && latest.errorMessage) {
      return { status: "failed", jobId: latest.id, error: latest.errorMessage };
    }
    return { status: "pending", jobId: null, error: null };
  }

  async apply(projectId: string): Promise<ProjectEnvApplyState & { created: boolean }> {
    const project = await this.projectRepository.findById(projectId);
    if (!project) {
      throw new NotFoundException(apiError("PROJECT_NOT_FOUND", `Projeto ${projectId} não encontrado`));
    }

    const vars = await this.envVarRepository.findByProjectId(projectId);
    const desired = computeEnvFingerprint(vars);
    const applied = await this.stateStore.read(projectId);
    if (applied?.fingerprint === desired) {
      return { status: "applied", jobId: applied.jobId, error: null, created: false };
    }

    const open = await this.jobRepository.findOpenByProject(projectId);
    if (open) {
      return { ...stateFromOpenJob(open), created: false };
    }

    if (project.status !== "running" || !project.currentImage) {
      throw new ConflictException(
        "Este projeto ainda não tem uma versão em produção. Faça o deploy inicial antes de aplicar variáveis de ambiente.",
      );
    }

    // Sempre o commit que já está no container - nunca o HEAD atual da branch.
    const commitSha = await this.jobRepository.findLatestSuccessfulCommit(projectId);
    if (!commitSha) {
      throw new ConflictException(
        "Não foi possível identificar o commit em produção. Faça um deploy completo antes de aplicar variáveis.",
      );
    }

    const result = await this.deployQueue.enqueue({
      projectId,
      commitSha,
      branch: project.deployBranch,
      trigger: "manual",
      force: true,
    });

    return {
      ...stateFromOpenJob(result.job),
      created: result.created,
    };
  }
}
