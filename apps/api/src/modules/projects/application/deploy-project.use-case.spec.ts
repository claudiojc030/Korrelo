import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Project } from "../domain/project.entity";
import type { DeployJob } from "../domain/deploy-job.entity";

/**
 * Testes do runner de deploy (Wave 2).
 *
 * Foco:
 * - o container de teste é SEMPRE removido (sucesso e falha);
 * - a versão anterior volta a ficar no ar quando a nova quebra na produção
 *   (rollback) - e o estado crítico fica registrado quando o rollback
 *   também falha;
 * - deploy falho NÃO derruba o estado de runtime da aplicação (cron, backup
 *   e terminal continuam funcionando);
 * - o commit implantado é exatamente o do job.
 */
class FakeProjectRepository {
  project: Project | null = null;
  saved: Project[] = [];
  /** Simula falha de persistência da troca de imagens (P1-2). */
  failNextImageSave = false;
  async findAll(): Promise<Project[]> {
    return this.project ? [this.project] : [];
  }
  async findById(): Promise<Project | null> {
    return this.project;
  }
  async findByCustomDomain(): Promise<Project | null> {
    return null;
  }
  async findByRepoUrl(): Promise<Project[]> {
    return this.project ? [this.project] : [];
  }
  async save(project: Project): Promise<Project> {
    if (
      this.failNextImageSave &&
      this.project &&
      project.currentImage !== this.project.currentImage
    ) {
      this.failNextImageSave = false;
      throw new Error("SQLITE_BUSY: banco indisponível (simulado)");
    }
    this.project = project;
    this.saved.push(project);
    return project;
  }
  async delete(): Promise<void> {
    this.project = null;
  }
}

import { SequentialDeployRunner } from "./sequential-deploy.runner";

const SEQUENTIAL_IMAGE_ID = `sha256:${"9".repeat(64)}`;

class FakeOrchestrator {
  stagingCalls = 0;
  promoteCalls = 0;
  buildCalls = 0;
  startStagingCalls = 0;
  ensureDatabaseCalls = 0;
  ensureDatabaseConfigs: any[] = [];
  failEnsureDatabases = false;
  failRemoveStaging = false;
  deleteJobComposeOnStaging = false;
  rollbackCalls: { previousImage: string; config?: any }[] = [];
  removeStagingCalls = 0;
  removeStagingConfigs: any[] = [];
  promoteConfigs: any[] = [];
  startCandidateCalls = 0;
  startCandidateConfigs: any[] = [];
  removeCandidateCalls = 0;
  stopContainerCalls: string[] = [];
  startContainerCalls: string[] = [];
  removeContainerCalls: string[] = [];
  renameCalls: { from: string; to: string }[] = [];
  failStartCandidate = false;
  failStopContainer = false;
  failRemoveContainer = false;
  pruneCalls: { protectedImages: string[] }[] = [];
  failStaging = false;
  failPromote = false;
  failRollback = false;
  /** Resultado de `docker image inspect` para o pré-requisito de promoção. */
  currentImageExists = true;
  /** Existência da imagem candidata (build direto / promote). */
  candidateImageExists = true;
  checkedImages: string[] = [];
  /** Estados de produção devolvidos em sequência (fila); default = ausente. */
  productionStates: any[] = [];
  defaultProductionState: any = { kind: "absent" };
  inspectCalls: string[] = [];
  /** Config recebida em deployStaging (para checar env do staging). */
  lastConfig: any = null;
  /** Conteúdo do env-file de tag lido durante o staging (se existir). */
  lastComposeEnvContent: string | null = null;
  /** Quantas vezes a limpeza de cache de build foi chamada. */
  buildPruneCalls = 0;
  failBuildPrune = false;
  buildPruneResult: any = {
    imagePrune: { ok: true, output: null, error: null },
    builderPrune: { ok: true, output: null, error: null },
    reservedSpace: "2GB",
  };

  async ensureDatabases(config?: any, action?: any): Promise<string> {
    this.ensureDatabaseCalls += 1;
    this.ensureDatabaseConfigs.push({ config, action });
    if (this.failEnsureDatabases) throw new Error("falha ao subir banco");
    return "db ok";
  }
  async deployStaging(config?: any): Promise<string> {
    this.lastConfig = config ?? null;
    this.lastComposeEnvContent = null;
    if (config?.composeEnvFilePath) {
      try {
        this.lastComposeEnvContent = fs.readFileSync(config.composeEnvFilePath, "utf-8");
      } catch {
        this.lastComposeEnvContent = null;
      }
    }
    this.stagingCalls += 1;
    if (this.deleteJobComposeOnStaging && config?.composeFilePath) {
      fs.rmSync(path.resolve(config.projectPath, config.composeFilePath), { force: true });
    }
    if (this.failStaging) throw new Error("falha no staging");
    return "staging ok";
  }
  async buildCandidate(): Promise<string> {
    this.buildCalls += 1;
    return "build ok";
  }
  async startStaging(): Promise<string> {
    this.startStagingCalls += 1;
    return "staging sem build";
  }
  async imageId(): Promise<string | null> {
    if (this.returnNullBeforeBuild && this.buildCalls === 0) return null;
    return SEQUENTIAL_IMAGE_ID;
  }
  /** Simula tag candidata ausente antes do build (Build Only). */
  returnNullBeforeBuild = false;
  imageMetadataResult: any = null;
  async imageMetadata(): Promise<any> {
    return this.imageMetadataResult;
  }
  stagingImageId: string | null = SEQUENTIAL_IMAGE_ID;
  productionImageId: string | null = SEQUENTIAL_IMAGE_ID;
  containerImageCalls = 0;
  async containerImageId(containerName: string): Promise<string | null> {
    this.containerImageCalls += 1;
    return containerName.includes("staging") ? this.stagingImageId : this.productionImageId;
  }
  async pruneUnusedBuildArtifacts(): Promise<any> {
    this.buildPruneCalls += 1;
    if (this.failBuildPrune) throw new Error("docker indisponível");
    return this.buildPruneResult;
  }
  async promote(config?: any): Promise<string> {
    this.promoteCalls += 1;
    this.promoteConfigs.push(config ?? null);
    if (this.failPromote) throw new Error("falha no promote");
    return "promote ok";
  }
  async startCandidate(config?: any, action?: any): Promise<string> {
    this.startCandidateCalls += 1;
    this.startCandidateConfigs.push({ config: config ?? null, action: action ?? null });
    if (this.failStartCandidate) throw new Error("falha ao subir candidato");
    return "candidate ok";
  }
  async removeCandidate(): Promise<void> {
    this.removeCandidateCalls += 1;
  }
  async stopContainer(name: string): Promise<void> {
    this.stopContainerCalls.push(name);
    if (this.failStopContainer) throw new Error("falha ao parar container");
  }
  async startContainer(name: string): Promise<void> {
    this.startContainerCalls.push(name);
  }
  async removeContainer(name: string): Promise<void> {
    this.removeContainerCalls.push(name);
    if (this.failRemoveContainer) throw new Error("falha ao remover container");
  }
  async renameContainer(from: string, to: string): Promise<void> {
    this.renameCalls.push({ from, to });
  }
  async rollback(config: unknown, previousImage: string): Promise<string> {
    this.rollbackCalls.push({ previousImage, config });
    if (this.failRollback) throw new Error("falha no rollback");
    return "rollback ok";
  }
  async removeStaging(config?: any): Promise<void> {
    this.removeStagingCalls += 1;
    this.removeStagingConfigs.push(config ?? null);
    if (this.failRemoveStaging) throw new Error("falha ao remover staging");
  }
  async imageReferenceExists(reference: string): Promise<boolean> {
    this.checkedImages.push(reference);
    if (reference.includes(":commit-aaaaaaabbbbb")) return this.candidateImageExists;
    return this.currentImageExists;
  }
  async inspectProductionContainer(containerName: string): Promise<any> {
    this.inspectCalls.push(containerName);
    return this.productionStates.length > 0
      ? this.productionStates.shift()
      : this.defaultProductionState;
  }
  async teardown(): Promise<void> {}
  async supportsBuildKit(): Promise<boolean> {
    return false;
  }
  async pruneProjectImages(config: { protectedImages: string[] }): Promise<string> {
    this.pruneCalls.push(config);
    this.order?.push("prune");
    return "";
  }
  order: string[] | null = null;
}

class FakeDomainProvisioner {
  calls: { domains: string[]; fromPort: number; toPort: number }[] = [];
  failAtCall: number | null = null;
  async switchPort(domains: string[], fromPort: number, toPort: number): Promise<void> {
    this.calls.push({ domains: domains.slice(), fromPort, toPort });
    if (this.failAtCall === this.calls.length) throw new Error("falha ao recarregar nginx");
  }
}

class FakeHealthChecker {
  results: boolean[] = [];
  /** Timeout (ms) de cada chamada, na ordem em que foram feitas. */
  timeouts: number[] = [];
  /** Porta de cada chamada, na ordem em que foram feitas. */
  ports: number[] = [];
  /** Opções (path/require2xx) de cada chamada. */
  options: any[] = [];
  async waitUntilHealthy(port?: number, timeoutMs?: number, options?: any): Promise<boolean> {
    this.ports.push(port as number);
    this.timeouts.push(timeoutMs as number);
    this.options.push(options ?? null);
    return this.results.length > 0 ? (this.results.shift() as boolean) : true;
  }
}

/** Coletor de diagnóstico do staging (não chama Docker nos testes). */
class FakeImageGcAudit {
  calls = 0;
  fail = false;
  hang = false;
  order: string[] | null = null;
  async audit(): Promise<any> {
    this.calls += 1;
    this.order?.push("audit");
    if (this.hang) return new Promise(() => {});
    if (this.fail) throw new Error("auditoria indisponível (simulado)");
    return { mode: "dry-run", decisions: [], summary: { keep: 0, candidate: 0, unknown: 0, skipped: false }, notes: [] };
  }
}

class FakeStagingDiagnostics {
  calls: string[] = [];
  fail = false;
  capture: any = {
    containerName: "staging",
    state: {
      containerName: "staging",
      status: "exited",
      exitCode: 137,
      oomKilled: true,
      restartCount: 0,
      startedAt: "2026-10-22T18:00:00Z",
      finishedAt: "2026-10-22T18:00:05Z",
      memoryLimitMb: 600,
    },
    logs: "FATAL ERROR: Reached heap limit",
    errors: [],
  };
  async collect(containerName: string): Promise<any> {
    this.calls.push(containerName);
    if (this.fail) throw new Error("diagnóstico indisponível");
    return this.capture;
  }
}

class FakeDeployRecordRepository {
  records: any[] = [];
  async findByProjectId(): Promise<any[]> {
    return [];
  }
  async save(record: any): Promise<any> {
    this.records.push(record);
    return record;
  }
  async failAllRunning(): Promise<number> {
    return 0;
  }
}

