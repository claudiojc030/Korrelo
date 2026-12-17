import { BadRequestException, Inject, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DetectedStack } from "@korrelo/shared-types";
import { apiError } from "../../../infrastructure/api-error";
import type { Project } from "../domain/project.entity";
import { PROJECT_REPOSITORY, type ProjectRepository } from "../domain/project.repository";
import { DOCKERFILE_GENERATOR, type DockerfileGenerator } from "../domain/dockerfile-generator";
import {
  CONTAINER_ORCHESTRATOR,
  COMPOSE_FILENAME,
  COMPOSE_PREVIOUS_FILENAME,
  COMPOSE_ROLLBACK_FILENAME,
  isJobComposeFilename,
  jobComposeFilename,
  type ContainerOrchestrator,
  type DeployConfig,
  type ProductionContainerState,
} from "../domain/container-orchestrator";
import { HEALTH_CHECKER, type HealthChecker, type HealthCheckOptions } from "../domain/health-checker";
import { ENV_VAR_REPOSITORY, type EnvVarRepository } from "../domain/env-var.repository";
import {
  MANAGED_DATABASE_REPOSITORY,
  type ManagedDatabaseRepository,
} from "../domain/managed-database.repository";
import { DEPLOY_RECORD_REPOSITORY, type DeployRecordRepository } from "../domain/deploy-record.repository";
import { DeployRecord } from "../domain/deploy-record.entity";
import { REPOSITORY_CLONER, type RepositoryCloner } from "../domain/repository-cloner";
import { GITHUB_APP_CLIENT, type GithubAppClient } from "../../github/domain/github-app-client";
import {
  GITHUB_INSTALLATION_REPOSITORY,
  type GithubInstallationRepository,
} from "../../github/domain/github-installation.repository";
import { PortAllocator } from "../infrastructure/port-allocator";
import { DockerComposeFileBuilder } from "../infrastructure/docker-compose-file-builder";
import {
  computeBuildHeapMb,
  readBuildMemoryRequirementMb,
  readIsolatedBuildConfig,
} from "../infrastructure/isolated-buildkit-builder";
import { computeBuildFingerprint } from "../infrastructure/build-fingerprint";
import { BuildResourcePlannerService } from "../infrastructure/build-resource-planner.service";
import {
  formatBuildResourcePlan,
  type BuildResourcePlan,
} from "../domain/build-resource-plan";
import {
  getProjectSecretsDir,
  getProjectSecretsPath,
  getProjectStagingSecretsPath,
  getProjectWorkspacePath,
} from "../infrastructure/workspace-paths";
import {
  computeDeploymentMemoryPlan,
  type DeploymentMemoryPlan,
} from "../infrastructure/memory-budget";
import { ensureDockerignore } from "../infrastructure/dockerignore";
import { DeployLogger } from "../infrastructure/deploy-logger";
import { ResourcePreflightService } from "../infrastructure/resource-preflight.service";
import { parseDeployHealthConfig } from "../infrastructure/deploy-health-config";
import { ImageGcAuditService } from "../infrastructure/image-gc-audit.service";
import { normalizeImageGcMode } from "../domain/image-gc-planner";
import { WorkerLock } from "../infrastructure/worker-lock";
import {
  defaultSelfUpdateState,
  type SelfUpdateStateLike,
} from "../../../infrastructure/self-update-state";
import {
  StagingDiagnosticsCollector,
  formatStagingDiagnostics,
  sanitizeDiagnosticText,
  type StagingDiagnosticsCollectorLike,
} from "../infrastructure/staging-diagnostics";
import { DEPLOY_JOB_REPOSITORY, type DeployJobRepository } from "../domain/deploy-job.repository";
import { DeployJob, type DeployJobStage } from "../domain/deploy-job.entity";
import { decideStagingHealthTimeout } from "../domain/staging-config";
import {
  STAGING_DEPLOY_ENV_VAR,
  STAGING_ENV_PREFIX,
} from "../domain/staging-config";
import type { HealthcheckConfig } from "../domain/container-orchestrator";
import { StagingDeployIntegrationService } from "./staging-deploy-integration.service";
import { DOMAIN_PROVISIONER, type DomainProvisioner } from "../domain/domain-provisioner";
import {
  PROJECT_DOMAIN_ALIAS_REPOSITORY,
  type ProjectDomainAliasRepository,
} from "../domain/project-domain-alias.repository";
import { SequentialDeployError, SequentialDeployRunner } from "./sequential-deploy.runner";
import { readLowMemoryStagedBuildConfig } from "../infrastructure/low-memory-staged-build";
import type { LowMemoryStagedBuildConfig } from "../domain/low-memory-staged-build";
import { isSequentialBuildEnabledForProject, isSequentialDeployCandidate } from "./sequential-deploy.enablement";
import {
  assessStagingIsolation,
  isStagingIsolationRequired,
} from "../domain/staging-isolation";
import { resolveProjectRuntimeIsolation } from "../domain/project-isolation";
import { verifyProductionImage } from "./post-promotion-image-verifier";
import {
  computeEnvFingerprint,
  EnvApplyStateStore,
} from "../infrastructure/env-apply-state.store";

const HEALTH_CHECK_TIMEOUT_MS = 30_000;

/**
 * Timeout (segundos) da espera de health do container de TESTE.
 *
 * O default é o mesmo de sempre (30s). Um projeto pode ter o SEU próprio
 * timeout - o Mesatta, por exemplo, tem `start_period: 90s` no healthcheck
 * Docker e o bootstrap do Next numa VPS de 1 vCPU demora mais que 30s.
 *
 * Este timeout vale SÓ para o staging: a espera de health da PRODUÇÃO
 * continua com `HEALTH_CHECK_TIMEOUT_MS`.
 */
const DEFAULT_STAGING_HEALTH_TIMEOUT_SECONDS = HEALTH_CHECK_TIMEOUT_MS / 1000;