class FakeDeployJobRepository {
  jobs = new Map<string, DeployJob>();
  async create(job: DeployJob): Promise<DeployJob> {
    this.jobs.set(job.id, job);
    return job;
  }
  async save(job: DeployJob): Promise<DeployJob> {
    this.jobs.set(job.id, job);
    return job;
  }
  async findById(id: string): Promise<DeployJob | null> {
    return this.jobs.get(id) ?? null;
  }
  async findNextQueued(): Promise<DeployJob | null> {
    return null;
  }
  async findOpenByProject(): Promise<DeployJob | null> {
    return null;
  }
  async findByProjectAndCommit(): Promise<DeployJob | null> {
    return null;
  }
  async findAllByStatus(status?: string): Promise<DeployJob[]> {
    return [...this.jobs.values()].filter((job) => !status || job.status === status);
  }
  async findLatestByProject(): Promise<DeployJob | null> {
    return null;
  }
  async findLatestSuccessfulCommit(): Promise<string | null> {
    const candidates = [...this.jobs.values()]
      .filter(
        (job) =>
          job.status === "succeeded" &&
          job.commitSha &&
          job.trigger !== "staging" &&
          job.trigger !== "build",
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return candidates[0]?.commitSha ?? null;
  }
  async findRecent(): Promise<DeployJob[]> {
    return [];
  }
  async countByStatus(): Promise<number> {
    return 0;
  }
}

class FakeCloner {
  lastParams: { branch?: string | null; commitSha?: string | null } | null = null;
  async cloneOrUpdate(): Promise<void> {}
  async getCurrentBranch(): Promise<string | null> {
    return "main";
  }
  async getLastCommit(): Promise<{ hash: string; message: string } | null> {
    return { hash: "abc1234", message: "msg" };
  }
  async prepareCommit(
    _repoUrl: string,
    destPath: string,
    _token: string | undefined,
    params: { branch?: string | null; commitSha?: string | null },
  ): Promise<{ sha: string; message: string }> {
    fs.mkdirSync(destPath, { recursive: true });
    this.lastParams = params;
    return { sha: params.commitSha ?? "aaaaaaabbbbb", message: "msg" };
  }
}

class EmptyRepository {
  managedDatabases: any[] = [];
  async findAll(): Promise<any[]> {
    return [];
  }
  async findAllByProjectId(projectId?: string): Promise<any[]> {
    return this.managedDatabases.filter((db) => !projectId || db.projectId === projectId);
  }
  async findByProjectId(): Promise<any[]> {
    return [];
  }
  async findById(): Promise<any | null> {
    return null;
  }
  async findLatest(): Promise<any | null> {
    return null;
  }
  async save(entity: any): Promise<any> {
    return entity;
  }
  async replaceAll(): Promise<any[]> {
    return [];
  }
  async upsertOne(): Promise<void> {}
}

/** Repositório de env vars controlável por teste (default: vazio). */
class FakeEnvVarRepository {
  vars: { id: string; projectId: string; key: string; value: string; createdAt: Date }[] = [];
  async findByProjectId(projectId: string): Promise<any[]> {
    return this.vars.filter((v) => v.projectId === projectId);
  }
  async findAll(): Promise<any[]> {
    return this.vars;
  }
  async save(entity: any): Promise<any> {
    return entity;
  }
}

class FakeEnvApplyState {
  writes: any[] = [];
  async read(): Promise<any | null> {
    return null;
  }
  async write(projectId: string, marker: any): Promise<void> {
    this.writes.push({ projectId, ...marker });
  }
}

describe("DeployProjectUseCase (Wave 2)", () => {
  let tempWorkspaceDir: string;
  let useCase: any;
  let ProjectEntity: any;
  let DeployJobEntity: any;

  const projectRepository = new FakeProjectRepository();
  const orchestrator = new FakeOrchestrator();
  const healthChecker = new FakeHealthChecker();
  const deployRecordRepository = new FakeDeployRecordRepository();
  const deployJobRepository = new FakeDeployJobRepository();
  const cloner = new FakeCloner();
  const envVarRepository = new FakeEnvVarRepository();
  const managedDatabaseRepository = new EmptyRepository();
  const stagingDiagnostics = new FakeStagingDiagnostics();
  const imageGcAudit = new FakeImageGcAudit();
  const deployLock = { held: true, isHeldByMe(): boolean { return this.held; } };
  const selfUpdateState = { running: false, isRunning(): boolean { return this.running; } };
  const envApplyState = new FakeEnvApplyState();
  /** Porta alocada seguinte (a de produção vem antes da do staging). */
  let nextPort = 3200;

  beforeAll(() => {
    tempWorkspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-deploy-"));
    process.env.KORRELO_WORKSPACE_DIR = tempWorkspaceDir;
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    ProjectEntity = require("../domain/project.entity").Project;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    DeployJobEntity = require("../domain/deploy-job.entity").DeployJob;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DeployProjectUseCase } = require("../application/deploy-project.use-case");
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DockerComposeFileBuilder } = require("../infrastructure/docker-compose-file-builder");
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DeployLogger } = require("../infrastructure/deploy-logger");
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { ResourcePreflightService } = require("../infrastructure/resource-preflight.service");
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { safeHostResourceProvider } = require("../../../infrastructure/host-resources");

    const preflight = new ResourcePreflightService(safeHostResourceProvider());
    useCase = new DeployProjectUseCase(
      projectRepository,
      { supports: () => true, generate: () => ({ dockerfile: "FROM node:20-alpine\n", dockerignore: ".env.korrelo\n" }) },
      orchestrator,
      healthChecker,
      envVarRepository,
      managedDatabaseRepository,
      deployRecordRepository,
      cloner,
      { createInstallationToken: async () => ({ token: "t", expiresAt: new Date() }) },
      { findLatest: async () => null },
      // Portas sequenciais: a de produção e a do staging são DIFERENTES
      // (o staging é o container de teste) - é o que permite provar qual
      // espera de health é a do staging.
      { allocate: async () => nextPort++ },
      new DockerComposeFileBuilder(),
      deployJobRepository,
      new DeployLogger(),
      // Preflight com métricas de host FIXAS: o deploy de teste não pode
      // depender do load/RAM da máquina que roda o Jest.
      new ResourcePreflightService(safeHostResourceProvider()),
      // Diagnóstico do staging: fake (nada de Docker nos testes).
      stagingDiagnostics,
      // Lock do worker e estado do self-update (fakes mutáveis).
      deployLock as any,
      selfUpdateState,
      imageGcAudit as any,
      null,
      // Pipeline sequencial: mesmo preflight e fake orchestrator; a flag
      // controla se ele é usado em cada teste.
      new SequentialDeployRunner(orchestrator as any, preflight as any),
      envApplyState as any,
    );
  });

  afterAll(() => {
    fs.rmSync(tempWorkspaceDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    orchestrator.stagingCalls = 0;
    orchestrator.ensureDatabaseCalls = 0;
    orchestrator.ensureDatabaseConfigs = [];
    orchestrator.failEnsureDatabases = false;
    managedDatabaseRepository.managedDatabases = [];
    envApplyState.writes = [];
    orchestrator.imageMetadataResult = null;
    orchestrator.promoteCalls = 0;
    orchestrator.buildCalls = 0;
    orchestrator.startStagingCalls = 0;
    orchestrator.startCandidateCalls = 0;
    orchestrator.startCandidateConfigs = [];
    orchestrator.removeCandidateCalls = 0;
    orchestrator.stopContainerCalls = [];
    orchestrator.startContainerCalls = [];
    orchestrator.removeContainerCalls = [];
    orchestrator.renameCalls = [];
    orchestrator.failStartCandidate = false;
    orchestrator.failStopContainer = false;
    orchestrator.failRemoveContainer = false;
    orchestrator.failRemoveStaging = false;
    orchestrator.deleteJobComposeOnStaging = false;
    orchestrator.stagingImageId = SEQUENTIAL_IMAGE_ID;
    orchestrator.productionImageId = SEQUENTIAL_IMAGE_ID;
    orchestrator.containerImageCalls = 0;
    orchestrator.rollbackCalls = [];
    orchestrator.removeStagingCalls = 0;
    orchestrator.removeStagingConfigs = [];
    orchestrator.promoteConfigs = [];
    orchestrator.pruneCalls = [];
    orchestrator.failStaging = false;
    orchestrator.failPromote = false;
    orchestrator.failRollback = false;
    orchestrator.currentImageExists = true;
    orchestrator.returnNullBeforeBuild = false;
    orchestrator.candidateImageExists = true;
    orchestrator.checkedImages = [];
    orchestrator.productionStates = [];
    orchestrator.defaultProductionState = { kind: "absent" };
    orchestrator.inspectCalls = [];
    healthChecker.results = [];
    healthChecker.options = [];
    healthChecker.timeouts = [];
    healthChecker.ports = [];
    deployJobRepository.jobs.clear();
    deployRecordRepository.records = [];
    stagingDiagnostics.calls = [];
    stagingDiagnostics.fail = false;
    imageGcAudit.calls = 0;
    imageGcAudit.fail = false;
    imageGcAudit.hang = false;
    imageGcAudit.order = null;
    orchestrator.order = null;
    envVarRepository.vars = [];
    orchestrator.lastConfig = null;
    orchestrator.buildPruneCalls = 0;
    orchestrator.failBuildPrune = false;
    projectRepository.failNextImageSave = false;
    orchestrator.buildPruneResult = {
      imagePrune: { ok: true, output: null, error: null },
      builderPrune: { ok: true, output: null, error: null },
      reservedSpace: "2GB",
    };
    deployLock.held = true;
    selfUpdateState.running = false;

    // Isola os artefatos de compose entre testes: cada caso semeia o que precisa.
    const workspaceProjectDir = path.join(tempWorkspaceDir, "proj-1");
    fs.mkdirSync(workspaceProjectDir, { recursive: true });
    for (const name of [
      "docker-compose.korrelo.yml",
      "docker-compose.korrelo.previous.yml",
      "docker-compose.korrelo.rollback.yml",
    ]) {
      fs.rmSync(path.join(workspaceProjectDir, name), { force: true });
    }
    for (const name of fs.readdirSync(workspaceProjectDir)) {
      if (name.startsWith("docker-compose.korrelo.job-")) {
        fs.rmSync(path.join(workspaceProjectDir, name), { force: true });
      }
    }

    projectRepository.project = new ProjectEntity(
      "proj-1",
      "Meu Projeto",
      "https://github.com/exemplo/projeto.git",
      JSON.stringify({
        language: "Node.js",
        framework: "Express",
        packageManager: "npm",
        recommendedPort: 3000,
        startCommand: "npm run start",
        buildCommand: null,
        entryPoint: null,
      }),
      "configuring",
      null,
      null,
      true,
      true,
      null,
      "none",
      false,
      "main",
      null,
      false,
      null,
      null,
      "korrelo-x:commit-antiga",
      "korrelo-x:commit-anterior",
      null,
      null, // productionMemoryLimitMb
      null, // runtimeSnapshot
      false, // grandfathered
      null, // grandfatheredAt
      false, // runtimeDriftDetected
      null, // runtimeDriftDetails
      false, // memoryLimitReductionApproved
      null, // stagingMemoryLimitMb
      null, // stagingHealthTimeoutSeconds
      new Date(),
    );
  });

  function makeJob(commitSha: string | null = "aaaaaaabbbbb"): any {
    const job = DeployJobEntity.create({
      projectId: "proj-1",
      commitSha,
      branch: "develop",
      trigger: "webhook",
    });
    deployJobRepository.jobs.set(job.id, job);
    return job;
  }

  it("implanta o commit exato do job (nunca outro)", async () => {
    const job = makeJob("abcdef1234567890");
    await useCase.executeJob(job);

    expect(cloner.lastParams).toEqual({ branch: "develop", commitSha: "abcdef1234567890" });
  });

  it("sucesso: remove o container de teste e registra a imagem em produção", async () => {
    const job = makeJob();
    await useCase.executeJob(job);

    expect(orchestrator.stagingCalls).toBe(1);
    expect(orchestrator.promoteCalls).toBe(1);
    expect(orchestrator.removeStagingCalls).toBe(1);
    expect(projectRepository.project?.status).toBe("running");
    expect(projectRepository.project?.lastDeployStatus).toBe("succeeded");
    // A imagem que estava em produção vira a "anterior" (é o alvo do
    // rollback); a nova imagem é a atual.
    expect(projectRepository.project?.previousImage).toBe("korrelo-x:commit-antiga");
    expect(projectRepository.project?.currentImage).toContain("commit-aaaaaaabbbbb");
    // Marcador do ambiente só existe depois de promoção + health confirmados.
    expect(envApplyState.writes).toHaveLength(1);
    expect(envApplyState.writes[0].fingerprint).toMatch(/^[a-f0-9]{64}$/);
  });

  it("garante containers de banco gerenciado antes do staging/promocao", async () => {
    managedDatabaseRepository.managedDatabases = [
      {
        id: "db-1",
        projectId: "proj-1",
        type: "postgres",
        serviceName: "db",
        username: "korrelo",
        password: "segredo",
        databaseName: "korrelo",
        persistent: true,
        memoryLimitMb: 256,
        createdAt: new Date(),
      },
    ];
    const job = makeJob();
    await useCase.executeJob(job);

    expect(orchestrator.ensureDatabaseCalls).toBe(1);
    expect(orchestrator.ensureDatabaseConfigs[0].config.databases).toEqual(
      expect.arrayContaining([expect.objectContaining({ serviceName: "db", type: "postgres" })]),
    );
    expect(orchestrator.ensureDatabaseConfigs[0].action).toEqual(
      expect.objectContaining({
        deployJobId: job.id,
        projectId: "proj-1",
        kind: "promote",
      }),
    );
    expect(orchestrator.promoteCalls).toBe(1);
  });

  it("falha ao subir banco gerenciado bloqueia staging/promocao sem tocar producao", async () => {
    managedDatabaseRepository.managedDatabases = [
      {
        id: "db-1",
        projectId: "proj-1",
        type: "postgres",
        serviceName: "db",
        username: "korrelo",
        password: "segredo",
        databaseName: "korrelo",
        persistent: true,
        memoryLimitMb: 256,
        createdAt: new Date(),
      },
    ];
    orchestrator.failEnsureDatabases = true;
    const job = makeJob();

    await expect(useCase.executeJob(job)).rejects.toThrow(/banco gerenciado/);

    expect(orchestrator.ensureDatabaseCalls).toBe(1);
    expect(orchestrator.stagingCalls).toBe(0);
    expect(orchestrator.promoteCalls).toBe(0);
    expect(orchestrator.rollbackCalls).toHaveLength(0);
  });

  it("falha no staging: produção intacta, runtime NÃO vira 'failed' e staging é removido", async () => {
    orchestrator.failStaging = true;
    const job = makeJob();

    await expect(useCase.executeJob(job)).rejects.toThrow("falha no staging");

    expect(orchestrator.promoteCalls).toBe(0);
    expect(orchestrator.removeStagingCalls).toBe(1);
    expect(projectRepository.project?.status).not.toBe("failed");
    expect(projectRepository.project?.lastDeployStatus).toBe("failed");
    // Falha antes da promoção NUNCA marca o ambiente como aplicado.
    expect(envApplyState.writes).toEqual([]);
  });

  it("health do staging falha: captura estado/logs ANTES do cleanup (só do staging)", async () => {
    healthChecker.results = [false]; // staging não responde
    const job = makeJob();

    await expect(useCase.executeJob(job)).rejects.toThrow(/Container de teste subiu mas não respondeu/);

    // Capturou o diagnóstico do container de TESTE, nunca o de produção.
    expect(stagingDiagnostics.calls).toHaveLength(1);
    expect(stagingDiagnostics.calls[0]).toContain("-staging");
    expect(stagingDiagnostics.calls[0]).not.toBe("korrelo-x");

    const lastRecord = deployRecordRepository.records.at(-1);
    expect(lastRecord.log).toContain("diagnóstico do staging (antes do cleanup)");
    expect(lastRecord.log).toContain("oomKilled: true");
    expect(lastRecord.log).toContain("exitCode: 137");
    expect(lastRecord.log).toContain("FATAL ERROR: Reached heap limit");
    // O registro continua marcado como falha e o staging foi removido.
    expect(lastRecord.status).toBe("failed");
    expect(orchestrator.removeStagingCalls).toBe(1);
  });

  it("falha ao capturar diagnóstico NÃO substitui a causa original nem impede o cleanup", async () => {
    healthChecker.results = [false];
    stagingDiagnostics.fail = true;
    const job = makeJob();

    await expect(useCase.executeJob(job)).rejects.toThrow(/Container de teste subiu mas não respondeu/);
    expect(stagingDiagnostics.calls).toHaveLength(1);
    expect(orchestrator.removeStagingCalls).toBe(1);
    expect(projectRepository.project?.lastDeployStatus).toBe("failed");
  });

  it("deploy com sucesso não coleta diagnóstico (staging já foi removido antes)", async () => {
    healthChecker.results = [true, true];
    const job = makeJob();

    await useCase.executeJob(job);

    expect(stagingDiagnostics.calls).toEqual([]);
    expect(orchestrator.removeStagingCalls).toBe(1);
  });

  it("falha na promoção: faz ROLLBACK para a imagem anterior", async () => {
    healthChecker.results = [true, false]; // staging ok, produção não responde
    const job = makeJob();

    await expect(useCase.executeJob(job)).rejects.toThrow();

    expect(orchestrator.promoteCalls).toBe(1);
    expect(orchestrator.rollbackCalls).toHaveLength(1);
    expect(orchestrator.rollbackCalls[0].previousImage).toBe("korrelo-x:commit-antiga");
    // O rollback devolvendo o app no ar: o runtime continua "running".
    healthChecker.results = [true];
    expect(projectRepository.project?.status).not.toBe("failed");
  });

  it("rollback que também falha: estado crítico registrado e runtime marcado como quebrado", async () => {
    healthChecker.results = [true, false, false]; // staging ok, produção não, rollback também não
    orchestrator.failRollback = true;
    const job = makeJob();

    await expect(useCase.executeJob(job)).rejects.toThrow();

    const jobFinal = deployJobRepository.jobs.get(job.id);
    expect(jobFinal?.rollbackAttempted).toBe(true);
    expect(jobFinal?.rollbackSucceeded).toBe(false);
    // Aqui a produção ficou sem resposta e o rollback falhou: runtime falho +
    // marcador persistido que bloqueia novos deploys até reconciliação.
    expect(projectRepository.project?.status).toBe("failed");
    expect(projectRepository.project?.lastDeployStatus).toBe("indeterminate");
  });

  it("o arquivo de ambiente do projeto fica FORA do diretório do projeto", async () => {
    const job = makeJob();
    await useCase.executeJob(job);
    const projectDir = path.join(tempWorkspaceDir, "proj-1");
    expect(fs.existsSync(path.join(projectDir, ".env.korrelo"))).toBe(false);
    expect(fs.existsSync(path.join(tempWorkspaceDir, "proj-1-secrets", ".env.korrelo"))).toBe(true);
    // E o .dockerignore obrigatório existe (o segredo não entra no contexto).
    expect(fs.existsSync(path.join(projectDir, ".dockerignore"))).toBe(true);
  });

  it("projeto ADOTADO (grandfathered) mantém o limite de produção observado", async () => {
    // Mesatta-like: o container de produção tem 1757 MB; a fórmula nova daria
    // bem menos. O deploy NÃO pode reduzir.
    const current = projectRepository.project as any;
    projectRepository.project = current.withRuntimeObservation({
      productionMemoryLimitMb: 1757,
      runtimeSnapshot: null,
      grandfathered: true,
      grandfatheredAt: new Date(),
      runtimeDriftDetected: false,
      runtimeDriftDetails: null,
    });

    const job = makeJob();
    await useCase.executeJob(job);

    const compose = fs.readFileSync(
      path.join(tempWorkspaceDir, "proj-1", "docker-compose.korrelo.yml"),
      "utf-8",
    );
    // O limite de PRODUÇÃO é o observado (1757), não o calculado.
    expect(compose).toContain("mem_limit: 1757m");
    expect(compose).not.toContain("mem_limit: 486m");
  });

  it("staging por projeto: o limite configurado vale SÓ no container de TESTE", async () => {
    // Mesatta-like: produção observada em 1757 MB, staging pedido em 600 MB.
    const current = projectRepository.project as any;
    projectRepository.project = current
      .withRuntimeObservation({
        productionMemoryLimitMb: 1757,
        runtimeSnapshot: null,
        grandfathered: true,
        grandfatheredAt: new Date(),
        runtimeDriftDetected: false,
        runtimeDriftDetails: null,
      })
      .withStagingConfig({
        stagingMemoryLimitMb: 600,
        stagingHealthTimeoutSeconds: 120,
      });

    const job = makeJob();
    await useCase.executeJob(job);

    const compose = fs.readFileSync(
      path.join(tempWorkspaceDir, "proj-1", "docker-compose.korrelo.yml"),
      "utf-8",
    );
    // O container de TESTE recebeu os 600 MB pedidos.
    expect(compose).toContain("mem_limit: 600m");
    // A PRODUÇÃO continua em 1757 MB (não foi tocada).
    expect(compose).toContain("mem_limit: 1757m");
    // A produção do projeto segue com o limite observado.
    expect(projectRepository.project?.productionMemoryLimitMb).toBe(1757);
  });

  it("staging por projeto: o timeout customizado vale SÓ na espera do staging", async () => {
    const current = projectRepository.project as any;
    projectRepository.project = current
      .withRuntimeObservation({
        productionMemoryLimitMb: 1757,
        runtimeSnapshot: null,
        grandfathered: true,
        grandfatheredAt: new Date(),
        runtimeDriftDetected: false,
        runtimeDriftDetails: null,
      })
      .withStagingConfig({
        stagingMemoryLimitMb: 600,
        stagingHealthTimeoutSeconds: 120,
      });

    healthChecker.timeouts = [];
    healthChecker.ports = [];
    const job = makeJob();
    await useCase.executeJob(job);

    // A 1ª espera é a do STAGING e usa 120s (o override do projeto).
    // As portas são alocadas em ordem (produção primeiro, staging depois) e
    // as esperas de health acontecem na ordem staging -> produção: a 1ª
    // espera é, portanto, a do container de TESTE, numa porta diferente da
    // de produção.
    expect(healthChecker.ports[0]).not.toBe(healthChecker.ports[1]);
    expect(healthChecker.timeouts[0]).toBe(120_000);
    // A 2ª é a da PRODUÇÃO e continua com 30s (o override é SÓ do staging).
    expect(healthChecker.timeouts[1]).toBe(30_000);
  });

  it("staging por projeto: SEM override, o staging continua com 30s e o automático", async () => {
    healthChecker.timeouts = [];
    healthChecker.ports = [];
    const job = makeJob();
    await useCase.executeJob(job);

    // Sem override: o default de 30s vale para o staging.
    expect(healthChecker.timeouts[0]).toBe(30_000);
    expect(healthChecker.timeouts[1]).toBe(30_000);
  });

  // ---------------------------------------------------- staging-only / env
  function makeStagingJob(): any {
    const job = DeployJobEntity.create({
      projectId: "proj-1",
      commitSha: null,
      branch: "develop",
      trigger: "staging",
    });
    deployJobRepository.jobs.set(job.id, job);
    return job;
  }

  function makeBuildJob(): any {
    const job = DeployJobEntity.create({
      projectId: "proj-1",
      commitSha: "aaaaaaabbbbb",
      branch: "develop",
      trigger: "build",
    });
    deployJobRepository.jobs.set(job.id, job);
    return job;
  }

  it("build-only: compila, verifica e NÃO cria staging nem promove", async () => {
    process.env.KORRELO_SEQUENTIAL_BUILD = "1";
    orchestrator.returnNullBeforeBuild = true;
    try {
      const job = makeBuildJob();
      const currentImage = projectRepository.project?.currentImage;
      const previousImage = projectRepository.project?.previousImage;

      await useCase.executeJob(job);

      expect(orchestrator.buildCalls).toBe(1);
      expect(orchestrator.stagingCalls).toBe(0);
      expect(orchestrator.startStagingCalls).toBe(0);
      expect(orchestrator.promoteCalls).toBe(0);
      expect(orchestrator.removeStagingCalls).toBe(0);
      expect(orchestrator.rollbackCalls).toHaveLength(0);
      expect(projectRepository.project?.currentImage).toBe(currentImage);
      expect(projectRepository.project?.previousImage).toBe(previousImage);
      expect(deployJobRepository.jobs.get(job.id)?.status).toBe("succeeded");
      const record = deployRecordRepository.records.at(-1);
      expect(record?.status).toBe("success");
      expect(record?.triggeredBy).toBe("build");
      expect(record?.log).toContain("Build Only");
      expect(record?.log).toContain("staging, promoção e healthcheck");
    } finally {
      delete process.env.KORRELO_SEQUENTIAL_BUILD;
    }
  });

  it("build-only recusa tag existente sem identidade comprovada", async () => {
    process.env.KORRELO_SEQUENTIAL_BUILD = "1";
    try {
      const job = makeBuildJob();
      await expect(useCase.executeJob(job)).rejects.toThrow(/não sobrescreve tags existentes/i);
      expect(orchestrator.buildCalls).toBe(0);
      expect(orchestrator.startStagingCalls).toBe(0);
      expect(orchestrator.promoteCalls).toBe(0);
    } finally {
      delete process.env.KORRELO_SEQUENTIAL_BUILD;
    }
  });

  it("staging-only: valida, remove o container e NÃO promove nem altera imagens", async () => {
    const job = makeStagingJob();

    await useCase.executeJob(job);

    expect(orchestrator.stagingCalls).toBe(1);
    expect(orchestrator.promoteCalls).toBe(0);
    expect(orchestrator.removeStagingCalls).toBe(1);
    // Nenhuma imagem do projeto muda (nada foi promovido).
    expect(projectRepository.project?.currentImage).toBe("korrelo-x:commit-antiga");
    expect(projectRepository.project?.previousImage).toBe("korrelo-x:commit-anterior");
    expect(deployJobRepository.jobs.get(job.id)?.status).toBe("succeeded");
    expect(deployRecordRepository.records.at(-1)?.status).toBe("success");
  });

  it("staging-only com falha no health: cleanup acontece e nada é promovido", async () => {
    healthChecker.results = [false];
    const job = makeStagingJob();

    await expect(useCase.executeJob(job)).rejects.toThrow(/não respondeu/);

    expect(orchestrator.promoteCalls).toBe(0);
    expect(orchestrator.removeStagingCalls).toBe(1);
    expect(projectRepository.project?.currentImage).toBe("korrelo-x:commit-antiga");
    expect(projectRepository.project?.previousImage).toBe("korrelo-x:commit-anterior");
    expect(deployJobRepository.jobs.get(job.id)?.status).toBe("failed");
  });

  it("variável reservada KORRELO_DEPLOY_ENV: deploy é recusado antes do build", async () => {
    envVarRepository.vars = [
      { id: "e1", projectId: "proj-1", key: "KORRELO_DEPLOY_ENV", value: "production", createdAt: new Date() },
    ];

    await expect(useCase.executeJob(makeJob())).rejects.toThrow(/reservada/);
    // Falhou antes de qualquer build/staging.
    expect(orchestrator.stagingCalls).toBe(0);
  });

  it("env KORRELO_STAGING_* vai SÓ para o container de teste", async () => {
    envVarRepository.vars = [
      { id: "e1", projectId: "proj-1", key: "API_KEY", value: "prod-value", createdAt: new Date() },
      {
        id: "e2",
        projectId: "proj-1",
        key: "KORRELO_STAGING_EMAIL_POLLER",
        value: "0",
        createdAt: new Date(),
      },
    ];

    await useCase.executeJob(makeJob());

    const secretsDir = path.join(tempWorkspaceDir, "proj-1-secrets");
    const prodFile = fs.readFileSync(path.join(secretsDir, ".env.korrelo"), "utf-8");
    const stagingFile = fs.readFileSync(path.join(secretsDir, ".env.korrelo.staging"), "utf-8");

    // Produção: valor normal e NENHUMA variável de staging.
    expect(prodFile).toContain("API_KEY=prod-value");
    expect(prodFile).not.toContain("KORRELO_STAGING_");
    // Staging: prefixo removido, sem herdar o arquivo de produção.
    expect(stagingFile).toContain("EMAIL_POLLER=0");
    expect(stagingFile).not.toContain("API_KEY");

    expect(orchestrator.lastConfig?.envFilePath).toMatch(/\.env\.korrelo$/);
    expect(orchestrator.lastConfig?.stagingEnvFilePath).toMatch(/\.env\.korrelo\.staging$/);
  });

  it("sem envs de staging, o compose não recebe arquivo extra", async () => {
    await useCase.executeJob(makeJob());

    expect(orchestrator.lastConfig?.stagingEnvFilePath).toBeNull();
  });

  // ------------------------------------------ limpeza de cache de build (W1)
  it("deploy com sucesso limpa o cache de build (uma vez, no finally)", async () => {
    await useCase.executeJob(makeJob());

    expect(orchestrator.promoteCalls).toBe(1);
    expect(orchestrator.buildPruneCalls).toBe(1);
  });

  it("staging malsucedido PRESERVA o cache de build para a próxima tentativa", async () => {
    orchestrator.failStaging = true;

    await expect(useCase.executeJob(makeJob())).rejects.toThrow("falha no staging");

    expect(orchestrator.promoteCalls).toBe(0);
    expect(orchestrator.buildPruneCalls).toBe(0);
  });

  it("falha na limpeza NÃO altera o resultado do deploy", async () => {
    orchestrator.failBuildPrune = true;
    const job = makeJob();

    await useCase.executeJob(job);

    expect(deployJobRepository.jobs.get(job.id)?.status).toBe("succeeded");
  });

  it("falha na limpeza não substitui o erro original do staging", async () => {
    orchestrator.failStaging = true;
    orchestrator.failBuildPrune = true;

    await expect(useCase.executeJob(makeJob())).rejects.toThrow("falha no staging");
  });

  it("limpeza recusada quando outro deploy está em andamento", async () => {
    const other = DeployJobEntity.create({
      projectId: "proj-2",
      commitSha: "ffffffffffff",
      branch: "main",
      trigger: "manual",
    });
    deployJobRepository.jobs.set(other.id, other.withStatus("running"));

    await useCase.executeJob(makeJob());

    expect(orchestrator.buildPruneCalls).toBe(0);
  });

  it("limpeza recusada durante self-update do Korrelo", async () => {
    selfUpdateState.running = true;

    await useCase.executeJob(makeJob());

    expect(orchestrator.buildPruneCalls).toBe(0);
  });

  it("limpeza recusada quando o lock do worker não é deste processo", async () => {
    deployLock.held = false;

    await useCase.executeJob(makeJob());

    expect(orchestrator.buildPruneCalls).toBe(0);
  });

  it("deploy bem-sucedido executa auditoria dry-run somente leitura", async () => {
    await useCase.executeJob(makeJob());

    expect(imageGcAudit.calls).toBe(1);
    expect(projectRepository.project?.lastDeployStatus).toBe("succeeded");
  });

  it("staging reprovado também executa a auditoria após o deploy", async () => {
    orchestrator.failStaging = true;

    await expect(useCase.executeJob(makeJob())).rejects.toThrow("falha no staging");

    expect(imageGcAudit.calls).toBe(1);
    expect(projectRepository.project?.lastDeployStatus).toBe("failed");
  });

  it("falha da auditoria NÃO altera o resultado do deploy", async () => {
    imageGcAudit.fail = true;
    const job = makeJob();

    await useCase.executeJob(job);

    expect(imageGcAudit.calls).toBe(1);
    expect(deployJobRepository.jobs.get(job.id)?.status).toBe("succeeded");
    expect(projectRepository.project?.lastDeployStatus).toBe("succeeded");
  });

  it("auditoria não roda quando o lock do worker não é deste processo", async () => {
    deployLock.held = false;

    await useCase.executeJob(makeJob());

    expect(imageGcAudit.calls).toBe(0);
  });

  it("auditoria não roda durante self-update", async () => {
    selfUpdateState.running = true;

    await useCase.executeJob(makeJob());

    expect(imageGcAudit.calls).toBe(0);
  });

  it("auditoria dry-run roda ANTES do prune legado", async () => {
    const order: string[] = [];
    orchestrator.order = order;
    imageGcAudit.order = order;

    await useCase.executeJob(makeJob());

    expect(order[0]).toBe("audit");
    expect(order).toContain("prune");
    expect(order.indexOf("audit")).toBeLessThan(order.indexOf("prune"));
  });

  it("timeout da auditoria não bloqueia nem falha o deploy", async () => {
    const previous = process.env.KORRELO_IMAGE_GC_AUDIT_TIMEOUT_MS;
    process.env.KORRELO_IMAGE_GC_AUDIT_TIMEOUT_MS = "10";
    imageGcAudit.hang = true;
    const job = makeJob();
    try {
      const startedAt = Date.now();
      await useCase.executeJob(job);
      expect(Date.now() - startedAt).toBeLessThan(2000);
      expect(imageGcAudit.calls).toBe(1);
      expect(deployJobRepository.jobs.get(job.id)?.status).toBe("succeeded");
    } finally {
      if (previous === undefined) delete process.env.KORRELO_IMAGE_GC_AUDIT_TIMEOUT_MS;
      else process.env.KORRELO_IMAGE_GC_AUDIT_TIMEOUT_MS = previous;
    }
  });

  it("build direto (sem staging) reavalia disco imediatamente antes", async () => {
    const current = projectRepository.project as any;
    projectRepository.project = current.withSkipStagingTest(true);
    orchestrator.candidateImageExists = false;
    const spy = jest.spyOn((useCase as any).resourcePreflight, "waitForSafeHost");

    await useCase.executeJob(makeJob());

    expect(spy).toHaveBeenCalledTimes(1);
    expect(orchestrator.promoteCalls).toBe(1);
    spy.mockRestore();
  });

  it("prune legado protege candidata de job pendente", async () => {
    const pending = DeployJobEntity.create({
      projectId: "proj-1",
      commitSha: "deadbeefcafe",
      branch: "main",
      trigger: "manual",
    });
    await deployJobRepository.save(
      pending.withImageInfo({
        previousImage: null,
        candidateImage: "korrelo-x:commit-pendente",
        imageTag: "commit-pendente",
      }),
    );

    await useCase.executeJob(makeJob());

    expect(orchestrator.pruneCalls[0]?.protectedImages).toContain("korrelo-x:commit-pendente");
  });

  it("com GC em apply, o prune legado NÃO roda (autoridade única)", async () => {
    const previous = process.env.KORRELO_IMAGE_GC_MODE;
    process.env.KORRELO_IMAGE_GC_MODE = "apply";
    try {
      await useCase.executeJob(makeJob());
      expect(imageGcAudit.calls).toBe(1);
      expect(orchestrator.pruneCalls).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env.KORRELO_IMAGE_GC_MODE;
      else process.env.KORRELO_IMAGE_GC_MODE = previous;
    }
  });

  it("resultado parcial (builder prune falhou) não derruba o deploy", async () => {
    orchestrator.buildPruneResult = {
      imagePrune: { ok: true, output: null, error: null },
      builderPrune: { ok: false, output: null, error: "flag não suportada" },
      reservedSpace: "2GB",
    };

    await useCase.executeJob(makeJob());

    expect(orchestrator.buildPruneCalls).toBe(1);
    expect(projectRepository.project?.lastDeployStatus).toBe("succeeded");
  });

  // ------------------------------- compose estável x compose do job (W3)
  const projectDir = () => path.join(tempWorkspaceDir, "proj-1");
  const stableComposePath = () => path.join(projectDir(), "docker-compose.korrelo.yml");
  const previousComposePath = () => path.join(projectDir(), "docker-compose.korrelo.previous.yml");

  function seedStableCompose(content: string): void {
    fs.mkdirSync(projectDir(), { recursive: true });
    fs.writeFileSync(stableComposePath(), content, "utf-8");
    if (fs.existsSync(previousComposePath())) fs.unlinkSync(previousComposePath());
  }

  function jobComposeFiles(): string[] {
    if (!fs.existsSync(projectDir())) return [];
    return fs.readdirSync(projectDir()).filter((name) => name.startsWith("docker-compose.korrelo.job-"));
  }

  it("staging REPROVADO não altera o compose estável de produção", async () => {
    const sentinel = "# compose aprovado da versão em produção\n";
    seedStableCompose(sentinel);
    orchestrator.failStaging = true;

    await expect(useCase.executeJob(makeJob())).rejects.toThrow("falha no staging");

    expect(fs.readFileSync(stableComposePath(), "utf-8")).toBe(sentinel);
    expect(fs.existsSync(previousComposePath())).toBe(false);
    // O compose do job é temporário e some no finally.
    expect(jobComposeFiles()).toEqual([]);
  });

  it("health do staging reprovado também preserva o compose estável", async () => {
    const sentinel = "# compose aprovado (health reprovado)\n";
    seedStableCompose(sentinel);
    healthChecker.results = [false];

    await expect(useCase.executeJob(makeJob())).rejects.toThrow(/não respondeu/);

    expect(fs.readFileSync(stableComposePath(), "utf-8")).toBe(sentinel);
    expect(jobComposeFiles()).toEqual([]);
  });

  it("promoção bem-sucedida publica o compose estável e arquiva o anterior", async () => {
    const sentinel = "# compose anterior aprovado\n";
    seedStableCompose(sentinel);
    const job = makeJob();

    await useCase.executeJob(job);

    const stable = fs.readFileSync(stableComposePath(), "utf-8");
    // A tag é variável obrigatória: nenhuma candidata vira default.
    expect(stable).toContain("${KORRELO_IMAGE_TAG:?");
    expect(stable).not.toContain(":-commit-");
    expect(stable).not.toContain(`commit-${"aaaaaaabbbbb"}`);
    // Configuração anterior preservada para recuperação.
    expect(fs.readFileSync(previousComposePath(), "utf-8")).toBe(sentinel);
    expect(jobComposeFiles()).toEqual([]);
  });

  it("staging e promoção usam o compose DO JOB; rollback usa o ESTÁVEL", async () => {
    seedStableCompose("# estável\n");
    orchestrator.failStaging = true;
    await expect(useCase.executeJob(makeJob())).rejects.toThrow();
    expect(orchestrator.lastConfig?.composeFilePath).toMatch(/^docker-compose\.korrelo\.job-.*\.yml$/);

    orchestrator.failStaging = false;
    healthChecker.results = [true, false];
    await expect(useCase.executeJob(makeJob())).rejects.toThrow();

    expect(orchestrator.promoteConfigs[0]?.composeFilePath).toMatch(/^docker-compose\.korrelo\.job-/);
    expect(orchestrator.rollbackCalls[0]?.config?.composeFilePath).toBe(
      "docker-compose.korrelo.rollback.yml",
    );
  });

  it("sem compose estável, o rollback usa o compose do job com a imagem anterior", async () => {
    // Nenhum compose estável foi semeado (caso real do workspace limpo).
    healthChecker.results = [true, false];

    await expect(useCase.executeJob(makeJob("abcdef1234567890"))).rejects.toThrow();

    expect(orchestrator.promoteCalls).toBe(1);
    expect(orchestrator.rollbackCalls).toHaveLength(1);
    expect(orchestrator.rollbackCalls[0].config?.composeFilePath).toMatch(/^docker-compose\.korrelo\.job-/);
    expect(orchestrator.rollbackCalls[0].previousImage).toBe("korrelo-x:commit-antiga");
  });

  it("promoção é BLOQUEADA quando nenhum compose de recuperação existe", async () => {
    orchestrator.deleteJobComposeOnStaging = true;

    await expect(useCase.executeJob(makeJob())).rejects.toThrow(/Recuperação NÃO preparada/);

    expect(orchestrator.promoteCalls).toBe(0);
    expect(orchestrator.rollbackCalls).toHaveLength(0);
  });

  it("a tag vai explícita no env-file do job e o arquivo é removido no fim", async () => {
    await useCase.executeJob(makeJob());

    expect(orchestrator.lastConfig?.imageTag).toMatch(/^commit-aaaaaaabbbbb/);
    expect(orchestrator.lastComposeEnvContent).toBe(`KORRELO_IMAGE_TAG=${orchestrator.lastConfig?.imageTag}\n`);
    const envPath = orchestrator.lastConfig?.composeEnvFilePath;
    expect(typeof envPath).toBe("string");
    expect(fs.existsSync(envPath)).toBe(false);
  });

  it("promoção é BLOQUEADA quando a imagem atual não está mais no servidor", async () => {
    const sentinel = "# estável\n";
    seedStableCompose(sentinel);
    orchestrator.currentImageExists = false;

    await expect(useCase.executeJob(makeJob())).rejects.toThrow(/não está mais no servidor/);

    expect(orchestrator.promoteCalls).toBe(0);
    expect(orchestrator.checkedImages).toContain("korrelo-x:commit-antiga");
    expect(fs.readFileSync(stableComposePath(), "utf-8")).toBe(sentinel);
  });

  it("P1-3: legado com currentImage nulo ADOTA a imagem real do container", async () => {
    const current = projectRepository.project as any;
    projectRepository.project = current
      .withDeployment("korrelo-x", 3200)
      .withImages(null, null)
      .withRuntimeObservation({
        productionMemoryLimitMb: 1757,
        runtimeSnapshot: null,
        grandfathered: true,
        grandfatheredAt: new Date(),
        runtimeDriftDetected: false,
        runtimeDriftDetails: null,
      });
    const state = {
      kind: "known",
      containerId: "container-real-1",
      imageReference: "korrelo-meu-projeto-proj-1:commit-real123456",
      imageId: "sha256:aaaabbbb",
    };
    // 1ª inspeção: gate/adoção. 2ª: estado antes da promoção.
    orchestrator.productionStates = [state, state];

    await useCase.executeJob(makeJob());

    expect(orchestrator.promoteCalls).toBe(1);
    expect(projectRepository.project?.previousImage).toBe("korrelo-meu-projeto-proj-1:commit-real123456");
    expect(projectRepository.project?.currentImage).toContain("commit-aaaaaaabbbbb");
    // A adoção compara IDs: a referência veio do container, não de "latest".
    expect(orchestrator.inspectCalls[0]).toBe("korrelo-x");
  });

  it("P1-3: adoção recusada quando a identidade da imagem não é comprovável", async () => {
    const current = projectRepository.project as any;
    projectRepository.project = current
      .withDeployment("korrelo-x", 3200)
      .withImages(null, null)
      .withRuntimeObservation({
        productionMemoryLimitMb: 1757,
        runtimeSnapshot: null,
        grandfathered: true,
        grandfatheredAt: new Date(),
        runtimeDriftDetected: false,
        runtimeDriftDetails: null,
      });
    orchestrator.defaultProductionState = {
      kind: "unverified",
      containerId: null,
      reason: "Docker indisponível (simulado)",
    };

    await expect(useCase.executeJob(makeJob())).rejects.toThrow(/COMPROVAR/);
    expect(orchestrator.promoteCalls).toBe(0);
  });

  it("P1-3: adoção recusada para tag 'latest'", async () => {
    const current = projectRepository.project as any;
    projectRepository.project = current
      .withDeployment("korrelo-x", 3200)
      .withImages(null, null)
      .withRuntimeObservation({
        productionMemoryLimitMb: 1757,
        runtimeSnapshot: null,
        grandfathered: true,
        grandfatheredAt: new Date(),
        runtimeDriftDetected: false,
        runtimeDriftDetails: null,
      });
    orchestrator.defaultProductionState = {
      kind: "known",
      containerId: "c1",
      imageReference: "korrelo-x:latest",
      imageId: "sha256:aa",
    };

    await expect(useCase.executeJob(makeJob())).rejects.toThrow(/Adoção recusada/);
    expect(orchestrator.promoteCalls).toBe(0);
  });

  it("P1-1: promoção falha ANTES de alterar produção -> NENHUM rollback", async () => {
    orchestrator.failPromote = true;
    const same = {
      kind: "known",
      containerId: "c1",
      imageReference: "korrelo-x:commit-antiga",
      imageId: "sha256:img1",
    };
    // antes da promoção + depois da falha: mesmo container/imagem.
    orchestrator.productionStates = [same, same];

    await expect(useCase.executeJob(makeJob())).rejects.toThrow(/antes de alterar a produção/);

    expect(orchestrator.rollbackCalls).toHaveLength(0);
    expect(projectRepository.project?.status).not.toBe("failed");
    expect(projectRepository.project?.lastDeployStatus).toBe("failed");
  });

  it("P1-1: promoção falha DEPOIS de alterar produção -> rollback com imagem boa", async () => {
    orchestrator.failPromote = true;
    const before = {
      kind: "known",
      containerId: "c1",
      imageReference: "korrelo-x:commit-antiga",
      imageId: "sha256:img1",
    };
    const after = {
      kind: "known",
      containerId: "c2",
      imageReference: "korrelo-x:commit-aaaaaaabbbbb",
      imageId: "sha256:img2",
    };
    orchestrator.productionStates = [before, after];
    const job = makeJob();

    await expect(useCase.executeJob(job)).rejects.toThrow(/Rollback executado/);

    expect(orchestrator.rollbackCalls).toHaveLength(1);
    expect(orchestrator.rollbackCalls[0].previousImage).toBe("korrelo-x:commit-antiga");
    expect(projectRepository.project?.status).not.toBe("failed");
    expect(deployJobRepository.jobs.get(job.id)?.rollbackAttempted).toBe(true);
    expect(deployJobRepository.jobs.get(job.id)?.rollbackSucceeded).toBe(true);
  });

  it("P1-1: estado ambíguo (não verificável) também tenta rollback", async () => {
    orchestrator.failPromote = true;
    const before = {
      kind: "known",
      containerId: "c1",
      imageReference: "korrelo-x:commit-antiga",
      imageId: "sha256:img1",
    };
    const after = { kind: "unverified", containerId: null, reason: "docker timeout" };
    orchestrator.productionStates = [before, after];

    await expect(useCase.executeJob(makeJob())).rejects.toThrow(/Rollback executado/);
    expect(orchestrator.rollbackCalls).toHaveLength(1);
  });

  it("P1-1: promoção alterou produção, rollback falha -> ESTADO INDETERMINADO", async () => {
    orchestrator.failPromote = true;
    orchestrator.failRollback = true;
    const before = {
      kind: "known",
      containerId: "c1",
      imageReference: "korrelo-x:commit-antiga",
      imageId: "sha256:img1",
    };
    const after = {
      kind: "known",
      containerId: "c2",
      imageReference: "korrelo-x:commit-aaaaaaabbbbb",
      imageId: "sha256:img2",
    };
    orchestrator.productionStates = [before, after];

    await expect(useCase.executeJob(makeJob())).rejects.toThrow(/INDETERMINADO/);
    expect(orchestrator.rollbackCalls).toHaveLength(1);
    expect(projectRepository.project?.status).toBe("failed");
    // Marcador persistido (sobrevive a restart e bloqueia novos deploys).
    expect(projectRepository.project?.lastDeployStatus).toBe("indeterminate");
  });

  it("projeto em estado INDETERMINADO não inicia nem staging", async () => {
    const current = projectRepository.project as any;
    projectRepository.project = current.withLastDeployStatus("indeterminate");

    await expect(useCase.executeJob(makeJob())).rejects.toThrow(/INDETERMINADO/);
    expect(orchestrator.stagingCalls).toBe(0);
    expect(orchestrator.promoteCalls).toBe(0);
  });

  it("P1-1: produção alterada sem imagem anterior -> INDETERMINADO, sem rollback", async () => {
    const current = projectRepository.project as any;
    projectRepository.project = current.withImages(null, null);
    orchestrator.failPromote = true;
    orchestrator.productionStates = [
      { kind: "absent" },
      {
        kind: "known",
        containerId: "c1",
        imageReference: "korrelo-x:commit-aaaaaaabbbbb",
        imageId: "sha256:img",
      },
    ];

    await expect(useCase.executeJob(makeJob())).rejects.toThrow(/INDETERMINADO/);
    expect(orchestrator.rollbackCalls).toHaveLength(0);
    expect(projectRepository.project?.status).toBe("failed");
  });

  it("P1-2: falha ao persistir currentImage reverte a produção", async () => {
    projectRepository.failNextImageSave = true;

    await expect(useCase.executeJob(makeJob())).rejects.toThrow(/não pôde ser registrada/);

    expect(orchestrator.rollbackCalls).toHaveLength(1);
    expect(orchestrator.rollbackCalls[0].previousImage).toBe("korrelo-x:commit-antiga");
    // Banco continua na imagem antiga e a produção foi revertida.
    expect(projectRepository.project?.currentImage).toBe("korrelo-x:commit-antiga");
    expect(projectRepository.project?.status).not.toBe("failed");
  });

  it("P1-2: falha ao publicar o compose estável -> INDETERMINADO (produção/banco coerentes)", async () => {
    // Diretório com o nome do compose estável: o rename atômico falha.
    fs.rmSync(stableComposePath(), { recursive: true, force: true });
    fs.mkdirSync(stableComposePath(), { recursive: true });
    try {
      await expect(useCase.executeJob(makeJob())).rejects.toThrow(/INDETERMINADO/);
      // Produção e banco foram atualizados; não há rollback destrutivo.
      expect(orchestrator.rollbackCalls).toHaveLength(0);
      expect(projectRepository.project?.currentImage).toContain("commit-aaaaaaabbbbb");
      // O compose do job é PRESERVADO para recuperação manual.
      expect(jobComposeFiles().length).toBeGreaterThan(0);
      // Marcador persistido bloqueia novos deploys do projeto.
      expect(projectRepository.project?.lastDeployStatus).toBe("indeterminate");
      expect(projectRepository.project?.status).not.toBe("failed");
    } finally {
      fs.rmSync(stableComposePath(), { recursive: true, force: true });
      fs.mkdirSync(projectDir(), { recursive: true });
    }
  });

  it("compose legado com default de commit é saneado mesmo se o staging falhar", async () => {
    const legacyCompose = [
      "services:",
      "  app:",
      "    image: korrelo-x:${KORRELO_IMAGE_TAG:-commit-e1c69794d5f2}",
      "    container_name: korrelo-x",
      "",
    ].join("\n");
    seedStableCompose(legacyCompose);
    orchestrator.failStaging = true;

    await expect(useCase.executeJob(makeJob())).rejects.toThrow("falha no staging");

    const stable = fs.readFileSync(stableComposePath(), "utf-8");
    // Nenhuma tag candidata pode continuar como default...
    expect(stable).not.toContain(":-commit-");
    expect(stable).not.toContain("commit-e1c69794d5f2");
    // ...e a variável passa a ser obrigatória.
    expect(stable).toContain("${KORRELO_IMAGE_TAG:?");
    // O restante da configuração é preservado.
    expect(stable).toContain("container_name: korrelo-x");
  });

  it("P1-2: falha ao preservar o compose anterior NÃO sobrescreve o estável", async () => {
    const sentinel = "# única configuração de recuperação\n";
    seedStableCompose(sentinel);
    // `.previous` vira diretório: o backup atômico falha antes do rename.
    fs.rmSync(previousComposePath(), { recursive: true, force: true });
    fs.mkdirSync(previousComposePath(), { recursive: true });
    try {
      await expect(useCase.executeJob(makeJob())).rejects.toThrow(/INDETERMINADO/);
      // O compose estável (recuperação) continua EXATAMENTE como estava.
      expect(fs.readFileSync(stableComposePath(), "utf-8")).toBe(sentinel);
      expect(projectRepository.project?.lastDeployStatus).toBe("indeterminate");
    } finally {
      fs.rmSync(previousComposePath(), { recursive: true, force: true });
    }
  });

  it("arquivos de compose (estável/anterior) usam modo 0600 em POSIX", async () => {
    if (process.platform === "win32") return;
    seedStableCompose("# anterior\n");
    await useCase.executeJob(makeJob());

    expect(fs.statSync(stableComposePath()).mode & 0o777).toBe(0o600);
    expect(fs.statSync(previousComposePath()).mode & 0o777).toBe(0o600);
  });

  it("readiness configurado vale para staging, produção e rollback com timeout de 120s", async () => {
    const current = projectRepository.project as any;
    projectRepository.project = current.withHealthcheckConfig(
      JSON.stringify({
        enabled: false,
        path: "/",
        deployPath: "/health/ready",
        deployTimeoutSeconds: 120,
      }),
    );
    // staging ok, produção falha, rollback ok.
    healthChecker.results = [true, false, true];

    await expect(useCase.executeJob(makeJob())).rejects.toThrow(/Rollback executado/);

    expect(healthChecker.options[0]).toMatchObject({ path: "/health/ready", require2xx: true });
    expect(healthChecker.options[1]).toMatchObject({ path: "/health/ready", require2xx: true });
    expect(healthChecker.options[2]).toMatchObject({ path: "/health/ready", require2xx: true });
    // Staging mantém o próprio timeout; produção e rollback usam 120s.
    expect(healthChecker.timeouts[1]).toBe(120_000);
    expect(healthChecker.timeouts[2]).toBe(120_000);
  });

  it("projeto sem readiness mantém o contrato antigo (qualquer resposta em /)", async () => {
    await useCase.executeJob(makeJob());

    expect(healthChecker.options[0]).toMatchObject({ require2xx: false });
    expect(healthChecker.options[0]?.path).toBeUndefined();
    expect(healthChecker.timeouts[1]).toBe(30_000);
  });

  it("rollback restaurou a imagem mas a saúde expirou: conservador e mensagem separada", async () => {
    healthChecker.results = [true, false, false];

    await expect(useCase.executeJob(makeJob())).rejects.toThrow(/FOI RESTAURADA/);

    expect(orchestrator.rollbackCalls).toHaveLength(1);
    expect(projectRepository.project?.lastDeployStatus).toBe("indeterminate");
  });

  it("compose de rollback é preservado antes da promoção", async () => {
    const sentinel = "# configuração viva em produção\n";
    seedStableCompose(sentinel);
    orchestrator.failStaging = true;

    await expect(useCase.executeJob(makeJob())).rejects.toThrow("falha no staging");

    const snapshot = path.join(projectDir(), "docker-compose.korrelo.rollback.yml");
    expect(fs.readFileSync(snapshot, "utf-8")).toBe(sentinel);
  });

  it("staging-only não publica compose estável (só valida)", async () => {
    const sentinel = "# estável de produção\n";
    seedStableCompose(sentinel);
    const job = makeStagingJob();

    await useCase.executeJob(job);

    expect(orchestrator.promoteCalls).toBe(0);
    expect(fs.readFileSync(stableComposePath(), "utf-8")).toBe(sentinel);
    expect(jobComposeFiles()).toEqual([]);
  });

  it("flag sequencial: builda uma vez e sobe staging sem novo build", async () => {
    process.env.KORRELO_SEQUENTIAL_BUILD = "1";
    try {
      await useCase.executeJob(makeJob());

      expect(orchestrator.buildCalls).toBe(1);
      expect(orchestrator.stagingCalls).toBe(0);
      expect(orchestrator.startStagingCalls).toBe(1);
      expect(orchestrator.promoteCalls).toBe(1);
      expect(orchestrator.containerImageCalls).toBeGreaterThanOrEqual(2);
      // staging health + production health: ID correto NÃO substitui health.
      expect(healthChecker.ports).toHaveLength(2);
    } finally {
      delete process.env.KORRELO_SEQUENTIAL_BUILD;
    }
  });

  it("V3: segundo deploy do mesmo commit reutiliza imagem e pula build", async () => {
    process.env.KORRELO_SEQUENTIAL_BUILD = "1";
    try {
      await useCase.executeJob(makeJob());
      const config = orchestrator.promoteConfigs[0];
      const fingerprint = config.buildFingerprint;
      expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(config.imageTag).toContain(fingerprint.slice(0, 12));

      orchestrator.imageMetadataResult = {
        imageId: SEQUENTIAL_IMAGE_ID,
        labels: {
          "korrelo.projectId": projectRepository.project!.id,
          "korrelo.commitSha": "aaaaaaabbbbb",
          "korrelo.buildFingerprint": fingerprint,
        },
        architecture: process.arch === "x64" ? "amd64" : process.arch,
        os: "linux",
      };
      orchestrator.buildCalls = 0;
      orchestrator.startStagingCalls = 0;

      await useCase.executeJob(makeJob());

      expect(orchestrator.buildCalls).toBe(0);
      expect(orchestrator.startStagingCalls).toBe(1);
    } finally {
      delete process.env.KORRELO_SEQUENTIAL_BUILD;
    }
  });

  it("V3: currentImage sem fingerprint é reconciliada com a tag real do container", async () => {
    process.env.KORRELO_SEQUENTIAL_BUILD = "1";
    try {
      const project = projectRepository.project!;
      const imageName = `korrelo-meu-projeto-${project.id.slice(0, 8)}`;
      const actual = `${imageName}:commit-aaaaaaabbbbb-123456789abc`;
      projectRepository.project = project
        .withDeployment(imageName, 3200)
        .withImages(`${imageName}:commit-aaaaaaabbbbb`, project.previousImage);
      const successful = DeployJobEntity.create({
        projectId: project.id,
        commitSha: "aaaaaaabbbbb",
        branch: "main",
        trigger: "manual",
      }).withStatus("succeeded");
      await deployJobRepository.save(successful);
      orchestrator.defaultProductionState = {
        kind: "known",
        containerId: "cid-producao",
        imageReference: actual,
        imageId: SEQUENTIAL_IMAGE_ID,
        running: true,
      };

      const reconciled = await (useCase as any).reconcileSequentialProductionImage(
        projectRepository.project,
        { deployJobId: "job-1", projectId: project.id, commitSha: "aaaaaaabbbbb" },
      );

      expect(reconciled.currentImage).toBe(actual);
      expect(projectRepository.project?.currentImage).toBe(actual);
      expect(orchestrator.buildCalls).toBe(0);
    } finally {
      delete process.env.KORRELO_SEQUENTIAL_BUILD;
    }
  });

  it("V3: tag real que não bate com o histórico NÃO é copiada para o Core", async () => {
    process.env.KORRELO_SEQUENTIAL_BUILD = "1";
    try {
      const project = projectRepository.project!;
      const imageName = `korrelo-meu-projeto-${project.id.slice(0, 8)}`;
      const actual = `${imageName}:commit-bbbbbbbbbbbb-123456789abc`;
      projectRepository.project = project
        .withDeployment(imageName, 3200)
        .withImages(`${imageName}:commit-aaaaaaabbbbb`, project.previousImage);
      orchestrator.defaultProductionState = {
        kind: "known",
        containerId: "cid-producao",
        imageReference: actual,
        imageId: SEQUENTIAL_IMAGE_ID,
        running: true,
      };

      await expect(
        (useCase as any).reconcileSequentialProductionImage(projectRepository.project, {
          deployJobId: "job-1",
          projectId: project.id,
          commitSha: "aaaaaaabbbbb",
        }),
      ).rejects.toThrow(/não corresponde a um commit implantado com sucesso/);
      expect(projectRepository.project?.currentImage).toBe(`${imageName}:commit-aaaaaaabbbbb`);
    } finally {
      delete process.env.KORRELO_SEQUENTIAL_BUILD;
    }
  });

  it("V3: label de outro projeto bloqueia adoção da imagem real", async () => {
    process.env.KORRELO_SEQUENTIAL_BUILD = "1";
    try {
      const project = projectRepository.project!;
      const imageName = `korrelo-meu-projeto-${project.id.slice(0, 8)}`;
      const actual = `${imageName}:commit-aaaaaaabbbbb-123456789abc`;
      projectRepository.project = project
        .withDeployment(imageName, 3200)
        .withImages(`${imageName}:commit-aaaaaaabbbbb`, project.previousImage);
      const successful = DeployJobEntity.create({
        projectId: project.id,
        commitSha: "aaaaaaabbbbb",
        branch: "main",
        trigger: "manual",
      }).withStatus("succeeded");
      await deployJobRepository.save(successful);
      orchestrator.defaultProductionState = {
        kind: "known",
        containerId: "cid-producao",
        imageReference: actual,
        imageId: SEQUENTIAL_IMAGE_ID,
        running: true,
      };
      orchestrator.imageMetadataResult = {
        imageId: SEQUENTIAL_IMAGE_ID,
        labels: { "korrelo.projectId": "outro-projeto" },
        architecture: process.arch === "x64" ? "amd64" : process.arch,
        os: "linux",
      };

      await expect(
        (useCase as any).reconcileSequentialProductionImage(projectRepository.project, {
          deployJobId: "job-1",
          projectId: project.id,
          commitSha: "aaaaaaabbbbb",
        }),
      ).rejects.toThrow(/rotulada para outro projeto/);
      expect(projectRepository.project?.currentImage).toBe(`${imageName}:commit-aaaaaaabbbbb`);
    } finally {
      delete process.env.KORRELO_SEQUENTIAL_BUILD;
    }
  });

  it("V3: ID da tag divergente da imagem em execução bloqueia adoção", async () => {
    process.env.KORRELO_SEQUENTIAL_BUILD = "1";
    try {
      const project = projectRepository.project!;
      const imageName = `korrelo-meu-projeto-${project.id.slice(0, 8)}`;
      const actual = `${imageName}:commit-aaaaaaabbbbb-123456789abc`;
      projectRepository.project = project
        .withDeployment(imageName, 3200)
        .withImages(`${imageName}:commit-aaaaaaabbbbb`, project.previousImage);
      const successful = DeployJobEntity.create({
        projectId: project.id,
        commitSha: "aaaaaaabbbbb",
        branch: "main",
        trigger: "manual",
      }).withStatus("succeeded");
      await deployJobRepository.save(successful);
      orchestrator.defaultProductionState = {
        kind: "known",
        containerId: "cid-producao",
        imageReference: actual,
        imageId: SEQUENTIAL_IMAGE_ID,
        running: true,
      };
      orchestrator.imageMetadataResult = {
        imageId: `sha256:${"8".repeat(64)}`,
        labels: {},
        architecture: process.arch === "x64" ? "amd64" : process.arch,
        os: "linux",
      };

      await expect(
        (useCase as any).reconcileSequentialProductionImage(projectRepository.project, {
          deployJobId: "job-1",
          projectId: project.id,
          commitSha: "aaaaaaabbbbb",
        }),
      ).rejects.toThrow(/resolve para uma imagem diferente/);
      expect(projectRepository.project?.currentImage).toBe(`${imageName}:commit-aaaaaaabbbbb`);
    } finally {
      delete process.env.KORRELO_SEQUENTIAL_BUILD;
    }
  });

  it("flag sequencial: imagem errada na produção dispara rollback", async () => {
    process.env.KORRELO_SEQUENTIAL_BUILD = "1";
    orchestrator.productionImageId = `sha256:${"8".repeat(64)}`;
    try {
      await expect(useCase.executeJob(makeJob())).rejects.toThrow(/Promoção inconsistente/);

      expect(orchestrator.promoteCalls).toBe(1);
      expect(orchestrator.rollbackCalls).toHaveLength(1);
      expect(projectRepository.project?.lastDeployStatus).toBe("rolled-back");
    } finally {
      delete process.env.KORRELO_SEQUENTIAL_BUILD;
    }
  });

  it("flag sequencial: container sem imagem legível no prazo dispara rollback", async () => {
    process.env.KORRELO_SEQUENTIAL_BUILD = "1";
    process.env.KORRELO_PROMOTION_IMAGE_TIMEOUT_MS = "20";
    orchestrator.productionImageId = null;
    try {
      await expect(useCase.executeJob(makeJob())).rejects.toThrow(/não foi possível confirmar/);

      expect(orchestrator.rollbackCalls).toHaveLength(1);
    } finally {
      delete process.env.KORRELO_SEQUENTIAL_BUILD;
      delete process.env.KORRELO_PROMOTION_IMAGE_TIMEOUT_MS;
    }
  });

  it("flag sequencial: falha ao remover staging bloqueia a promoção", async () => {
    process.env.KORRELO_SEQUENTIAL_BUILD = "1";
    orchestrator.failRemoveStaging = true;
    try {
      await expect(useCase.executeJob(makeJob())).rejects.toThrow(/remover o staging/i);

      expect(orchestrator.promoteCalls).toBe(0);
      expect(orchestrator.rollbackCalls).toHaveLength(0);
    } finally {
      delete process.env.KORRELO_SEQUENTIAL_BUILD;
    }
  });

  it("isolamento de staging exigido bloqueia o deploy antes do build", async () => {
    process.env.KORRELO_STAGING_REQUIRE_ISOLATION = "1";
    try {
      await expect(useCase.executeJob(makeJob())).rejects.toThrow(/Staging isolado é exigido/i);

      expect(orchestrator.stagingCalls).toBe(0);
      expect(orchestrator.buildCalls).toBe(0);
      expect(orchestrator.promoteCalls).toBe(0);
    } finally {
      delete process.env.KORRELO_STAGING_REQUIRE_ISOLATION;
    }
  });

  describe("promoção blue-green (domínio + pipeline sequencial)", () => {
    function setupBlueGreen() {
      process.env.KORRELO_SEQUENTIAL_BUILD = "1";
      const base = projectRepository.project!;
      projectRepository.project = base
        .withDomain("mesatta.lab", "active")
        .withDeployment("korrelo-meu-projeto-proj-1", 3200)
        .withRuntimeObservation({
          productionMemoryLimitMb: 1024,
          runtimeSnapshot: null,
          grandfathered: false,
          grandfatheredAt: null,
          runtimeDriftDetected: false,
          runtimeDriftDetails: null,
        });
      orchestrator.defaultProductionState = {
        kind: "known",
        containerId: "cid-producao",
        imageReference: projectRepository.project!.currentImage,
        imageId: SEQUENTIAL_IMAGE_ID,
        running: true,
      };
      const provisioner = new FakeDomainProvisioner();
      (useCase as any).domainProvisioner = provisioner;
      (useCase as any).domainAliasRepository = {
        findByProjectId: async () => ["alias.mesatta.lab"],
        findByDomain: async () => null,
        add: async () => {},
        remove: async () => {},
        removeAllByProjectId: async () => {},
      };
      const preflight = (useCase as any).resourcePreflight;
      const spy = jest.spyOn(preflight, "waitForSafeHost");
      spy.mockResolvedValue({ safe: true, reason: null, waitedSec: 0, attempts: 1 });
      return {
        provisioner,
        spy,
        cleanup() {
          spy.mockRestore();
          delete process.env.KORRELO_SEQUENTIAL_BUILD;
          (useCase as any).domainProvisioner = undefined;
          (useCase as any).domainAliasRepository = undefined;
        },
      };
    }

    it("sobe candidato, troca tráfego só após health e devolve a porta ao container canônico", async () => {
      const ctx = setupBlueGreen();
      try {
        await useCase.executeJob(makeJob());

        expect(orchestrator.startCandidateCalls).toBe(1);
        const candidateConfig = orchestrator.startCandidateConfigs[0].config;
        const candidatePort = candidateConfig.candidate.hostPort;
        expect(candidatePort).not.toBe(3200);
        expect(candidateConfig.candidate.containerName).toBe("korrelo-meu-projeto-proj-1-candidate");
        expect(orchestrator.startCandidateConfigs[0].action).toEqual(
          expect.objectContaining({ candidateContainerName: "korrelo-meu-projeto-proj-1-candidate" }),
        );

        // staging -> candidato -> canônico (+ health final de produção), todos com health antes do switch.
        expect(healthChecker.ports).toEqual([
          candidateConfig.staging.hostPort,
          candidatePort,
          3200,
          3200,
        ]);
        expect(ctx.provisioner.calls).toEqual([
          {
            domains: ["mesatta.lab", "alias.mesatta.lab"],
            fromPort: 3200,
            toPort: candidatePort,
          },
          {
            domains: ["mesatta.lab", "alias.mesatta.lab"],
            fromPort: candidatePort,
            toPort: 3200,
          },
        ]);
        expect(orchestrator.stopContainerCalls).toEqual(["korrelo-meu-projeto-proj-1"]);
        expect(orchestrator.removeContainerCalls).toEqual(["korrelo-meu-projeto-proj-1"]);
        expect(orchestrator.promoteCalls).toBe(1);
        expect(orchestrator.removeCandidateCalls).toBe(1);
        expect(orchestrator.rollbackCalls).toHaveLength(0);
        expect(projectRepository.project?.lastDeployStatus).toBe("succeeded");
        // O preflight de promoção precisa reservar a coexistência (antigo + candidato).
        const promoteWait = ctx.spy.mock.calls
          .map((call) => call[0] as any)
          .filter(
            (options) =>
              options?.phase === "staging" &&
              options.requiredMemoryMb === 0 &&
              options.stagingReservationMb === options.productionLimitMb,
          );
        expect(promoteWait).toHaveLength(1);
        expect(promoteWait[0].stagingReservationMb).toBeGreaterThan(0);
      } finally {
        ctx.cleanup();
      }
    });

    it("candidato reprovado no health não troca tráfego e remove só o candidato", async () => {
      const ctx = setupBlueGreen();
      try {
        healthChecker.results = [true, false];
        await expect(useCase.executeJob(makeJob())).rejects.toThrow(
          /Candidato de produção reprovado antes de alterar o tráfego/,
        );

        expect(ctx.provisioner.calls).toHaveLength(0);
        expect(orchestrator.stopContainerCalls).toHaveLength(0);
        expect(orchestrator.removeContainerCalls).toHaveLength(0);
        expect(orchestrator.promoteCalls).toBe(0);
        expect(orchestrator.removeCandidateCalls).toBe(1);
        expect(orchestrator.rollbackCalls).toHaveLength(0);
        expect(projectRepository.project?.lastDeployStatus).toBe("failed");
        expect(projectRepository.project?.currentImage).toBe("korrelo-x:commit-antiga");
      } finally {
        ctx.cleanup();
      }
    });

    it("falha após a troca de tráfego devolve nginx à versão anterior e restaura a imagem antiga", async () => {
      const ctx = setupBlueGreen();
      try {
        healthChecker.results = [true, true, false, true];
        await expect(useCase.executeJob(makeJob())).rejects.toThrow(/Rollback de tráfego executado/);

        expect(ctx.provisioner.calls).toHaveLength(2);
        expect(ctx.provisioner.calls[0].fromPort).toBe(3200);
        expect(ctx.provisioner.calls[0].toPort).not.toBe(3200);
        expect(ctx.provisioner.calls[1].fromPort).toBe(ctx.provisioner.calls[0].toPort);
        expect(ctx.provisioner.calls[1].toPort).toBe(3200);

        expect(orchestrator.rollbackCalls).toHaveLength(1);
        expect(orchestrator.rollbackCalls[0].previousImage).toBe("korrelo-x:commit-antiga");
        expect(orchestrator.removeCandidateCalls).toBe(1);
        // O container canônico que falhou é removido antes de restaurar a imagem anterior.
        expect(orchestrator.removeContainerCalls).toEqual([
          "korrelo-meu-projeto-proj-1",
          "korrelo-meu-projeto-proj-1",
        ]);
        expect(projectRepository.project?.lastDeployStatus).toBe("rolled-back");
        expect(projectRepository.project?.currentImage).toBe("korrelo-x:commit-antiga");
      } finally {
        ctx.cleanup();
      }
    });

    it("falha ao parar o container antigo após o switch volta o tráfego sem recriar versão", async () => {
      const ctx = setupBlueGreen();
      try {
        orchestrator.failStopContainer = true;
        await expect(useCase.executeJob(makeJob())).rejects.toThrow(/Rollback de tráfego executado/);

        expect(orchestrator.rollbackCalls).toHaveLength(0);
        expect(orchestrator.removeCandidateCalls).toBe(1);
        expect(ctx.provisioner.calls).toHaveLength(2);
        expect(ctx.provisioner.calls[1].toPort).toBe(3200);
        // O antigo não foi removido; ele mesmo voltou a atender após o switch de volta.
        expect(orchestrator.removeContainerCalls).toHaveLength(0);
        expect(projectRepository.project?.lastDeployStatus).toBe("rolled-back");
      } finally {
        ctx.cleanup();
      }
    });

    it("falha após o switch e rollback também falha deixa estado indeterminado", async () => {
      const ctx = setupBlueGreen();
      try {
        healthChecker.results = [true, true, false];
        orchestrator.failRollback = true;
        await expect(useCase.executeJob(makeJob())).rejects.toThrow(/rollback de tráfego NÃO foi confirmado/);

        expect(orchestrator.rollbackCalls).toHaveLength(1);
        expect(ctx.provisioner.calls).toHaveLength(1);
        expect(projectRepository.project?.lastDeployStatus).toBe("indeterminate");
      } finally {
        ctx.cleanup();
      }
    });

    it("preflight de coexistência insegura bloqueia antes de iniciar candidato ou tocar o tráfego", async () => {
      const ctx = setupBlueGreen();
      try {
        ctx.spy.mockImplementation(async (options: any) => {
          if (
            options?.phase === "staging" &&
            options.requiredMemoryMb === 0 &&
            options.stagingReservationMb === options.productionLimitMb &&
            options.stagingReservationMb > 0
          ) {
            return {
              safe: false,
              reason: "host sem memória livre para coexistência",
              waitedSec: 1,
              attempts: 2,
            };
          }
          return { safe: true, reason: null, waitedSec: 0, attempts: 1 };
        });
        await expect(useCase.executeJob(makeJob())).rejects.toThrow(/não tem memória segura para a coexistência/);

        expect(orchestrator.startCandidateCalls).toBe(0);
        expect(ctx.provisioner.calls).toHaveLength(0);
        expect(orchestrator.promoteCalls).toBe(0);
        expect(orchestrator.stopContainerCalls).toHaveLength(0);
        expect(orchestrator.rollbackCalls).toHaveLength(0);
        expect(projectRepository.project?.lastDeployStatus).toBe("failed");
      } finally {
        ctx.cleanup();
      }
    });
  });
});