/** Limite (ms) para o container de produção estabilizar antes da conferência. */
function promotionImageTimeoutMs(): number | undefined {
  const parsed = Number.parseInt(process.env.KORRELO_PROMOTION_IMAGE_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** Erro de deploy com a informação de se a produção foi afetada. */
/**
 * Resultado do rollback separando ORQUESTRAÇÃO de SAÚDE.
 * `restored` = compose executou e recriou o container com a imagem anterior.
 * `healthy`  = a versão restaurada respondeu ao contrato de saúde.
 */
interface RollbackOutcome {
  attempted: boolean;
  restored: boolean;
  healthy: boolean;
}

class DeployFailure extends Error {
  constructor(
    message: string,
    readonly productionAffected: boolean,
    /** true quando a coerência produção/compose/banco não é comprovada. */
    readonly indeterminate: boolean = false,
  ) {
    super(message);
    this.name = "DeployFailure";
  }
}

type BlueGreenPromotionOutcome =
  | { ok: true; log: string }
  | {
      ok: false;
      log: string;
      error: DeployFailure;
      rollbackAttempted: boolean;
      rollbackSucceeded: boolean;
      productionTouched: boolean;
    };

function sanitizeContainerName(projectId: string, projectName: string): string {
  const slug = projectName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  return `korrelo-${slug || "project"}-${projectId.slice(0, 8)}`;
}

/**
 * Executa UM job de deploy (a fila global garante um por vez).
 *
 * Fluxo (Wave 2):
 *   fetching → building (staging) → staging-health → promote →
 *   production-health → (rollback) → cleanup → complete
 *
 * Invariantes:
 * - a produção só é tocada DEPOIS que a instância de teste passou no
 *   health check;
 * - se a nova versão falhar na produção, a imagem anterior é restaurada
 *   (rollback) - o volume/banco NÃO são tocados;
 * - o container de teste é removido SEMPRE (finally);
 * - falha de deploy NÃO derruba o estado de runtime da aplicação (a versão
 *   anterior continua no ar e o cron/backup/terminal continuam funcionando).
 */
@Injectable()
export class DeployProjectUseCase {
  private readonly logger = new Logger(DeployProjectUseCase.name);

  constructor(
    @Inject(PROJECT_REPOSITORY) private readonly repository: ProjectRepository,
    @Inject(DOCKERFILE_GENERATOR) private readonly dockerfileGenerator: DockerfileGenerator,
    @Inject(CONTAINER_ORCHESTRATOR) private readonly orchestrator: ContainerOrchestrator,
    @Inject(HEALTH_CHECKER) private readonly healthChecker: HealthChecker,
    @Inject(ENV_VAR_REPOSITORY) private readonly envVarRepository: EnvVarRepository,
    @Inject(MANAGED_DATABASE_REPOSITORY) private readonly managedDatabaseRepository: ManagedDatabaseRepository,
    @Inject(DEPLOY_RECORD_REPOSITORY) private readonly deployRecordRepository: DeployRecordRepository,
    @Inject(REPOSITORY_CLONER) private readonly cloner: RepositoryCloner,
    @Inject(GITHUB_APP_CLIENT) private readonly githubAppClient: GithubAppClient,
    @Inject(GITHUB_INSTALLATION_REPOSITORY)
    private readonly githubInstallationRepository: GithubInstallationRepository,
    private readonly portAllocator: PortAllocator,
    private readonly composeFileBuilder: DockerComposeFileBuilder,
    @Inject(DEPLOY_JOB_REPOSITORY) private readonly deployJobRepository: DeployJobRepository,
    private readonly deployLogger: DeployLogger,
    private readonly resourcePreflight: ResourcePreflightService,
    /**
     * Coletor do diagnóstico do staging (opcional: sem ele, o padrão lê o
     * Docker). Usado SÓ para observabilidade - nunca altera o deploy.
     */
    @Optional()
    private readonly stagingDiagnostics: StagingDiagnosticsCollectorLike | null = null,
    /**
     * Lock do worker de deploy - o MESMO que a fila segura enquanto o job
     * roda. A limpeza de cache só executa se este processo for o dono dele
     * (ou seja, nenhum outro worker está buildando neste instante).
     */
    @Optional()
    private readonly deployLock?: WorkerLock,
    /**
     * Estado do self-update (lock do rollout). Injetável nos testes; em
     * produção lê ~/.korrelo/self-update.lock no momento da limpeza.
     */
    @Optional()
    private readonly selfUpdateState: SelfUpdateStateLike | null = null,
    /**
     * Auditoria dry-run de imagens (somente leitura). Opcional: sem ela, o
     * deploy funciona exatamente como antes.
     */
    @Optional()
    private readonly imageGcAudit: ImageGcAuditService | null = null,
    /**
     * Integração opcional do staging isolado. Sem configuração persistida,
     * devolve `legacy` e o fluxo abaixo permanece idêntico.
     */
    @Optional()
    private readonly isolatedStaging: StagingDeployIntegrationService | null = null,
    /**
     * Pipeline sequencial (Smart Deploy V2), SEMPRE atrás de
     * KORRELO_SEQUENTIAL_BUILD (default desligada). Sem ele, o fluxo antigo
     * roda exatamente como antes.
     */
    @Optional()
    @Inject(SequentialDeployRunner)
    private readonly sequentialRunner: SequentialDeployRunner | null = null,
    /**
     * Marcador do ambiente comprovadamente aplicado. Opcional para não quebrar
     * construções diretas em testes; no módulo real é injetado.
     */
    @Optional()
    private readonly envApplyState: EnvApplyStateStore | null = null,
    /**
     * Dimensionamento automático de recursos do build (opcional: testes
     * antigos sem ele mantêm o caminho legado/perfil explícito).
     */
    @Optional()
    @Inject(BuildResourcePlannerService)
    private readonly buildResourcePlanner?: BuildResourcePlannerService,
    @Optional()
    @Inject(DOMAIN_PROVISIONER)
    private readonly domainProvisioner?: DomainProvisioner,
    @Optional()
    @Inject(PROJECT_DOMAIN_ALIAS_REPOSITORY)
    private readonly domainAliasRepository?: ProjectDomainAliasRepository,
  ) {}

  async executeJob(job: DeployJob): Promise<void> {
    const context = {
      deployJobId: job.id,
      projectId: job.projectId,
      commitSha: job.commitSha,
    };
    // Job "staging": constrói, sobe o container de teste, roda o health e
    // remove — SEM promover. O fluxo padrão (manual/webhook) continua
    // promovendo automaticamente quando o staging passa.
    const stagingOnly = job.trigger === "staging";
    const buildOnly = job.trigger === "build";
    const nonPromoting = stagingOnly || buildOnly;

    let project = await this.repository.findById(job.projectId);
    if (!project) {
      throw new NotFoundException(apiError("PROJECT_NOT_FOUND", `Projeto ${job.projectId} não encontrado`));
    }
    // Defesa em profundidade: mesmo um job já enfileirado (antes do estado
    // indeterminado) não pode rodar. Retry/resume também passam por aqui.
    if (project.lastDeployStatus === "indeterminate") {
      throw new DeployFailure(
        `O projeto "${project.name}" está em ESTADO INDETERMINADO. Nenhum deploy pode rodar até a reconciliação ` +
          "(POST /projects/:id/reconcile). Nada foi alterado nesta tentativa.",
        false,
      );
    }
    if (!project.detectedStack) {
      throw new BadRequestException(
        apiError(
          "PROJECT_STACK_NOT_DETECTED",
          "Este projeto ainda não tem stack detectada. Rode /import ou /detect-stack antes do deploy.",
        ),
      );
    }

    const stack = JSON.parse(project.detectedStack) as DetectedStack;
    if (!nonPromoting) {
      // O Docker é a fonte da verdade do que está em produção. Antes de
      // decidir reuso/rollback, reconcilia uma referência antiga do banco com
      // a imagem REAL do container - somente com identidade comprovada.
      project = await this.reconcileSequentialProductionImage(project, context);
    }
    const projectPath = getProjectWorkspacePath(project.id);
    let deployRecord = await this.deployRecordRepository.save(DeployRecord.start(project.id, job.trigger));

    let deployConfig: DeployConfig | null = null;
    let buildPlan: BuildResourcePlan | null = null;
    let blueGreenReady = false;
    let promoted = false;
    let rollbackSucceeded = false;
    let stagingRemoved = false;
    let stagingCreated = false;
    let isolatedStagingHandled = false;
    let isolatedImageId: string | null = null;
    /** ID da imagem construída na fase sequencial; promoção exige o mesmo. */
    let sequentialImageId: string | null = null;
    let candidateImage: string | null = null;
    let previousImage: string | null = null;
    /**
     * Quando o estado fica indeterminado, o compose DO JOB é preservado para
     * recuperação manual (não é apagado no finally).
     */
    let preserveJobCompose = false;
    /** true quando alguma tentativa de rollback foi feita (mesmo que falhou). */
    let rollbackAttempted = false;

    try {
      // ------------------------------------------------------------------
      // 1. fetching: workspace no commit exato do job
      // ------------------------------------------------------------------
      await this.setStage(job, "fetching", context);
      const accessToken = await this.resolveGithubAccessToken();
      const prepared = await this.cloner.prepareCommit(project.repoUrl, projectPath, accessToken, {
        branch: job.branch,
        commitSha: job.commitSha,
      });
      this.deployLogger.log("fetching", { ...context, commitSha: prepared.sha }, "workspace preparado", {
        branch: job.branch,
      });

      if (!job.commitSha) {
        // Deploy manual: o commit só é conhecido agora. Só é gravado no job
        // se ainda não existir outro job com o mesmo (projeto, commit) - a
        // unicidade lógica impede dois jobs do mesmo commit.
        const existing = await this.deployJobRepository.findByProjectAndCommit(project.id, prepared.sha);
        if (!existing || existing.id === job.id) {
          await this.deployJobRepository.save(job.withCommit(prepared.sha));
        }
      }
      deployRecord = await this.deployRecordRepository.save(
        deployRecord.withCommit(prepared.sha.slice(0, 7), prepared.message),
      );

      // ------------------------------------------------------------------
      // 2. orçamento de memória (app + banco + staging na mesma fatia),
      //    respeitando o grandfathering: um projeto que já roda NUNCA tem
      //    o limite reduzido automaticamente.
      // ------------------------------------------------------------------
      const plan = await this.computeMemoryPlan(project);
      this.deployLogger.log("fetching", context, "orçamento de memória calculado", {
        productionLimitMb: plan.productionLimitMb,
        limitSource: plan.effective.source,
        grandfathered: plan.effective.grandfathered,
        stagingLimitMb: plan.stagingLimitMb,
        stagingLimitSource: plan.stagingLimitSource,
        databaseBudgetTotalMb: plan.databaseBudgetTotalMb,
      });
      if (plan.stagingLimitNote) {
        this.deployLogger.log("fetching", context, plan.stagingLimitNote, {
          stagingLimitMb: plan.stagingLimitMb,
          stagingLimitSource: plan.stagingLimitSource,
          productionLimitMb: plan.productionLimitMb,
        });
      }

      if (plan.requiresExplicitConfirmation) {
        // O admin pediu um limite MENOR que o do container em execução:
        // isso não é aplicado sozinho (reduzir memória de um app no ar pode
        // matá-lo por OOM). O deploy para com a explicação.
        throw new DeployFailure(
          plan.effective.note ??
            "Reduzir o limite de memória de um projeto em execução exige confirmação explícita.",
          false,
        );
      }

      if (project.status === "running" && project.productionMemoryLimitMb === null) {
        // O projeto está rodando, mas o Core ainda não sabe o limite atual
        // do container (reconciliação pendente ou Docker indisponível no
        // boot). Sem esse dado, um deploy poderia DIMINUIR a memória de um
        // app no ar. Melhor travar o deploy até a reconciliação acontecer.
        throw new DeployFailure(
          "O limite de memória atual do container de produção é desconhecido (reconciliação pendente). " +
            "O deploy fica bloqueado até o Korrelo conseguir ler o estado real do container - é isso que impede " +
            "que a memória de uma aplicação no ar seja diminuída sem querer.",
          false,
        );
      }

      // ------------------------------------------------------------------
      // 3. imagem versionada por commit + fingerprint dos inputs de build
      // ------------------------------------------------------------------
      const deployHealth = parseDeployHealthConfig(project.healthcheckConfig);
      const imageName = sanitizeContainerName(project.id, project.name);

      // ------------------------------------------------------------------
      // 4. arquivos: secrets FORA do contexto, .dockerignore garantido,
      //    compose com a tag da imagem
      // ------------------------------------------------------------------
      const envFiles = await this.writeEnvFile(project);
      // O workspace sempre existe depois do clone, mas garantimos aqui: um
      // diretório faltando faria o deploy falhar na hora de escrever o
      // compose (e a produção nem seria tocada).
      await fs.mkdir(projectPath, { recursive: true });
      const dockerignore = await ensureDockerignore(projectPath);
      if (dockerignore.added.length > 0) {
        this.deployLogger.log(
          "fetching",
          context,
          `.dockerignore atualizado (entradas obrigatórias adicionadas: ${dockerignore.added.join(", ")})`,
        );
      }

      const containerName = imageName;
      const stagingContainerName = `${containerName}-staging`;
      const hostPort = project.assignedPort ?? (await this.portAllocator.allocate(stack.recommendedPort ?? 3000));
      const stagingHostPort = await this.portAllocator.allocate(hostPort + 1);

      // Compose POR JOB + env-file controlado: a tag deste deploy nunca é
      // embutida no compose estável e nem no .env do projeto.
      const jobComposeFile = jobComposeFilename(job.id);
      const jobComposeEnvFile = `.compose.${jobComposeFile.replace(/[^A-Za-z0-9_.-]/g, "-")}.env`;
      const jobComposeEnvPath = path.join(path.dirname(envFiles.envFilePath), jobComposeEnvFile);

      const allManagedDatabases = await this.managedDatabaseRepository.findAllByProjectId(project.id);
      const managedContainerDatabases = allManagedDatabases.filter((db) => db.type !== "custom");
      // O budget de banco é TOTAL por projeto e dividido entre os bancos
      // (Postgres + Redis NÃO recebem o budget inteiro cada um).
      const dbLimitByType = new Map(plan.databaseLimits.map((limit) => [limit.type, limit.limitMb]));
      const stagingIsolation = assessStagingIsolation(
        {
          sharesDatabase: managedContainerDatabases.length > 0,
          sharesUploads: false,
          sharesNetwork: true,
          sharesEnv: true,
        },
        { isolationRequired: isStagingIsolationRequired() },
      );
      if (!buildOnly && stagingIsolation.isolationRequired && !stagingIsolation.isolated) {
        throw new DeployFailure(
          `Staging isolado é exigido, mas ${stagingIsolation.sharedResources.join(", ")} ` +
            "são compartilhados com a produção. O deploy foi bloqueado antes de qualquer build; " +
            "a produção não foi tocada.",
          false,
        );
      }

      const runtimeIsolation = resolveProjectRuntimeIsolation(project.id);

      // Blue-green: só faz sentido com troca de tráfego no nginx (domínio
      // principal), pipeline sequencial + staging, e todas as operações de
      // slot disponíveis no orquestrador. Sem isso, o caminho atual (recriação
      // única) permanece inalterado e seguro.
      const blueGreenRequested =
        !nonPromoting &&
        !project.skipStagingTest &&
        Boolean(stagingIsolation.sequentialAllowed) &&
        Boolean(project.customDomain) &&
        typeof this.domainProvisioner?.switchPort === "function" &&
        typeof this.orchestrator.startCandidate === "function" &&
        typeof this.orchestrator.removeCandidate === "function" &&
        typeof this.orchestrator.renameContainer === "function" &&
        typeof this.orchestrator.stopContainer === "function" &&
        typeof this.orchestrator.startContainer === "function" &&
        typeof this.orchestrator.removeContainer === "function" &&
        isSequentialBuildEnabledForProject(project.id) &&
        this.sequentialRunner !== null;
      const candidateHostPort = blueGreenRequested
        ? await this.portAllocator.allocate(stagingHostPort + 1)
        : null;

      // Dimensionamento automático do build ANTES de gerar/gravar qualquer
      // compose ou tocar em container. Usa histórico real do projeto + host.
      if (this.buildResourcePlanner) {
        buildPlan = await this.buildResourcePlanner.planForBuild({
          project,
          productionLimitMb: plan.productionLimitMb,
          stagingReservationMb: 0,
          commitSha: prepared.sha,
          containerName: project.containerName,
        });
        const planLine = formatBuildResourcePlan(buildPlan);
        this.deployLogger.log("fetching", context, buildPlan.diagnosis.summary, {
          mode: buildPlan.mode,
          optimization: buildPlan.optimization,
          builderMemoryMb: buildPlan.memoryMb,
          builderCpuPercent: buildPlan.cpuPercent,
          nodeHeapMb: buildPlan.nodeHeapMb,
          nodeOptions: buildPlan.nodeOptions,
          requiredHostMemoryMb: buildPlan.requiredHostMemoryMb,
          availableHostMemoryMb: buildPlan.availableHostMemoryMb,
          diagnosis: buildPlan.diagnosis.code,
        });
        deployRecord = await this.deployRecordRepository.save(
          deployRecord.appendLog(
            `${planLine}\n[build-plan] diagnóstico: ${buildPlan.diagnosis.summary}` +
              (buildPlan.evidence.length > 0 ? `\n[build-plan] evidências: ${buildPlan.evidence.join("; ")}` : ""),
          ),
        );
        if (buildPlan.blocked) {
          throw new DeployFailure(
            buildPlan.diagnosis.summary,
            false,
          );
        }
      }

      // Dockerfile próprio do projeto tem precedência (o dono do projeto
      // sabe o que está fazendo) - mas o .dockerignore obrigatório já foi
      // garantido acima (o segredo NÃO entra no contexto).
      const dockerfilePath = path.join(projectPath, "Dockerfile");
      const hasCustomDockerfile = await fileExists(dockerfilePath);
      let dockerfileContent: string;
      if (!hasCustomDockerfile) {
        const { dockerfile, dockerignore: generatedIgnore } = this.dockerfileGenerator.generate(stack, {
          useCacheMounts: await this.orchestrator.supportsBuildKit(),
          buildMemoryMb:
            buildPlan?.lowMemory && buildPlan.nodeHeapMb !== null
              ? buildPlan.nodeHeapMb
              : computeBuildHeapMb(buildPlan?.memoryMb ?? readIsolatedBuildConfig().memoryMb),
          ...(buildPlan?.lowMemory
            ? {
                lowMemory: true,
                nodeOptions: buildPlan.nodeOptions,
              }
            : {}),
        });
        await fs.writeFile(dockerfilePath, dockerfile, "utf-8");
        if (!(await fileExists(path.join(projectPath, ".dockerignore")))) {
          await fs.writeFile(path.join(projectPath, ".dockerignore"), generatedIgnore, "utf-8");
        }
        dockerfileContent = dockerfile;
      } else {
        dockerfileContent = await fs.readFile(dockerfilePath, "utf-8");
      }
      const dockerignoreContent = await fs
        .readFile(path.join(projectPath, ".dockerignore"), "utf-8")
        .catch(() => "");
      const buildFingerprint = computeBuildFingerprint({
        commitSha: prepared.sha,
        dockerfile: dockerfileContent,
        dockerignore: dockerignoreContent,
        stack,
      });
      // A tag carrega o fingerprint: duas configurações de build do MESMO
      // commit nunca compartilham a mesma tag. Uma imagem válida em produção
      // não é sobrescrita por um rebuild com Dockerfile diferente.
      const imageTag = `commit-${prepared.sha.slice(0, 12)}-${buildFingerprint.slice(0, 12)}`;
      candidateImage = `${imageName}:${imageTag}`;
      previousImage = project.currentImage;
      await this.deployJobRepository.save(
        job.withImageInfo({ previousImage, candidateImage, imageTag }),
      );

      let lowMemoryStaged: LowMemoryStagedBuildConfig | null = null;
      if (buildPlan?.lowMemory) {
        try {
          lowMemoryStaged = await readLowMemoryStagedBuildConfig(projectPath);
        } catch (error) {
          throw new DeployFailure(
            `Manifesto de build em etapas invalido (.korrelo-build.json): ${
              error instanceof Error ? error.message : String(error)
            }. Nada foi construido; a producao nao foi tocada.`,
            false,
          );
        }
      }

      deployConfig = {
        projectPath,
        containerName,
        hostPort,
        containerPort: stack.recommendedPort ?? 3000,
        memoryLimitMb: plan.productionLimitMb,
        buildFingerprint,
        ...(lowMemoryStaged ? { lowMemoryStaged } : {}),
        ...(buildPlan?.auto
          ? {
              buildResources: {
                memoryMb: buildPlan.memoryMb,
                cpuPercent: buildPlan.cpuPercent,
                profileName: buildPlan.profileName,
                legacyOverride: buildPlan.legacyOverride,
                lowMemory: buildPlan.lowMemory,
                nodeHeapMb: buildPlan.nodeHeapMb,
                nodeOptions: buildPlan.nodeOptions,
              },
            }
          : {}),
        isolation: runtimeIsolation.enabled
          ? {
              enabled: true,
              cpus: runtimeIsolation.cpus ?? 0.25,
              pidsLimit: runtimeIsolation.pidsLimit ?? 64,
            }
          : null,
        staging: {
          containerName: stagingContainerName,
          hostPort: stagingHostPort,
          memoryLimitMb: plan.stagingLimitMb,
        },
        ...(blueGreenRequested && candidateHostPort !== null && candidateImage
          ? {
              candidate: {
                containerName: `${containerName}-candidate`,
                hostPort: candidateHostPort,
              },
            }
          : {}),
        databases: managedContainerDatabases.map((db) => ({
          type: db.type as "postgres" | "redis" | "mongodb",
          serviceName: db.serviceName as string,
          username: db.username as string,
          password: db.password as string,
          databaseName: db.databaseName as string,
          memoryLimitMb: dbLimitByType.get(db.type as "postgres" | "redis" | "mongodb") ?? 0,
          persistent: db.persistent,
        })),
        imageName,
        imageTag,
        composeFilePath: jobComposeFile,
        composeEnvFilePath: jobComposeEnvPath,
        envFilePath: envFiles.envFilePath,
        stagingEnvFilePath: envFiles.stagingEnvFilePath,
        projectId: project.id,
        deployJobId: job.id,
        commitSha: prepared.sha,
        healthcheck: this.parseHealthcheckConfig(project),
        healthCheckPath: deployHealth.path,
        healthCheckRequire2xx: deployHealth.require2xx,
        healthTimeoutMs: deployHealth.timeoutMs,
        memswapLimitMb: this.parseMemswapLimitMb(),
      };

      const composeContent = this.composeFileBuilder.build(deployConfig, stack.language);
      // Um compose por job: se o staging falhar, o compose ESTÁVEL de
      // produção nem é tocado. Antes, o arquivo único era sobrescrito antes
      // da validação e ficava apontando para a tag candidata reprovada.
      await this.prepareJobComposeFile(projectPath, jobComposeFile, composeContent);
      await fs.writeFile(
        jobComposeEnvPath,
        `KORRELO_IMAGE_TAG=${imageTag}\n`,
        { encoding: "utf-8", mode: 0o600 },
      );
      if (!nonPromoting) {
        // Compose estável de versões antigas pode ter `:-commit-<sha>` embutido
        // (formato legado). Saneia SÓ esse default inseguro: a configuração
        // em si não muda e nenhum container é tocado.
        await this.sanitizeLegacyStableCompose(projectPath, context);
        // Preserva a configuração VIVA (comprovadamente em produção) antes de
        // qualquer promoção. O rollback usa este snapshot, nunca a candidata.
        await this.snapshotStableCompose(projectPath, context);

        // Bancos gerenciados precisam existir antes de subir staging/app.
        // Só os serviços de banco são iniciados, sem recriar containers
        // existentes e sem tocar no serviço `app`.
        if (deployConfig.databases.length > 0 && typeof this.orchestrator.ensureDatabases === "function") {
          try {
            const databaseLog = await this.orchestrator.ensureDatabases(deployConfig, {
              deployJobId: job.id,
              projectId: project.id,
              containerName,
              kind: "promote",
            });
            deployRecord = await this.deployRecordRepository.save(
              deployRecord.appendLog(`--- bancos gerenciados ---\n${databaseLog || "sem saída"}`),
            );
            this.deployLogger.log("staging-start", context, "containers de banco gerenciado garantidos", {
              services: deployConfig.databases.map((db) => db.serviceName),
            });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new DeployFailure(
              `Falha ao garantir os containers de banco gerenciado: ${message}. A produção não foi tocada.`,
              false,
            );
          }
        }
      }

      // ------------------------------------------------------------------
      // 4.1. staging isolado OPCIONAL (imagem pré-construída, sem banco)
      //
      // Só entra em ação quando o projeto tem configuração persistida em
      // modo isolated. Sem configuração o retorno é `legacy` e nada muda.
      // Falha do modo isolado NUNCA cai para o staging legado.
      // ------------------------------------------------------------------
      if (!nonPromoting && this.isolatedStaging && candidateImage) {
        const isolatedPortCandidates = Array.from({ length: 10 }, (_, index) => stagingHostPort + index);
        const isolated = await this.isolatedStaging.prepare({
          projectId: project.id,
          projectName: project.name,
          deployJobId: job.id,
          commitSha: prepared.sha,
          imageReference: candidateImage,
          containerPort: deployConfig.containerPort,
          portCandidates: isolatedPortCandidates,
          healthPath: deployHealth.path,
          healthRequire2xx: deployHealth.require2xx,
        });
        if (isolated.mode === "isolated") {
          if (!isolated.ok) {
            throw new DeployFailure(
              `Staging isolado reprovado: ${isolated.issues.join("; ")}. A versão em produção não foi tocada.`,
              false,
            );
          }
          isolatedStagingHandled = true;
          isolatedImageId = isolated.imageId;
          if (!isolatedImageId) {
            throw new DeployFailure(
              "Staging isolado aprovado sem image ID verificável; promoção bloqueada.",
              false,
            );
          }
          deployRecord = await this.deployRecordRepository.save(
            deployRecord.appendLog(
              `--- staging isolado ---\nrun=${isolated.runId ?? "?"} composeHash=${isolated.composeHash ?? "?"}`,
            ),
          );
          this.deployLogger.log("staging-health", context, "staging isolado aprovado", {
            runId: isolated.runId,
            composeHash: isolated.composeHash,
          });
        }
      }

      // ------------------------------------------------------------------
      // 5. staging: builda e sobe a instância de teste
      //
      // Antes do build pesado, ESPERA o host ficar seguro (load, RAM, disco,
      // swap/PSI). A pressão depois do clone/fetch é transitória - abortar o
      // deploy por causa dela é desperdício. A produção em execução NUNCA é
      // parada, reduzida ou reiniciada para liberar recurso.
      // ------------------------------------------------------------------
      if (!isolatedStagingHandled && (stagingOnly || buildOnly || !project.skipStagingTest)) {
        await this.setStage(job, "staging-start", context);
        const sequentialEligible =
          isSequentialBuildEnabledForProject(project.id) &&
          (buildOnly || stagingIsolation.sequentialAllowed) &&
          this.sequentialRunner !== null &&
          Boolean(job.commitSha) &&
          Boolean(deployConfig.commitSha) &&
          Boolean(candidateImage) &&
          typeof this.orchestrator.buildCandidate === "function" &&
          typeof this.orchestrator.startStaging === "function" &&
          typeof this.orchestrator.imageId === "function" &&
          typeof this.orchestrator.containerImageId === "function";

        if (sequentialEligible) {
          // O SHA do job é imutável; o workspace e a imagem precisam ser
          // exatamente dele. Divergência bloqueia antes de qualquer container.
          if (job.commitSha !== deployConfig.commitSha) {
            throw new DeployFailure(
              `O workspace está no commit ${String(deployConfig.commitSha).slice(0, 7)}, mas o job autorizou ` +
                `${String(job.commitSha).slice(0, 7)}. Nada foi construído nem promovido.`,
              false,
            );
          }
          this.deployLogger.log("staging-start", context, "pipeline sequencial habilitado", {
            commit: job.commitSha,
          });
          const prepared = await this.sequentialRunner!.prepare({
            config: deployConfig,
            productionLimitMb: plan.productionLimitMb,
            productionContainerName: project.containerName,
            productionImage: project.currentImage,
            buildRequirementMb: buildPlan?.builderRequirementMb ?? readBuildMemoryRequirementMb(),
            ...(buildPlan?.auto ? { buildResources: deployConfig.buildResources } : {}),
            stagingRequirementMb: plan.stagingLimitMb,
            buildOnly,
            log: (message) => this.deployLogger.log("staging-start", context, message),
          });
          sequentialImageId = prepared.imageId;
          // A partir daqui o container de TESTE existe (runner só retorna
          // depois de subir e reverificar a imagem), exceto em Build Only.
          stagingCreated = prepared.stagingStarted;
          await this.deployJobRepository.save(job.withDurations(prepared.buildDurationMs, null));
          this.deployLogger.log("staging-start", context, "build sequencial concluído", {
            buildDurationMs: prepared.buildDurationMs,
            stagingWaitSec: prepared.stagingWaitSec,
          });
          deployRecord = await this.deployRecordRepository.save(
            deployRecord.appendLog(
              `--- build (sequencial) ---\n${prepared.buildLog}\n--- staging (sem build) ---\n${prepared.stagingLog}`,
            ),
          );

          if (buildOnly) {
            deployRecord = await this.deployRecordRepository.save(
              deployRecord
                .appendLog(
                  "--- Build Only ---\nImagem compilada e verificada; staging, promoção e healthcheck " +
                    "de produção NÃO foram executados. currentImage/previousImage, Compose, variáveis " +
                    "e estado operacional do projeto permanecem inalterados.",
                )
                .withResult("success", null),
            );
            await this.deployJobRepository.save(job.withStage("complete").withStatus("succeeded"));
            this.deployLogger.log("complete", context, "Build Only concluído (sem staging/promoção)", {
              image: candidateImage,
            });
            return;
          }
        } else {
          // SEM FALLBACK SILENCIOSO.
          //
          // Build Only exige o pipeline sequencial em QUALQUER hipótese.
          if (buildOnly) {
            throw new DeployFailure(
              "Build Only exige o pipeline sequencial. O fallback legado (docker compose build + up) " +
                "não pode ser usado: ele criaria staging. Nada foi construído nem promovido.",
              false,
            );
          }
          // A fila já cobrou o preflight de BUILD porque este projeto + SHA
          // foram reconhecidos como sequenciais. Se o executor não conseguir
          // rodar o sequencial, continuar no legacy usaria uma reserva de
          // memória DIFERENTE da que a fila aprovou. Bloqueia antes do build.
          const candidate = isSequentialDeployCandidate(project.id, job.commitSha);
          if (candidate.eligible) {
            const reason = !stagingIsolation.sequentialAllowed
              ? stagingIsolation.blocker ?? "isolamento de staging insuficiente"
              : this.sequentialRunner === null
                ? "runner sequencial indisponível"
                : job.commitSha !== deployConfig.commitSha
                  ? `workspace no commit ${String(deployConfig.commitSha).slice(0, 7)} difere do job ${String(job.commitSha).slice(0, 7)}`
                  : !Boolean(deployConfig.commitSha) || !Boolean(candidateImage)
                    ? "workspace/imagem do commit não preparados"
                    : "orquestrador sem as operações do pipeline sequencial";
            throw new DeployFailure(
              `Pipeline sequencial AUTORIZADO, mas não executável: ${reason}. ` +
                "O deploy foi bloqueado antes de qualquer build; a produção não foi tocada. " +
                "Corrija a condição ou remova o projeto da allowlist — não há fallback silencioso.",
              false,
            );
          }
          const hostWait = await this.resourcePreflight.waitForSafeHost({
            // A política é a MESMA do preflight da fila: requisito base do
            // build (plano automático ou 1024) + o HEADROOM da produção
            // (limite - uso atual) + margem + staging. MemAvailable já
            // desconta o consumo atual, por isso o limite inteiro da produção
            // não é somado de novo.
            productionLimitMb: plan.productionLimitMb,
            productionContainerName: project.containerName,
            requiredMemoryMb: buildPlan?.builderRequirementMb,
            requiredDiskMb: undefined,
            stagingReservationMb: plan.stagingLimitMb,
            log: (message) => this.deployLogger.log("staging-start", context, message),
          });
          if (!hostWait.safe) {
            throw new DeployFailure(
              `O host não ficou com recursos para o build em ${hostWait.waitedSec}s (${hostWait.reason}). ` +
                "A versão em produção não foi tocada - o deploy pode ser tentado de novo mais tarde.",
              false,
            );
          }
          const buildStartedAt = Date.now();
          const stagingLog = await this.orchestrator.deployStaging(deployConfig);
          const buildDurationMs = Date.now() - buildStartedAt;
          // A partir daqui o container de TESTE existe: se algo falhar antes
          // do cleanup, o estado dele é capturado antes de ser removido.
          stagingCreated = true;
          await this.deployJobRepository.save(job.withDurations(buildDurationMs, null));
          this.deployLogger.log("staging-start", context, "build concluído", { buildDurationMs });
          deployRecord = await this.deployRecordRepository.save(
            deployRecord.appendLog(`--- build/staging ---\n${stagingLog}`),
          );
        }

        await this.setStage(job, "staging-health", context);
        // O timeout do staging é configurável POR PROJETO (o default é o de
        // sempre). O da produção não muda.
        const stagingHealthTimeout = decideStagingHealthTimeout({
          overrideSeconds: project.stagingHealthTimeoutSeconds,
          defaultSeconds: DEFAULT_STAGING_HEALTH_TIMEOUT_SECONDS,
        });
        if (stagingHealthTimeout.applied) {
          this.deployLogger.log("staging-health", context, stagingHealthTimeout.note ?? "", {
            timeoutSeconds: stagingHealthTimeout.seconds,
            source: stagingHealthTimeout.source,
          });
        }
        const stagingHealthy = await this.healthChecker.waitUntilHealthy(
          deployConfig.staging.hostPort,
          stagingHealthTimeout.seconds * 1000,
          this.healthCheckOptions(deployConfig),
        );
        if (!stagingHealthy) {
          throw new DeployFailure(
            `Container de teste subiu mas não respondeu${this.healthContractLabel(deployConfig)} em ${stagingHealthTimeout.seconds}s. A versão em produção não foi tocada.`,
            false,
          );
        }
      } else {
        // Deploy direto (staging desabilitado): se a imagem do commit ainda
        // NÃO existe, o promote vai BUILDAR. Nesse caso a proteção de disco/
        // memória precisa rodar IMEDIATAMENTE antes, igual ao staging.
        const candidateExists = candidateImage
          ? await this.orchestrator.imageReferenceExists(candidateImage)
          : false;
        if (!candidateExists) {
          const hostWait = await this.resourcePreflight.waitForSafeHost({
            productionLimitMb: plan.productionLimitMb,
            productionContainerName: project.containerName,
            requiredMemoryMb: buildPlan?.builderRequirementMb,
            requiredDiskMb: undefined,
            stagingReservationMb: 0,
            log: (message) => this.deployLogger.log("staging-start", context, message),
          });
          if (!hostWait.safe) {
            throw new DeployFailure(
              `O host não ficou com recursos para o build direto em ${hostWait.waitedSec}s (${hostWait.reason}). ` +
                "A versão em produção não foi tocada - o deploy pode ser tentado de novo mais tarde.",
              false,
            );
          }
        }
        await this.setStage(job, "staging-start", context);
        deployRecord = await this.deployRecordRepository.save(
          deployRecord.appendLog("--- deploy direto (sem container de teste, configurado nas Configurações) ---"),
        );
      }

      // O pipeline sequencial libera o staging ANTES da promoção e reavalia
      // a memória: nesse momento só produção + novo container importam. Sem a
      // reavaliação, a estratégia não é usada.
      if (!nonPromoting && sequentialImageId && candidateImage) {
        const verifiedImageId = await this.orchestrator.imageId?.(candidateImage);
        if (!verifiedImageId || verifiedImageId !== sequentialImageId) {
          throw new DeployFailure(
            "A imagem construída mudou antes da promoção; a produção não foi tocada.",
            false,
          );
        }
        try {
          await this.orchestrator.removeStaging({
            projectPath: deployConfig.projectPath,
            containerName: deployConfig.containerName,
            composeFilePath: deployConfig.composeFilePath,
          });
        } catch (error) {
          throw new DeployFailure(
            `Não foi possível remover o staging (${(error as Error).message}); a promoção foi bloqueada ` +
              "e a produção não foi tocada.",
            false,
          );
        }
        stagingRemoved = true;
        blueGreenReady = blueGreenRequested && Boolean(deployConfig.candidate);
        const promotionWait = blueGreenReady
          ? await this.resourcePreflight.waitForSafeHost({
              // Coexistência: o container atual continua atendendo enquanto o
              // candidato de produção sobe na porta alternativa. A reserva é o
              // limite inteiro do candidato (mesmo piso/margem do staging).
              phase: "staging",
              productionLimitMb: plan.productionLimitMb,
              productionContainerName: project.containerName,
              requiredMemoryMb: 0,
              stagingReservationMb: plan.productionLimitMb,
              log: (message) => this.deployLogger.log("promote", context, message),
            })
          : await this.resourcePreflight.waitForSafeHost({
              productionLimitMb: plan.productionLimitMb,
              productionContainerName: project.containerName,
              requiredMemoryMb: plan.productionLimitMb,
              stagingReservationMb: 0,
              log: (message) => this.deployLogger.log("promote", context, message),
            });
        if (!promotionWait.safe) {
          throw new DeployFailure(
            blueGreenReady
              ? `Build e staging concluídos, mas o host não tem memória segura para a coexistência ` +
                `(atual + candidato) em ${promotionWait.waitedSec}s (${promotionWait.reason}). ` +
                "A produção não foi tocada; a imagem construída permanece no servidor."
              : `Build e staging concluídos, mas o host não ficou seguro para a promoção em ${promotionWait.waitedSec}s ` +
                `(${promotionWait.reason}). A produção não foi tocada; a imagem construída permanece no servidor.`,
            false,
          );
        }
      }

      // ------------------------------------------------------------------
      // 6/7. promote + saúde da produção
      //
      // Modo staging-only: a validação termina no health do container de
      // teste. Nada é promovido, nenhuma imagem do projeto muda e o
      // container de produção não é reiniciado.
      // ------------------------------------------------------------------
      if (!nonPromoting) {
        // RECUPERAÇÃO PRECISA ESTAR PREPARADA ANTES DE TOCAR NA PRODUÇÃO.
        //
        // O alvo de rollback escolhe, nesta ordem: snapshot vivo, compose
        // estável e, por último, o compose DESTE job (mesma configuração que
        // será promovida, com a tag anterior explícita). Se nenhum arquivo
        // existir, o rollback não tem como recriar o container: bloqueia.
        const rollbackConfig = await this.rollbackDeployConfig(deployConfig, context);
        const rollbackComposePath = path.resolve(
          projectPath,
          rollbackConfig.composeFilePath ?? COMPOSE_FILENAME,
        );
        if (!(await fileExists(rollbackComposePath))) {
          throw new DeployFailure(
            "Recuperação NÃO preparada: não existe snapshot, compose estável nem compose do job " +
              `(${rollbackComposePath}). Promoção bloqueada; a produção não foi tocada. ` +
              "Restaure a configuração de produção antes de tentar novamente.",
            false,
          );
        }

        // PRÉ-REQUISITO DE RECUPERAÇÃO + ADOÇÃO SEGURA (P1-3).
        // O alvo de rollback é SEMPRE comprovado: currentImage existente ou a
        // imagem que o container real executa (adotada). Nada é inventado.
        const recoveryTarget = await this.resolvePromotionRecoveryTarget(project, deployConfig, context);
        if (recoveryTarget !== project.currentImage) {
          previousImage = recoveryTarget;
          job = job.withImageInfo({ previousImage, candidateImage, imageTag });
          await this.deployJobRepository.save(job);
        }

        // A imagem PROMOVIDA tem que ser EXATAMENTE a homologada no staging.
        // Reconfere o ID imediatamente antes de tocar na produção.
        if (isolatedStagingHandled && candidateImage && this.isolatedStaging) {
          const sameImage = await this.isolatedStaging.verifyImageUnchanged({
            projectId: project.id,
            projectName: project.name,
            commitSha: prepared.sha,
            imageReference: candidateImage,
            expectedImageId: isolatedImageId,
          });
          if (!sameImage) {
            throw new DeployFailure(
              "A imagem candidata mudou desde o staging isolado; promoção bloqueada (a produção não foi tocada).",
              false,
            );
          }
        }

        // Estado ANTES da promoção: usado para decidir se uma falha do comando
        // realmente chegou a alterar a produção (P1-1).
        const beforePromotion = await this.orchestrator.inspectProductionContainer(
          deployConfig.containerName,
        );
        if (
          blueGreenReady &&
          (!previousImage || beforePromotion.kind !== "known" || !beforePromotion.running)
        ) {
          blueGreenReady = false;
          this.deployLogger.warn(
            "promote",
            context,
            "Blue-green desativado neste deploy: não há container anterior em execução comprovado para coexistência/rollback.",
          );
        }

        await this.setStage(job, "promote", context);
        // Blue-green: a partir daqui a troca de tráfego já pode alterar a
        // produção. O método devolve o resultado e executa o rollback de
        // tráfego/container antigo quando necessário.
        let promoteLog: string;
        if (blueGreenReady && deployConfig.candidate && sequentialImageId && candidateImage) {
          const domains = await this.resolveProjectDomains(project);
          const outcome = await this.runBlueGreenPromotion({
            job,
            project,
            deployConfig,
            rollbackConfig,
            domains,
            previousImage,
            sequentialImageId,
            context,
          });
          if (!outcome.ok) {
            rollbackAttempted = rollbackAttempted || outcome.rollbackAttempted;
            rollbackSucceeded = outcome.rollbackSucceeded;
            promoted = outcome.productionTouched;
            if (outcome.rollbackAttempted) {
              await this.deployJobRepository.save(job.withRollback(true, outcome.rollbackSucceeded));
            }
            throw outcome.error;
          }
          promoted = true;
          promoteLog = outcome.log;
        } else {
          // A partir daqui a produção PODE ser alterada mesmo que o comando
          // retorne erro: nunca assumir que o container ficou intacto.
          promoted = true;
          try {
            promoteLog = await this.orchestrator.promote(deployConfig, {
              deployJobId: job.id,
              projectId: project.id,
              containerName: deployConfig.containerName,
              kind: "promote",
              previousImage,
            });
          } catch (error) {
            const disposition = await this.classifyPromotionFailure(
              error,
              beforePromotion,
              deployConfig,
              previousImage,
              job,
              context,
            );
            rollbackSucceeded = disposition.rollbackSucceeded;
            rollbackAttempted = rollbackAttempted || disposition.rollbackAttempted;
            throw disposition.failure;
          }
        }

        // Log do promote é bookkeeping: não pode transformar um deploy bom em
        // falha nem impedir o health check.
        try {
          deployRecord = await this.deployRecordRepository.save(
            deployRecord.appendLog(`--- promote ---\n${promoteLog}`),
          );
        } catch (error) {
          this.deployLogger.warn(
            "promote",
            context,
            `não foi possível registrar o log da promoção: ${(error as Error).message}`,
          );
        }

        await this.setStage(job, "production-health", context);
        // PIPELINE SEQUENCIAL: prova que a produção está executando a MESMA
        // imagem construída e validada. Tag sozinha não é prova. Divergência
        // dispara rollback imediato para a imagem anterior.
        if (sequentialImageId && deployConfig && this.orchestrator.containerImageId) {
          const productionContainerName = deployConfig.containerName;
          const verification = await verifyProductionImage({
            expectedImageId: sequentialImageId,
            inspect: () => this.orchestrator.containerImageId!(productionContainerName),
            timeoutMs: promotionImageTimeoutMs(),
            log: (message) => this.deployLogger.warn("promote", context, message),
          });
          if (verification.kind !== "correct") {
            await this.setStage(job, "rollback", context);
            const outcome = await this.rollbackIfPossible(
              await this.rollbackDeployConfig(deployConfig, context),
              previousImage,
              context,
            );
            rollbackAttempted = rollbackAttempted || outcome.attempted;
            rollbackSucceeded = outcome.restored && outcome.healthy;
            await this.deployJobRepository.save(job.withRollback(true, rollbackSucceeded));
            const detail =
              verification.kind === "incorrect"
                ? `a produção executava ${verification.imageId.slice(0, 19)}…, diferente da imagem validada`
                : `não foi possível confirmar a imagem da produção: ${verification.reason}`;
            throw new DeployFailure(
              rollbackSucceeded
                ? `Promoção inconsistente: ${detail}. Rollback executado: a versão anterior está no ar.`
                : `Promoção inconsistente: ${detail}. O rollback não pôde ser confirmado. ` +
                  "ESTADO INDETERMINADO: valide o serviço antes de outro deploy.",
              !rollbackSucceeded,
            );
          }
        }
        const productionHealthy = await this.healthChecker.waitUntilHealthy(
          deployConfig.hostPort,
          this.productionHealthTimeoutMs(deployConfig),
          this.healthCheckOptions(deployConfig),
        );

        if (!productionHealthy) {
          await this.setStage(job, "rollback", context);
          const outcome = await this.rollbackIfPossible(
            await this.rollbackDeployConfig(deployConfig, context),
            previousImage,
            context,
          );
          rollbackAttempted = rollbackAttempted || outcome.attempted;
          rollbackSucceeded = outcome.restored && outcome.healthy;
          await this.deployJobRepository.save(job.withRollback(true, rollbackSucceeded));
          throw new DeployFailure(
            rollbackSucceeded
              ? `A versão nova não respondeu em produção. Rollback executado: a versão anterior está no ar de novo.`
              : outcome.restored
                ? `A versão nova não respondeu em produção${this.healthContractLabel(deployConfig)} em ${this.rollbackTimeoutSeconds(deployConfig)}s. ` +
                  `A imagem anterior FOI RESTAURADA, mas a saúde dela não foi confirmada. ` +
                  `ESTADO INDETERMINADO: não inicie outro deploy sem validar o serviço ou reconciliar.`
                : `A versão nova não respondeu em produção e o ROLLBACK FALHOU. Ação manual necessária.`,
            !rollbackSucceeded,
          );
        }

        const deployed = project
          .withDeployment(deployConfig.containerName, deployConfig.hostPort)
          .withImages(candidateImage, previousImage)
          .withLastDeployStatus("succeeded")
          // O projeto saiu do estado "adotado": ele passou por um deploy com a
          // política nova, então o limite efetivo passa a valer como estado
          // atual (e a reconciliação vai confirmar no próximo boot).
          .withRuntimeObservation({
            productionMemoryLimitMb: deployConfig.memoryLimitMb,
            runtimeSnapshot: updateSnapshotMemoryLimit(project.runtimeSnapshot, deployConfig.memoryLimitMb),
            grandfathered: false,
            grandfatheredAt: project.grandfatheredAt,
            runtimeDriftDetected: false,
            runtimeDriftDetails: null,
          });

        // (1) BANCO antes do compose estável: se a persistência falhar, a
        // produção nova é revertida usando o compose AINDA antigo. Assim
        // banco, produção e compose voltam juntos à versão anterior.
        try {
          await this.repository.save(deployed);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.deployLogger.error("complete", context, `falha ao registrar a nova versão no banco: ${message}`);
          await this.setStage(job, "rollback", context);
          const outcome = await this.rollbackIfPossible(
            await this.rollbackDeployConfig(deployConfig, context),
            previousImage,
            context,
          );
          rollbackAttempted = rollbackAttempted || outcome.attempted;
          rollbackSucceeded = outcome.restored && outcome.healthy;
          await this.deployJobRepository.save(job.withRollback(true, rollbackSucceeded));
          throw new DeployFailure(
            rollbackSucceeded
              ? `O container subiu, mas a imagem não pôde ser registrada no banco. Rollback executado: produção, banco e compose permanecem na versão anterior.`
              : outcome.restored
                ? `O container subiu, o banco NÃO foi atualizado e a imagem anterior foi restaurada, mas a saúde dela não foi confirmada. ` +
                  `ESTADO INDETERMINADO: não inicie outro deploy sem validar o serviço ou reconciliar.`
                : `O container subiu, o banco NÃO foi atualizado e o ROLLBACK FALHOU. ` +
                  `ESTADO INDETERMINADO: não inicie outro deploy sem verificar o container e o banco manualmente.`,
            !rollbackSucceeded,
          );
        }

        // (2) COMPOSE ESTÁVEL depois do banco, com UMA nova tentativa. Se
        // ainda falhar, NÃO derruba a produção recém-validada: registra estado
        // indeterminado e exige intervenção (o compose anterior está em
        // `.previous` e no arquivo estável atual).
        try {
          await this.publishStableCompose(projectPath, jobComposeFile, context);
        } catch (firstError) {
          const firstMessage = firstError instanceof Error ? firstError.message : String(firstError);
          this.deployLogger.warn(
            "complete",
            context,
            `falha ao publicar o compose estável (${firstMessage}); tentando mais uma vez`,
          );
          try {
            await this.publishStableCompose(projectPath, jobComposeFile, context);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            preserveJobCompose = true;
            this.deployLogger.error(
              "complete",
              context,
              `ESTADO INDETERMINADO: compose estável NÃO publicado (${message})`,
            );
            throw new DeployFailure(
              `O container e o banco foram atualizados, mas o compose estável não pôde ser publicado (${message}). ` +
                `ESTADO INDETERMINADO: a produção roda a versão nova e o compose estável continua sendo o anterior. ` +
                `O compose desta tentativa foi PRESERVADO em ${jobComposeFile} para recuperação manual. ` +
                `Não inicie outro deploy antes de conferir.`,
              false,
              true,
            );
          }
        }
      } else {
        this.deployLogger.log(
          "staging-health",
          context,
          "staging-only: promoção pulada - a produção NÃO foi alterada",
          { commit: prepared.sha },
        );
      }

      // O ambiente só é considerado APLICADO depois de promoção + health +
      // compose estável. Grava apenas o hash, nunca os valores.
      if (!nonPromoting && this.envApplyState) {
        try {
          await this.envApplyState.write(project.id, {
            fingerprint: envFiles.fingerprint,
            jobId: job.id,
            appliedAt: new Date().toISOString(),
          });
        } catch (error) {
          this.deployLogger.warn(
            "complete",
            context,
            `ambiente aplicado, mas o marcador não pôde ser gravado: ${(error as Error).message}`,
          );
        }
      }

      // ------------------------------------------------------------------
      // 8. sucesso
      // ------------------------------------------------------------------
      // Limpeza do container de teste é best-effort: uma falha aqui não pode
      // marcar como "failed" uma produção já validada/coerente.
      await this.setStage(job, "cleanup", context);
      if (!isolatedStagingHandled) {
        await this.removeStagingIgnoringErrors(deployConfig, context);
      }
      stagingRemoved = true;

      await this.setStage(job, "complete", context);

      if (stagingOnly) {
        // Validação concluída sem promoção: currentImage/previousImage e o
        // estado do projeto ficam EXATAMENTE como estavam.
        await this.deployRecordRepository.save(deployRecord.withResult("success", null));
        await this.deployJobRepository.save(job.withStatus("succeeded"));
        this.deployLogger.log("complete", context, "staging-only concluído (produção não foi alterada)", {
          image: candidateImage,
        });
        return;
      }

      // Bookkeeping não derruba nem "desmarca" um deploy já coerente.
      try {
        await this.deployRecordRepository.save(deployRecord.withResult("success", null));
        await this.deployJobRepository.save(job.withStatus("succeeded"));
      } catch (error) {
        this.deployLogger.warn(
          "complete",
          context,
          `deploy concluído, mas o histórico não pôde ser registrado: ${(error as Error).message}`,
        );
      }
      this.deployLogger.log("complete", context, "deploy concluído", { image: candidateImage });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const productionAffected =
        error instanceof DeployFailure ? error.productionAffected : promoted && !rollbackSucceeded;

      // A aplicação em produção só é marcada como quebrada quando a nova
      // versão realmente entrou e NÃO deu pra voltar. Falha de staging (ou
      // deploy com rollback bem-sucedido) mantém o runtime como estava -
      // cron, backup e terminal continuam funcionando.
      // staging-only não mexe no estado do projeto: a produção não foi tocada.
      if (!nonPromoting) {
        let current = await this.repository.findById(project.id);
        if (current) {
          if (productionAffected) {
            current = current.withFailedDeployment();
          }
          // INDETERMINADO é persistido no banco: sobrevive a restart do Core e
          // bloqueia novos deploys do MESMO projeto até reconciliação segura.
          const nextDeployStatus = rollbackSucceeded
            ? "rolled-back"
            : productionAffected || (error instanceof DeployFailure && error.indeterminate)
              ? "indeterminate"
              : "failed";
          current = current.withLastDeployStatus(nextDeployStatus);
          await this.repository.save(current);
          if (nextDeployStatus === "indeterminate") {
            this.deployLogger.error(
              "complete",
              context,
              "ESTADO INDETERMINADO persistido: novos deploys deste projeto exigem reconciliação",
            );
          }
        }
      }

      // DIAGNÓSTICO DO STAGING (somente observabilidade): se o container de
      // teste chegou a existir, captura estado + últimos logs ANTES do
      // cleanup do finally. Best-effort: nunca substitui a causa original
      // nem impede a remoção do container.
      if (deployConfig && stagingCreated && !stagingRemoved) {
        const diagnostics = await this.captureStagingDiagnostics(deployConfig, context);
        if (diagnostics) {
          deployRecord = deployRecord.appendLog(diagnostics);
        }
      }

      if (error instanceof SequentialDeployError && error.buildLog) {
        deployRecord = deployRecord.appendLog(`--- build (sequencial) ---\n${error.buildLog}`);
      }

      await this.deployRecordRepository.save(deployRecord.withResult("failed", message));
      const jobNow = (await this.deployJobRepository.findById(job.id)) ?? job;
      await this.deployJobRepository.save(
        jobNow.withError(message).withStatus(rollbackSucceeded ? "failed" : "failed"),
      );
      this.deployLogger.error(
        jobNow.stage ?? "unknown",
        { ...context, commitSha: jobNow.commitSha },
        `deploy falhou: ${message}`,
        { productionAffected, rollbackSucceeded },
      );
      throw error;
    } finally {
      // 1) Cleanup do container de teste PRIMEIRO: assim a candidata de um
      // staging reprovado deixa de estar "em uso" e pode ser auditada/limpa.
      if (deployConfig && !stagingRemoved && !isolatedStagingHandled && !buildOnly) {
        await this.removeStagingIgnoringErrors(deployConfig, context);
      }

      // 2) AUDITORIA/GC (somente leitura em dry-run; apply só se explícito).
      if (!buildOnly) {
        await this.runImageGcAudit(job, context);
      }

      // 3) Política LEGADA de imagens. Quando o GC novo está em apply, ele é
      // a ÚNICA autoridade de remoção e o prune legado não roda. Em dry-run,
      // o legado usa a MESMA retenção (1) do planejador.
      const gcMode = normalizeImageGcMode(process.env.KORRELO_IMAGE_GC_MODE).mode;
      if (!buildOnly && deployConfig?.imageName && gcMode !== "apply") {
        let protectedImages: string[] = [project.currentImage, project.previousImage, candidateImage].filter(
          (image): image is string => Boolean(image),
        );
        let pruneAllowed = true;
        try {
          const [queued, running] = await Promise.all([
            this.deployJobRepository.findAllByStatus("queued"),
            this.deployJobRepository.findAllByStatus("running"),
          ]);
          const pending = [...queued, ...running]
            .filter((other) => other.id !== job.id)
            .map((other) => other.candidateImage)
            .filter((image): image is string => Boolean(image));
          protectedImages = [...new Set([...protectedImages, ...pending])];
        } catch (error) {
          // Sem certeza sobre jobs pendentes, não remove nada.
          pruneAllowed = false;
          this.deployLogger.warn(
            "cleanup",
            context,
            `prune de imagens pulado: jobs pendentes não puderam ser lidos (${(error as Error).message})`,
          );
        }
        if (pruneAllowed) {
          try {
            const removed = await this.orchestrator.pruneProjectImages({
              imageName: deployConfig.imageName,
              protectedImages,
            });
            if (removed) {
              this.deployLogger.log("cleanup", context, `imagens antigas removidas: ${removed}`);
            }
          } catch (error) {
            this.logger.warn(`Falha ao limpar imagens antigas: ${(error as Error).message}`);
          }
        }
      }

      // 4) Cache de build + imagens dangling. Falhas/cancelamentos preservam
      // o cache para a próxima tentativa; só limpa após um resultado
      // concluído (promoção ou staging-only aprovado).
      if (!buildOnly && (promoted || stagingOnly)) {
        await this.cleanupBuildCache(job, context);
      }

      // 5) Compose/env POR JOB são temporários; o estável e o `.previous` ficam.
      if (deployConfig) {
        const preserve = preserveJobCompose || (promoted && rollbackAttempted && !rollbackSucceeded);
        await this.cleanupJobComposeArtifacts(deployConfig, context, preserve);
      }
    }
  }

  /**
   * Executa a auditoria dry-run de imagens quando não há conflito.
   *
   * - não roda durante self-update, sem lock do worker ou com outro job;
   * - timeout finito (KORRELO_IMAGE_GC_AUDIT_TIMEOUT_MS, default 8s);
   * - qualquer erro/timeout só gera WARN, jamais falha o deploy.
   */
  private async runImageGcAudit(
    job: DeployJob,
    context: { deployJobId: string; projectId: string; commitSha: string | null },
  ): Promise<void> {
    if (!this.imageGcAudit) return;
    try {
      if (this.deployLock && !this.deployLock.isHeldByMe()) {
        this.deployLogger.warn("cleanup", context, "auditoria de imagens pulada: lock do worker não é deste processo");
        return;
      }
      const selfUpdate = this.selfUpdateState ?? defaultSelfUpdateState;
      if (selfUpdate.isRunning()) {
        this.deployLogger.warn("cleanup", context, "auditoria de imagens pulada: self-update em andamento");
        return;
      }
      const running = await this.deployJobRepository.findAllByStatus("running");
      if (running.some((other) => other.id !== job.id)) {
        this.deployLogger.warn("cleanup", context, "auditoria de imagens pulada: outro deploy em andamento");
        return;
      }

      const parsed = Number.parseInt(process.env.KORRELO_IMAGE_GC_AUDIT_TIMEOUT_MS ?? "", 10);
      const timeoutMs = Number.isFinite(parsed) && parsed > 0 ? parsed : 8_000;
      const timeout = new Promise<"timeout">((resolve) =>
        setTimeout(() => resolve("timeout"), timeoutMs),
      );
      const result = await Promise.race([this.imageGcAudit.audit(), timeout]);
      if (result === "timeout") {
        this.deployLogger.warn(
          "cleanup",
          context,
          `auditoria de imagens excedeu ${timeoutMs}ms (segue em segundo plano, sem efeito no deploy)`,
        );
      }
    } catch (error) {
      this.deployLogger.warn(
        "cleanup",
        context,
        `auditoria de imagens falhou (não afeta o deploy): ${(error as Error).message}`,
      );
    }
  }

  /**
   * Limpeza do cache de build/imagens dangling APÓS o deploy.
   *
   * POR QUE AQUI (e não só no promote): um staging que falha nunca promove,
   * então o cache daquele build ficava preso para sempre. O `finally` cobre
   * sucesso, falha de staging, falha de promoção e rollback.
   *
   * CONCORRÊNCIA VERIFICADA NO MOMENTO DA EXECUÇÃO (não no início do deploy):
   *  1. este processo precisa ser o dono do lock do worker de deploy;
   *  2. nenhum self-update/rollout do Core pode estar em andamento;
   *  3. nenhum OUTRO job de deploy pode estar em execução.
   *
   * Se qualquer condição falhar, a limpeza é RECUSADA e registrada. Erros
   * da própria limpeza também são registrados e nunca propagam (estamos no
   * finally do deploy).
   */
  private async cleanupBuildCache(
    job: DeployJob,
    context: { deployJobId: string; projectId: string; commitSha: string | null },
  ): Promise<void> {
    try {
      const reasons: string[] = [];

      if (this.deployLock && !this.deployLock.isHeldByMe()) {
        reasons.push("lock do worker de deploy não pertence a este processo");
      }

      const selfUpdate = this.selfUpdateState ?? defaultSelfUpdateState;
      if (selfUpdate.isRunning()) {
        reasons.push("self-update do Korrelo em andamento");
      }

      const running = await this.deployJobRepository.findAllByStatus("running");
      const others = running.filter((other) => other.id !== job.id);
      if (others.length > 0) {
        reasons.push(`outro deploy em andamento (${others.map((other) => other.id).join(", ")})`);
      }

      if (reasons.length > 0) {
        this.deployLogger.warn(
          "cleanup",
          context,
          `limpeza do cache de build recusada: ${reasons.join("; ")}`,
        );
        return;
      }

      const result = await this.orchestrator.pruneUnusedBuildArtifacts();
      const imageLine = "prune global de imagens: desativado (limpeza por job)";
      const builderLine = "prune global do builder: desativado";
      const isolatedLine = result.isolatedBuilderPrune
        ? result.isolatedBuilderPrune.ok
          ? `cache do builder isolado: ok (${result.isolatedBuilderPrune.output ?? "podado"})`
          : `cache do builder isolado: FALHOU (${result.isolatedBuilderPrune.error ?? "erro desconhecido"})`
        : null;
      const summary = [imageLine, builderLine, isolatedLine].filter(Boolean).join("; ");

      if (
        result.imagePrune.ok &&
        result.builderPrune.ok &&
        (!result.isolatedBuilderPrune || result.isolatedBuilderPrune.ok)
      ) {
        this.deployLogger.log("cleanup", context, `limpeza de cache concluída - ${summary}`);
      } else {
        this.deployLogger.warn("cleanup", context, `limpeza de cache parcial - ${summary}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deployLogger.warn("cleanup", context, `falha ao limpar cache de build: ${message}`);
    }
  }

  /**
   * Rollback: volta a produção pra imagem anterior.
   *
   * Só mexe na APLICAÇÃO (container). Volume e banco ficam intactos - se o
   * deploy tiver um migration incompatível, o rollback de aplicação pode
   * não ser suficiente (e isso é registrado no log).
   */
  /** Timeout (ms) efetivo da produção/rollback deste projeto. */
  private productionHealthTimeoutMs(config: DeployConfig): number {
    return config.healthTimeoutMs ?? HEALTH_CHECK_TIMEOUT_MS;
  }

  private rollbackTimeoutSeconds(config: DeployConfig): number {
    return Math.round(this.productionHealthTimeoutMs(config) / 1000);
  }

  /** Contrato de saúde do projeto (readiness 2xx quando configurado). */
  private healthCheckOptions(config: DeployConfig): HealthCheckOptions {
    if (config.healthCheckPath) {
      return { path: config.healthCheckPath, require2xx: true };
    }
    return { require2xx: config.healthCheckRequire2xx === true };
  }

  private healthContractLabel(config: DeployConfig): string {
    return config.healthCheckPath ? ` (HTTP 2xx em ${config.healthCheckPath})` : "";
  }

  private async resolveProjectDomains(project: Project): Promise<string[]> {
    const domains: string[] = [];
    if (project.customDomain) domains.push(project.customDomain);
    if (this.domainAliasRepository) {
      try {
        for (const alias of await this.domainAliasRepository.findByProjectId(project.id)) {
          if (alias && !domains.includes(alias)) domains.push(alias);
        }
      } catch (error) {
        this.logger.warn(
          `[deploy] não foi possível ler aliases de domínio do projeto ${project.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    return domains;
  }

  /**
   * Promoção blue-green via nginx + slot candidato de produção.
   *
   * O container atual continua atendendo o tráfego (hostPort) durante todo o
   * startup/healthcheck do candidato (candidateHostPort). Só depois do
   * candidato aprovado o nginx é recarregado para a porta nova. O container
   * antigo é mantido rodando como standby até o tráfego já estar no candidato;
   * então o container canônico novo sobe na porta original e, após o
   * healthcheck, o nginx volta para a porta de produção. Falhas antes da troca
   * não tocam a produção; falhas depois da troca revertem o tráfego para o
   * container/imagem anterior (usando o candidato saudável enquanto o antigo é
   * restaurado, sem downtime público).
   */
  private async runBlueGreenPromotion(input: {
    job: DeployJob;
    project: Project;
    deployConfig: DeployConfig;
    rollbackConfig: DeployConfig;
    domains: string[];
    previousImage: string | null;
    sequentialImageId: string;
    context: { deployJobId: string; projectId: string; commitSha: string | null };
  }): Promise<BlueGreenPromotionOutcome> {
    const { job, project, deployConfig, rollbackConfig, domains, previousImage, sequentialImageId, context } =
      input;
    const candidate = deployConfig.candidate;
    const switchPort = this.domainProvisioner?.switchPort?.bind(this.domainProvisioner);
    const startCandidate = this.orchestrator.startCandidate?.bind(this.orchestrator);
    const removeCandidate = this.orchestrator.removeCandidate?.bind(this.orchestrator);
    const stopContainer = this.orchestrator.stopContainer?.bind(this.orchestrator);
    const startContainer = this.orchestrator.startContainer?.bind(this.orchestrator);
    const removeContainer = this.orchestrator.removeContainer?.bind(this.orchestrator);
    if (
      !candidate ||
      !domains[0] ||
      !switchPort ||
      !startCandidate ||
      !removeCandidate ||
      !stopContainer ||
      !startContainer ||
      !removeContainer
    ) {
      return {
        ok: false,
        log: "",
        rollbackAttempted: false,
        rollbackSucceeded: false,
        productionTouched: false,
        error: new DeployFailure(
          "Promoção blue-green indisponível neste host/projeto (domínio/nginx/orquestrador sem suporte à troca de tráfego).",
          false,
        ),
      };
    }

    const oldContainer = deployConfig.containerName;
    const logLines: string[] = [];
    const log = (message: string, fields?: Record<string, unknown>) => {
      logLines.push(message);
      this.deployLogger.log("promote", context, `[blue-green] ${message}`, fields);
    };
    const logWarn = (message: string, fields?: Record<string, unknown>) => {
      logLines.push(`WARN: ${message}`);
      this.deployLogger.warn("promote", context, `[blue-green] ${message}`, fields);
    };
    let candidateStarted = false;
    let oldStopped = false;
    let oldRemoved = false;
    let trafficToCandidate = false;

    const cleanupCandidate = async (): Promise<void> => {
      if (!candidateStarted) return;
      try {
        await removeCandidate(deployConfig);
        candidateStarted = false;
      } catch (error) {
        logWarn("falha ao remover candidato", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };

    try {
      log("subindo candidato de produção", {
        candidate: candidate.containerName,
        candidatePort: candidate.hostPort,
        domains,
      });
      const candidateLog = await startCandidate(deployConfig, {
        deployJobId: job.id,
        projectId: project.id,
        candidateContainerName: candidate.containerName,
      });
      candidateStarted = true;
      if (candidateLog) logLines.push(candidateLog);

      const candidateImageId = await this.orchestrator.containerImageId?.(candidate.containerName);
      if (!candidateImageId || candidateImageId !== sequentialImageId) {
        throw new Error(
          `candidato executa imagem ${candidateImageId ?? "desconhecida"}, diferente da validada no staging (${sequentialImageId})`,
        );
      }
      const candidateHealthy = await this.healthChecker.waitUntilHealthy(
        candidate.hostPort,
        this.productionHealthTimeoutMs(deployConfig),
        this.healthCheckOptions(deployConfig),
      );
      if (!candidateHealthy) {
        throw new Error(
          `candidato de produção não respondeu${this.healthContractLabel(deployConfig)} em ${this.rollbackTimeoutSeconds(deployConfig)}s`,
        );
      }
      log("candidato aprovado no healthcheck" + this.healthContractLabel(deployConfig), {
        port: candidate.hostPort,
      });

      log("trocando tráfego do nginx para o candidato", {
        fromPort: deployConfig.hostPort,
        toPort: candidate.hostPort,
      });
      await switchPort(domains, deployConfig.hostPort, candidate.hostPort);
      trafficToCandidate = true;

      // O tráfego já é atendido pelo candidato; libera hostPort e sobe o
      // container canônico com a imagem nova (mesmo contrato de compose).
      log("liberando a porta de produção do container anterior", {
        container: oldContainer,
        port: deployConfig.hostPort,
      });
      await stopContainer(oldContainer);
      oldStopped = true;
      await removeContainer(oldContainer);
      oldRemoved = true;
      log("subindo container canônico novo", {
        container: oldContainer,
        port: deployConfig.hostPort,
      });
      const promoteOutput = await this.orchestrator.promote(deployConfig, {
        deployJobId: job.id,
        projectId: project.id,
        containerName: oldContainer,
        kind: "promote",
        previousImage,
      });
      if (promoteOutput) logLines.push(promoteOutput);

      const verification = await verifyProductionImage({
        expectedImageId: sequentialImageId,
        inspect: () => this.orchestrator.containerImageId!(oldContainer),
        timeoutMs: promotionImageTimeoutMs(),
        log: (message) => this.deployLogger.warn("promote", context, message),
      });
      if (verification.kind !== "correct") {
        throw new Error(
          verification.kind === "incorrect"
            ? `container canônico executa ${verification.imageId.slice(0, 19)}…, diferente da imagem validada`
            : `não foi possível confirmar a imagem do container canônico: ${verification.reason}`,
        );
      }
      const canonicalHealthy = await this.healthChecker.waitUntilHealthy(
        deployConfig.hostPort,
        this.productionHealthTimeoutMs(deployConfig),
        this.healthCheckOptions(deployConfig),
      );
      if (!canonicalHealthy) {
        throw new Error(
          `container canônico novo não respondeu${this.healthContractLabel(deployConfig)} em ${this.rollbackTimeoutSeconds(deployConfig)}s`,
        );
      }
      log("container canônico novo aprovado; devolvendo tráfego para a porta de produção", {
        fromPort: candidate.hostPort,
        toPort: deployConfig.hostPort,
      });
      await switchPort(domains, candidate.hostPort, deployConfig.hostPort);

      // Limpeza best-effort: a produção já está no container canônico novo.
      await cleanupCandidate();
      log("promoção blue-green concluída sem downtime", {
        activeContainer: oldContainer,
        activePort: deployConfig.hostPort,
      });
      return { ok: true, log: logLines.join("\n") };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logWarn("falha na promoção blue-green", { error: message });

      // Falha ANTES da troca de tráfego: produção não foi alterada.
      if (!trafficToCandidate) {
        await cleanupCandidate();
        return {
          ok: false,
          log: logLines.join("\n"),
          rollbackAttempted: false,
          rollbackSucceeded: false,
          productionTouched: false,
          error: new DeployFailure(
            `Candidato de produção reprovado antes de alterar o tráfego: ${message}. ` +
              "A versão atual continua atendendo normalmente.",
            false,
          ),
        };
      }

      // Tráfego já está no candidato novo e é atendido por ele enquanto o
      // container/imagem anterior é restaurado. Rollback = voltar o nginx para
      // a versão anterior e remover o candidato.
      let rollbackSucceeded = false;
      try {
        if (!oldRemoved) {
          // Container anterior ainda existe (rodando ou parado); garante que
          // ele esteja de pé em hostPort antes de devolver o tráfego.
          if (oldStopped) {
            await startContainer(oldContainer);
            oldStopped = false;
          }
          const oldHealthy = await this.healthChecker.waitUntilHealthy(
            deployConfig.hostPort,
            this.productionHealthTimeoutMs(deployConfig),
            this.healthCheckOptions(deployConfig),
          );
          if (!oldHealthy) {
            throw new Error("container anterior não respondeu ao healthcheck após restauração");
          }
        } else {
          // O container anterior já foi removido: remove eventual container
          // canônico novo parcial e restaura a imagem anterior pelo snapshot
          // de compose validado.
          await removeContainer(oldContainer).catch((removeError) => {
            logWarn("não foi possível remover container novo parcial no rollback", {
              error: removeError instanceof Error ? removeError.message : String(removeError),
            });
          });
          if (!previousImage) {
            throw new Error("sem imagem anterior registrada para rollback");
          }
          const rollbackOutput = await this.orchestrator.rollback(rollbackConfig, previousImage, {
            deployJobId: job.id,
            projectId: project.id,
            containerName: rollbackConfig.containerName,
            kind: "rollback",
            previousImage,
          });
          if (rollbackOutput) logLines.push(rollbackOutput);
          const oldHealthy = await this.healthChecker.waitUntilHealthy(
            rollbackConfig.hostPort,
            this.productionHealthTimeoutMs(rollbackConfig),
            this.healthCheckOptions(rollbackConfig),
          );
          if (!oldHealthy) {
            throw new Error("imagem anterior restaurada, mas não respondeu ao healthcheck");
          }
        }
        await switchPort(domains, candidate.hostPort, deployConfig.hostPort);
        trafficToCandidate = false;
        await cleanupCandidate();
        rollbackSucceeded = true;
        log("rollback blue-green concluído: tráfego de volta na versão anterior", {
          activePort: deployConfig.hostPort,
        });
      } catch (rollbackError) {
        logWarn("falha no rollback blue-green", {
          error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
        });
      }

      if (rollbackSucceeded) {
        return {
          ok: false,
          log: logLines.join("\n"),
          rollbackAttempted: true,
          rollbackSucceeded: true,
          productionTouched: true,
          error: new DeployFailure(
            `Promoção blue-green falhou depois da troca de tráfego (${message}). ` +
              "Rollback de tráfego executado: a versão anterior está atendendo novamente.",
            false,
          ),
        };
      }
      return {
        ok: false,
        log: logLines.join("\n"),
        rollbackAttempted: true,
        rollbackSucceeded: false,
        productionTouched: true,
        error: new DeployFailure(
          `Promoção blue-green falhou (${message}) e o rollback de tráfego NÃO foi confirmado. ` +
            "ESTADO INDETERMINADO: valide o serviço antes de novo deploy.",
          true,
          true,
        ),
      };
    }
  }

  private async rollbackIfPossible(
    config: DeployConfig,
    previousImage: string | null,
    context: { deployJobId: string; projectId: string; commitSha: string | null },
  ): Promise<RollbackOutcome> {
    if (!previousImage) {
      this.deployLogger.warn(
        "rollback",
        context,
        "sem imagem anterior registrada - rollback não é possível (deploy de primeira versão)",
      );
      return { attempted: false, restored: false, healthy: false };
    }

    try {
      const log = await this.orchestrator.rollback(config, previousImage, {
        deployJobId: context.deployJobId,
        projectId: context.projectId,
        containerName: config.containerName,
        kind: "rollback",
        previousImage,
      });
      // O compose executou: a imagem anterior FOI restaurada. A saúde é uma
      // validação SEPARADA e pode falhar por timeout sem desfazer a restauração.
      this.deployLogger.log("rollback", context, "imagem anterior restaurada", { previousImage });
      if (log) {
        this.logger.debug(log);
      }
      const healthy = await this.healthChecker.waitUntilHealthy(
        config.hostPort,
        config.healthTimeoutMs ?? HEALTH_CHECK_TIMEOUT_MS,
        this.healthCheckOptions(config),
      );
      if (!healthy) {
        this.deployLogger.error(
          "rollback",
          context,
          `imagem anterior restaurada, mas a saúde${this.healthContractLabel(config)} não foi confirmada em ${this.rollbackTimeoutSeconds(config)}s`,
        );
      }
      return { attempted: true, restored: true, healthy };
    } catch (error) {
      this.deployLogger.error("rollback", context, `falha no rollback: ${(error as Error).message}`);
      return { attempted: true, restored: false, healthy: false };
    }
  }

  /**
   * Escreve os arquivos de ambiente do projeto FORA do diretório do projeto,
   * para que nunca entrem no contexto de build (e nem numa camada de imagem).
   *
   * DOIS arquivos, com papéis diferentes:
   *
   * - `.env.korrelo`          -> produção E staging (env comum);
   * - `.env.korrelo.staging`  -> SÓ o serviço `app_staging` (segundo env_file).
   *
   * As variáveis `KORRELO_STAGING_*` são retiradas do arquivo comum (a
   * produção nunca as vê) e escritas no arquivo de staging com o prefixo
   * removido (`KORRELO_STAGING_FOO=1` chega ao teste como `FOO=1`).
   *
   * `KORRELO_DEPLOY_ENV` é RESERVADA: se o projeto tentar defini-la, o
   * deploy é recusado em vez de sobrescrever o valor em silêncio.
   */
  private async writeEnvFile(
    project: Project,
  ): Promise<{ envFilePath: string; stagingEnvFilePath: string | null; fingerprint: string }> {
    const secretsDir = getProjectSecretsDir(project.id);
    const secretsPath = getProjectSecretsPath(project.id);
    const stagingSecretsPath = getProjectStagingSecretsPath(project.id);
    await fs.mkdir(secretsDir, { recursive: true });

    const envVars = await this.envVarRepository.findByProjectId(project.id);

    if (
      envVars.some(
        (v) =>
          v.key === STAGING_DEPLOY_ENV_VAR ||
          v.key === `${STAGING_ENV_PREFIX}${STAGING_DEPLOY_ENV_VAR}`,
      )
    ) {
      throw new DeployFailure(
        `A variável ${STAGING_DEPLOY_ENV_VAR} é reservada pelo Korrelo e não pode ser ` +
          "definida nas variáveis de ambiente do projeto (nem direto, nem via prefixo " +
          `${STAGING_ENV_PREFIX}). Ela identifica o container de teste e nunca existe em ` +
          "produção. Remova/renomeie essa variável para o deploy continuar.",
        false,
      );
    }

    const stagingVars = envVars
      .filter((v) => v.key.startsWith(STAGING_ENV_PREFIX))
      .map((v) => ({ key: v.key.slice(STAGING_ENV_PREFIX.length), value: v.value }))
      .filter((v) => v.key.length > 0);
    const productionVars = envVars.filter((v) => !v.key.startsWith(STAGING_ENV_PREFIX));

    const envFileContent = productionVars.map((v) => `${v.key}=${v.value}`).join("\n") + "\n";
    await fs.writeFile(secretsPath, envFileContent, "utf-8");

    let stagingEnvFilePath: string | null = null;
    if (stagingVars.length > 0) {
      const stagingContent = stagingVars.map((v) => `${v.key}=${v.value}`).join("\n") + "\n";
      await fs.writeFile(stagingSecretsPath, stagingContent, "utf-8");
      stagingEnvFilePath = stagingSecretsPath;
    } else {
      // Sem variáveis de staging: remove um arquivo antigo para não vazar
      // valor de um deploy anterior.
      await fs.rm(stagingSecretsPath, { force: true });
    }

    // Só o dono do Core lê os segredos do projeto.
    for (const filePath of [secretsPath, stagingEnvFilePath].filter(Boolean) as string[]) {
      try {
        await fs.chmod(filePath, 0o600);
      } catch {
        // best effort
      }
    }

    // Remove a cópia antiga (dentro do workspace) se existir: ela ficaria
    // no contexto de build.
    const legacyPath = path.join(getProjectWorkspacePath(project.id), ".env.korrelo");
    try {
      await fs.rm(legacyPath, { force: true });
    } catch {
      // best effort
    }

    return { envFilePath: secretsPath, stagingEnvFilePath, fingerprint: computeEnvFingerprint(productionVars) };
  }

  /**
   * Estimativa de memória do deploy, SEM efeito colateral.
   *
   * Usada pelo worker ANTES do preflight: é o que permite dizer "esse deploy
   * precisa de X MB de container de teste" e bloquear o build quando a VPS
   * não tem folga - sem reduzir, parar ou reiniciar a produção.
   */
  async estimateMemoryReservation(projectId: string): Promise<{
    productionLimitMb: number;
    stagingLimitMb: number;
    databaseBudgetTotalMb: number;
  }> {
    const project = await this.repository.findById(projectId);
    if (!project) {
      return { productionLimitMb: 0, stagingLimitMb: 0, databaseBudgetTotalMb: 0 };
    }
    const plan = await this.computeMemoryPlan(project);
    return {
      productionLimitMb: plan.productionLimitMb,
      stagingLimitMb: plan.stagingLimitMb,
      databaseBudgetTotalMb: plan.databaseBudgetTotalMb,
    };
  }

  /**
   * Orçamento de memória do projeto: app + banco + staging dividem a MESMA
   * fatia da memória disponível (nada mais recebe "a RAM inteira" por fora
   * do orçamento) E o limite de produção de um projeto que já roda é
   * preservado (grandfathering).
   */
  private async computeMemoryPlan(project: Project): Promise<DeploymentMemoryPlan> {
    const totalMemMb = Math.round(os.totalmem() / 1024 / 1024);
    const all = await this.repository.findAll();
    const activeIds = new Set(
      all.filter((p) => p.status === "running" || p.id === project.id).map((p) => p.id),
    );
    const databases = await this.managedDatabaseRepository.findAllByProjectId(project.id);

    return computeDeploymentMemoryPlan({
      totalMemMb,
      activeProjects: activeIds.size,
      // O limite OBSERVADO no Docker é a fonte da verdade do runtime atual.
      observedProductionLimitMb: project.productionMemoryLimitMb,
      adminLimitMb: project.memoryLimitMb,
      isRunning: project.status === "running",
      isGrandfathered: project.grandfathered,
      adminReductionApproved: project.memoryLimitReductionApproved,
      databases: databases
        .filter((db) => db.type !== "custom")
        .map((db) => ({
          type: db.type as "postgres" | "redis" | "mongodb",
          observedLimitMb: db.memoryLimitMb,
        })),
      // Configuração de staging DESTE projeto (null = automático). Só o
      // container de TESTE usa isso - produção e banco não são tocados.
      stagingOverrideLimitMb: project.stagingMemoryLimitMb,
    });
  }

  private parseHealthcheckConfig(project: Project): HealthcheckConfig | null {
    if (!project.healthcheckConfig) return null;
    try {
      const parsed = JSON.parse(project.healthcheckConfig) as Partial<HealthcheckConfig>;
      return {
        enabled: parsed.enabled === true,
        path: parsed.path ?? "/",
        intervalSeconds: clampInt(parsed.intervalSeconds, 30, 5, 300),
        timeoutSeconds: clampInt(parsed.timeoutSeconds, 5, 1, 60),
        retries: clampInt(parsed.retries, 3, 1, 10),
        // start_period generoso: app que demora pra subir não entra em
        // loop de restart por healthcheck.
        startPeriodSeconds: clampInt(parsed.startPeriodSeconds, 120, 0, 600),
      };
    } catch {
      return null;
    }
  }

  /**
   * Teto de swap do container. NADA é aplicado por padrão (mantém o
   * comportamento atual do Docker). Pra proibir swap no container, defina
   * KORRELO_MEMSWAP_LIMIT_MB (igual ao mem_limit do container).
   */
  private parseMemswapLimitMb(): number | null {
    const raw = process.env.KORRELO_MEMSWAP_LIMIT_MB;
    if (!raw) return null;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  private async setStage(
    job: DeployJob,
    stage: DeployJobStage,
    context: { deployJobId: string; projectId: string; commitSha: string | null },
  ): Promise<void> {
    await this.deployJobRepository.save(job.withStage(stage));
    this.deployLogger.log(stage, context, "etapa iniciada");
  }

  /**
   * Captura estado + últimos logs do container de TESTE antes do cleanup.
   *
   * SOMENTE OBSERVABILIDADE. Nunca toca na produção (recebe apenas
   * `config.staging.containerName`), nunca lança e nunca substitui o erro
   * original do deploy: qualquer falha vira uma linha sanitizada no log.
   */
  private async captureStagingDiagnostics(
    config: DeployConfig,
    context: { deployJobId: string; projectId: string; commitSha: string | null },
  ): Promise<string | null> {
    const containerName = config.staging?.containerName;
    if (!containerName) return null;

    try {
      const collector = this.stagingDiagnostics ?? new StagingDiagnosticsCollector();
      const capture = await collector.collect(containerName);
      this.deployLogger.warn("staging-health", context, "diagnóstico do staging capturado antes do cleanup", {
        status: capture.state?.status ?? null,
        exitCode: capture.state?.exitCode ?? null,
        oomKilled: capture.state?.oomKilled ?? null,
        restartCount: capture.state?.restartCount ?? null,
        logsCaptured: capture.logs !== null,
      });
      return formatStagingDiagnostics(capture);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Diagnóstico do staging indisponível: ${sanitizeDiagnosticText(detail)}`);
      return null;
    }
  }

  private async removeStagingIgnoringErrors(
    config: DeployConfig,
    context: { deployJobId: string; projectId: string; commitSha: string | null },
  ): Promise<void> {
    try {
      await this.removeStaging(config, context);
    } catch (error) {
      // A limpeza do staging também roda no startup (recuperação de
      // órfãos), então uma falha aqui não é fatal.
      this.deployLogger.warn("cleanup", context, `falha ao remover o container de teste: ${(error as Error).message}`);
    }
  }

  /** Remove o container de teste (erro é logado, não propagado). */
  private async removeStaging(
    config: DeployConfig,
    context: { deployJobId: string; projectId: string; commitSha: string | null },
  ): Promise<void> {
    await this.orchestrator.removeStaging(config);
    this.deployLogger.log("cleanup", context, "container de teste removido");
  }

  /**
   * Config usada no ROLLBACK: compose ESTÁVEL (configuração conhecida como
   * boa) + tag anterior explícita. Staging/promoção usam o compose do job.
   * Se o estável não existir (projeto nunca promovido por este fluxo), cai
   * para o compose do job - a imagem anterior continua explícita.
   */
  private async rollbackDeployConfig(
    config: DeployConfig,
    context: { deployJobId: string; projectId: string; commitSha: string | null },
  ): Promise<DeployConfig> {
    // 1) snapshot da configuração VIVA no início do deploy (nunca a candidata)
    if (await fileExists(path.join(config.projectPath, COMPOSE_ROLLBACK_FILENAME))) {
      return { ...config, composeFilePath: COMPOSE_ROLLBACK_FILENAME, composeEnvFilePath: undefined };
    }
    // 2) compose estável (última promoção validada)
    if (await fileExists(path.join(config.projectPath, COMPOSE_FILENAME))) {
      return { ...config, composeFilePath: COMPOSE_FILENAME, composeEnvFilePath: undefined };
    }
    // 3) fallback: compose do próprio job (configuração atual, não comprovada)
    this.deployLogger.warn(
      "rollback",
      context,
      "sem snapshot/estável; rollback usará o compose do job (configuração atual)",
    );
    return config;
  }

  /**
   * Reconcilia a referência de imagem do Core com a imagem que o container de
   * produção REALMENTE executa.
   *
   * Só age em projeto com pipeline sequencial, com container comprovadamente
   * em execução (`inspectProductionContainer` já valida referência ↔ image ID).
   * Evidências exigidas:
   *  - referência pertence ao repositório do projeto e é tag `commit-*`;
   *  - prefixo do commit bate com o último deploy de código bem-sucedido;
   *  - se a imagem tiver labels, elas não podem conflitar com projeto/commit/
   *    fingerprint;
   *  - se `imageMetadata` existir, o ID da tag tem que ser o ID em execução.
   *
   * A gravação é ADOÇÃO OBSERVADA (o que o Docker provou), nunca invenção.
   */
  private async reconcileSequentialProductionImage(
    project: Project,
    context: { deployJobId: string; projectId: string; commitSha: string | null },
  ): Promise<Project> {
    if (!project.currentImage || !project.containerName) return project;
    if (!isSequentialBuildEnabledForProject(project.id)) return project;

    const state = await this.orchestrator.inspectProductionContainer(project.containerName);
    if (state.kind !== "known" || !state.running) return project;

    const actualReference = state.imageReference;
    if (actualReference === project.currentImage) return project;

    const expectedName = sanitizeContainerName(project.id, project.name);
    const parsed = parseImageReference(actualReference);
    if (!parsed || parsed.name !== expectedName) {
      throw new DeployFailure(
        `A imagem em produção ("${actualReference}") não pertence ao repositório deste projeto ` +
          `("${expectedName}"). A referência no Core NÃO será corrigida por cópia de tag. ` +
          "A produção não foi tocada.",
        false,
      );
    }
    const tagMatch = /^commit-([a-f0-9]{12})(?:-([a-f0-9]{12}))?$/i.exec(parsed.tag);
    if (!tagMatch) {
      throw new DeployFailure(
        `A imagem em produção ("${actualReference}") não tem tag versionada commit-<sha>[-<fingerprint>]. ` +
          "Identidade não comprovada; a produção não foi tocada.",
        false,
      );
    }

    const successfulCommit = await this.deployJobRepository.findLatestSuccessfulCommit(project.id);
    const commitCandidates = [successfulCommit, context.commitSha].filter(
      (value): value is string => Boolean(value),
    );
    if (
      commitCandidates.length === 0 ||
      !commitCandidates.some(
        (value) => value.slice(0, 12).toLowerCase() === tagMatch[1].toLowerCase(),
      )
    ) {
      throw new DeployFailure(
        `A imagem em produção ("${actualReference}") não corresponde a um commit implantado com sucesso ` +
          `(${successfulCommit ? successfulCommit.slice(0, 12) : "nenhum histórico"}; job ${String(
            context.commitSha,
          ).slice(0, 12)}). A referência do Core NÃO foi alterada; a produção não foi tocada.`,
        false,
      );
    }

    if (this.orchestrator.imageMetadata) {
      const metadata = await this.orchestrator.imageMetadata(actualReference).catch(() => null);
      if (metadata) {
        if (normalizeImageId(metadata.imageId) !== normalizeImageId(state.imageId)) {
          throw new DeployFailure(
            `A tag em produção ("${actualReference}") resolve para uma imagem diferente da que o ` +
              "container executa. Identidade não comprovada; a produção não foi tocada.",
            false,
          );
        }
        const labels = metadata.labels ?? {};
        const labeledProject = labels["korrelo.projectId"];
        const labeledCommit = labels["korrelo.commitSha"];
        const labeledFingerprint = labels["korrelo.buildFingerprint"];
        if (labeledProject && labeledProject !== project.id) {
          throw new DeployFailure(
            `A imagem em produção está rotulada para outro projeto (${labeledProject}). ` +
              "A referência do Core NÃO foi alterada; a produção não foi tocada.",
            false,
          );
        }
        if (
          labeledCommit &&
          labeledCommit.slice(0, 12).toLowerCase() !== tagMatch[1].toLowerCase()
        ) {
          throw new DeployFailure(
            "A label de commit da imagem em produção diverge da tag. Identidade não comprovada; " +
              "a produção não foi tocada.",
            false,
          );
        }
        if (
          tagMatch[2] &&
          labeledFingerprint &&
          labeledFingerprint.slice(0, 12).toLowerCase() !== tagMatch[2].toLowerCase()
        ) {
          throw new DeployFailure(
            "A label de fingerprint da imagem em produção diverge da tag. Identidade não comprovada; " +
              "a produção não foi tocada.",
            false,
          );
        }
      }
    }

    const reconciled = project.withImages(actualReference, project.previousImage);
    const saved = await this.repository.save(reconciled);
    this.deployLogger.log(
      "fetching",
      context,
      "referência de imagem em produção reconciliada com o container real",
      {
        previousCoreImage: project.currentImage,
        adoptedImage: actualReference,
        containerId: state.containerId,
        imageId: state.imageId,
      },
    );
    return saved;
  }

  /**
   * Alvo de rollback CONFIÁVEL antes de tocar na produção (P1-3).
   *
   * 1. `currentImage` registrado: exige que a imagem exista no servidor.
   * 2. `currentImage` nulo + container de produção: ADOTA a imagem que o
   *    container realmente executa, mas só se a identidade for comprovável
   *    (referência `repo:tag` do próprio projeto, tag != latest, ID da
   *    referência == ID da imagem do container). A adoção grava apenas o que
   *    foi observado; `previousImage` não é inventado.
   * 3. Sem container (primeiro deploy): não há o que recuperar.
   *
   * Qualquer dúvida BLOQUEIA a promoção com procedimento explícito. Nada aqui
   * roda no boot: só dentro de um job de deploy.
   */
  private async resolvePromotionRecoveryTarget(
    project: Project,
    config: DeployConfig,
    context: { deployJobId: string; projectId: string; commitSha: string | null },
  ): Promise<string | null> {
    if (project.currentImage) {
      const available = await this.orchestrator.imageReferenceExists(project.currentImage);
      if (!available) {
        throw new DeployFailure(
          `A imagem atualmente em produção (${project.currentImage}) não está mais no servidor. ` +
            "Promoção bloqueada: sem ela não existe rollback confiável. A produção NÃO foi tocada.",
          false,
        );
      }
      if (!(await fileExists(path.join(config.projectPath, COMPOSE_FILENAME)))) {
        this.deployLogger.warn(
          "promote",
          context,
          "compose estável ausente; o rollback (se necessário) usará a configuração atual",
        );
      }
      return project.currentImage;
    }

    if (!project.containerName) return null;

    const state = await this.orchestrator.inspectProductionContainer(project.containerName);
    if (state.kind === "absent") {
      this.deployLogger.warn(
        "promote",
        context,
        `container de produção "${project.containerName}" não existe; tratando como primeiro deploy`,
      );
      return null;
    }
    if (state.kind === "unverified") {
      throw new DeployFailure(
        `Não foi possível COMPROVAR qual imagem o container de produção ("${project.containerName}") executa: ${state.reason}. ` +
          "Promoção bloqueada para não perder a única referência de rollback. " +
          `Recuperação: rode "docker inspect --format '{{.Config.Image}}' ${project.containerName}" e ` +
          `"docker image inspect <referência>", confirme que a tag pertence ao projeto e registre-a antes de promover.`,
        false,
      );
    }

    const parsed = parseImageReference(state.imageReference);
    if (!parsed || !config.imageName || parsed.name !== config.imageName || parsed.tag === "latest") {
      throw new DeployFailure(
        `Adoção recusada: a imagem em execução ("${state.imageReference}") não é uma tag versionada do projeto ` +
          `("${config.imageName ?? "desconhecido"}"). Promoção bloqueada. ` +
          `Recuperação: publique uma versão com tag \`commit-<sha>\` (deploy completo) ou ajuste o nome do projeto/imagem ` +
          "manualmente, com intervenção autorizada.",
        false,
      );
    }

    const adopted = project.withImages(state.imageReference, project.previousImage);
    await this.repository.save(adopted);
    this.deployLogger.log("promote", context, "imagem de produção adotada a partir do container real", {
      image: state.imageReference,
      containerId: state.containerId,
      imageId: state.imageId,
    });
    return state.imageReference;
  }

  /**
   * Diz se a produção MUDOU entre duas observações.
   *
   * `null` = indeterminado (não foi possível comparar). Conservadoramente,
   * indeterminado é tratado como "pode ter mudado".
   */
  private productionChanged(
    before: ProductionContainerState,
    after: ProductionContainerState,
  ): boolean | null {
    if (before.kind === "absent" && after.kind === "absent") return false;
    if (after.kind === "absent") return true;
    if (before.kind === "unverified" || after.kind === "unverified") return null;
    if (before.kind === "absent") return true;
    return (
      before.containerId !== after.containerId ||
      normalizeImageId(before.imageId) !== normalizeImageId(after.imageId)
    );
  }

  /**
   * Classifica uma falha do `promote()` (P1-1).
   *
   * O Docker pode recriar o container e ainda assim o comando falhar. Regras:
   *  - produção comprovadamente inalterada -> NÃO faz rollback;
   *  - produção alterada ou indeterminada -> tenta rollback com compose +
   *    imagem anteriores;
   *  - sem alvo de rollback ou rollback falhando -> ESTADO INDETERMINADO.
   */
  private async classifyPromotionFailure(
    error: unknown,
    before: ProductionContainerState,
    config: DeployConfig,
    previousImage: string | null,
    job: DeployJob,
    context: { deployJobId: string; projectId: string; commitSha: string | null },
  ): Promise<{ failure: DeployFailure; rollbackSucceeded: boolean; rollbackAttempted: boolean }> {
    const message = error instanceof Error ? error.message : String(error);
    const after = await this.orchestrator.inspectProductionContainer(config.containerName);
    const changed = this.productionChanged(before, after);

    if (changed === false) {
      this.deployLogger.warn(
        "promote",
        context,
        `promoção falhou ANTES de alterar a produção: ${message}`,
      );
      return {
        failure: new DeployFailure(
          `A promoção falhou antes de alterar a produção: ${message}. A versão em produção NÃO foi tocada.`,
          false,
        ),
        rollbackSucceeded: false,
        rollbackAttempted: false,
      };
    }

    const ambiguous = changed === null;
    this.deployLogger.error(
      "promote",
      context,
      ambiguous
        ? `promoção falhou em estado AMBÍGUO (produção pode ter sido alterada): ${message}`
        : `promoção falhou DEPOIS de alterar a produção: ${message}`,
    );

    if (!previousImage) {
      await this.deployJobRepository.save(job.withRollback(false, false));
      return {
        failure: new DeployFailure(
          `A promoção falhou em estado ${ambiguous ? "AMBÍGUO" : "ALTERADO"} e NÃO há imagem anterior registrada para rollback. ` +
            `ESTADO INDETERMINADO: verifique o container antes de qualquer nova operação. Detalhe: ${message}`,
          true,
        ),
        rollbackSucceeded: false,
        rollbackAttempted: false,
      };
    }

    await this.setStage(job, "rollback", context);
    const outcome = await this.rollbackIfPossible(
      await this.rollbackDeployConfig(config, context),
      previousImage,
      context,
    );
    const ok = outcome.restored && outcome.healthy;
    await this.deployJobRepository.save(job.withRollback(true, ok));

    if (ok) {
      this.deployLogger.log(
        "rollback",
        context,
        "rollback executado e validado após falha ambígua de promoção",
        { previousImage },
      );
    } else if (outcome.restored) {
      this.deployLogger.error(
        "rollback",
        context,
        "imagem anterior restaurada após falha ambígua, mas a saúde não foi confirmada",
        { previousImage },
      );
    } else {
      this.deployLogger.error(
        "rollback",
        context,
        "ROLLBACK FALHOU após falha ambígua de promoção",
        { previousImage },
      );
    }

    return {
      failure: new DeployFailure(
        ok
          ? `A promoção falhou depois de possivelmente alterar a produção. Rollback executado: a versão anterior está no ar. (${message})`
          : outcome.restored
            ? `A promoção falhou em estado ${ambiguous ? "AMBÍGUO" : "ALTERADO"} e a imagem anterior FOI RESTAURADA, ` +
              `mas a saúde dela não foi confirmada. ESTADO INDETERMINADO: não inicie outro deploy sem validar o serviço. (${message})`
            : `A promoção falhou em estado ${ambiguous ? "AMBÍGUO" : "ALTERADO"} e o ROLLBACK FALHOU. ` +
              `ESTADO INDETERMINADO: não inicie outro deploy sem intervenção manual. (${message})`,
        !ok,
      ),
      rollbackSucceeded: ok,
      rollbackAttempted: outcome.attempted,
    };
  }

  /**
   * Escreve o compose DO JOB (não o estável) e remove restos de tentativas
   * anteriores. Nada aqui toca em `COMPOSE_FILENAME`.
   */
  private async prepareJobComposeFile(
    projectPath: string,
    jobComposeFile: string,
    content: string,
  ): Promise<void> {
    // Resto de uma publicação interrompida no meio do rename atômico.
    for (const tempName of [
      `.${COMPOSE_FILENAME}.tmp`,
      `${COMPOSE_PREVIOUS_FILENAME}.tmp`,
    ]) {
      try {
        await fs.unlink(path.join(projectPath, tempName));
      } catch {
        // Não existia.
      }
    }
    try {
      const entries = await fs.readdir(projectPath);
      for (const entry of entries) {
        if (isJobComposeFilename(entry)) {
          try {
            await fs.unlink(path.join(projectPath, entry));
          } catch {
            // Resto ilegível não impede o deploy.
          }
        }
      }
    } catch {
      // Workspace sem diretório legível: a escrita abaixo falha com erro claro.
    }
    await fs.writeFile(path.join(projectPath, jobComposeFile), content, { encoding: "utf-8", mode: 0o600 });
    await applyPrivateMode(path.join(projectPath, jobComposeFile));
  }

  /**
   * Saneia o default legado do compose estável.
   *
   * Versões antigas gravavam `image: nome:${KORRELO_IMAGE_TAG:-commit-<sha>}`.
   * Se o deploy daquele commit falhou, o arquivo ficava apontando para uma
   * imagem nunca aprovada. Aqui o default é removido (vira variável
   * obrigatória), sem mudar nenhum outro campo e sem tocar em container.
   */
  private async sanitizeLegacyStableCompose(
    projectPath: string,
    context: { deployJobId: string; projectId: string; commitSha: string | null },
  ): Promise<void> {
    const stablePath = path.join(projectPath, COMPOSE_FILENAME);
    let content: string;
    try {
      content = await fs.readFile(stablePath, "utf-8");
    } catch {
      return; // ainda não existe compose estável (primeiro deploy)
    }
    const legacyDefault = /\$\{KORRELO_IMAGE_TAG:-[^}]+\}/g;
    if (!legacyDefault.test(content)) return;

    const sanitized = content.replace(
      legacyDefault,
      "${KORRELO_IMAGE_TAG:?KORRELO_IMAGE_TAG obrigatoria (definida pelo Korrelo)}",
    );
    const tempPath = path.join(projectPath, `.${COMPOSE_FILENAME}.tmp`);
    await fs.writeFile(tempPath, sanitized, { encoding: "utf-8", mode: 0o600 });
    await fs.rename(tempPath, stablePath);
    await applyPrivateMode(stablePath);
    this.deployLogger.log("fetching", context, "compose estável legado saneado (tag obrigatória)");
  }

  /**
   * Preserva a configuração de produção viva para o rollback DESTE deploy.
   *
   * É copiada antes do staging/promoção. Uma falha aqui não autoriza seguir
   * sem registro: o rollback ainda tem o estável como fallback, mas o log
   * deixa claro que o snapshot não foi criado.
   */
  private async snapshotStableCompose(
    projectPath: string,
    context: { deployJobId: string; projectId: string; commitSha: string | null },
  ): Promise<void> {
    const stablePath = path.join(projectPath, COMPOSE_FILENAME);
    if (!(await fileExists(stablePath))) {
      this.deployLogger.warn(
        "fetching",
        context,
        "compose estável ausente no início do deploy; rollback dependerá do compose do job",
      );
      return;
    }
    const snapshotPath = path.join(projectPath, COMPOSE_ROLLBACK_FILENAME);
    const tempPath = `${snapshotPath}.tmp`;
    try {
      await fs.copyFile(stablePath, tempPath);
      await applyPrivateMode(tempPath);
      await fs.rename(tempPath, snapshotPath);
      await applyPrivateMode(snapshotPath);
      this.deployLogger.log("fetching", context, "configuração de produção preservada para rollback", {
        file: COMPOSE_ROLLBACK_FILENAME,
      });
    } catch (error) {
      try {
        await fs.unlink(tempPath);
      } catch {
        // Nada a limpar.
      }
      this.deployLogger.warn(
        "fetching",
        context,
        `não foi possível preservar o snapshot de rollback: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Publica o compose do job como compose ESTÁVEL, de forma atômica.
   *
   * Chamado SOMENTE depois do health de produção. Antes disso o estável é a
   * configuração da versão que está no ar (é o que o rollback usa).
   */
  private async publishStableCompose(
    projectPath: string,
    jobComposeFile: string,
    _context: { deployJobId: string; projectId: string; commitSha: string | null },
  ): Promise<void> {
    const stablePath = path.join(projectPath, COMPOSE_FILENAME);
    const previousPath = path.join(projectPath, COMPOSE_PREVIOUS_FILENAME);
    const tempPath = path.join(projectPath, `.${COMPOSE_FILENAME}.tmp`);
    const previousTempPath = `${previousPath}.tmp`;

    if (await fileExists(stablePath)) {
      // O compose anterior é a ÚNICA configuração de recuperação além do
      // arquivo estável. Se o backup falhar, NÃO sobrescrevemos o estável:
      // aborta a publicação e mantém a versão antiga recuperável.
      try {
        await fs.copyFile(stablePath, previousTempPath);
        await applyPrivateMode(previousTempPath);
        await fs.rename(previousTempPath, previousPath);
        await applyPrivateMode(previousPath);
      } catch (error) {
        try {
          await fs.unlink(previousTempPath);
        } catch {
          // Nada a limpar.
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `não foi possível preservar o compose anterior (${message}); publicação do compose estável abortada`,
        );
      }
    }

    await fs.copyFile(path.join(projectPath, jobComposeFile), tempPath);
    await fs.rename(tempPath, stablePath);
    await applyPrivateMode(stablePath);
  }

  /** Apaga o compose/env do job; estável e `.previous` são preservados. */
  private async cleanupJobComposeArtifacts(
    config: DeployConfig,
    context: { deployJobId: string; projectId: string; commitSha: string | null },
    preserve = false,
  ): Promise<void> {
    if (preserve) {
      this.deployLogger.warn(
        "cleanup",
        context,
        `estado indeterminado: compose do job preservado (${config.composeFilePath ?? COMPOSE_FILENAME})`,
      );
      return;
    }
    const composeFile = config.composeFilePath;
    if (composeFile && isJobComposeFilename(path.basename(composeFile))) {
      try {
        await fs.unlink(path.resolve(config.projectPath, composeFile));
      } catch {
        this.deployLogger.warn("cleanup", context, "compose do job já não existia");
      }
    }
    if (config.composeEnvFilePath) {
      try {
        await fs.unlink(config.composeEnvFilePath);
      } catch {
        // Arquivo já removido: nada a fazer.
      }
    }
  }

  private async resolveGithubAccessToken(): Promise<string | undefined> {
    const installation = await this.githubInstallationRepository.findLatest();
    if (!installation) return undefined;

    const { token } = await this.githubAppClient.createInstallationToken(installation.installationId);
    return token;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Aplica 0600 (só o dono lê/escreve) sem falhar o deploy por FS exótico. */
async function applyPrivateMode(filePath: string): Promise<void> {
  try {
    await fs.chmod(filePath, 0o600);
  } catch {
    // best effort: alguns filesystems (ex.: volumes) não suportam chmod
  }
}

/** "repo:tag" -> { name, tag }; null para IDs/digests/referências inválidas. */
function parseImageReference(reference: string): { name: string; tag: string } | null {
  const index = reference.lastIndexOf(":");
  if (index <= 0) return null;
  const name = reference.slice(0, index);
  const tag = reference.slice(index + 1);
  if (!name || !tag || tag.includes("/") || name.startsWith("sha256")) return null;
  return { name, tag };
}

/** Normaliza IDs de imagem (com/sem prefixo `sha256:`) para comparação. */
function normalizeImageId(id: string): string {
  return id.trim().replace(/^sha256:/i, "").toLowerCase();
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * Atualiza o limite de memória dentro do snapshot de runtime (o snapshot
 * descreve o container que acabou de ser recriado pelo deploy).
 */
function updateSnapshotMemoryLimit(snapshot: string | null, memoryLimitMb: number): string | null {
  if (!snapshot) return null;
  try {
    const parsed = JSON.parse(snapshot) as Record<string, unknown>;
    parsed.memoryLimitMb = memoryLimitMb;
    return JSON.stringify(parsed);
  } catch {
    return snapshot;
  }
}
