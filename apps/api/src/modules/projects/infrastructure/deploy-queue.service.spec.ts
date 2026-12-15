import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DeployJob, type DeployJobStatus } from "../domain/deploy-job.entity";
import type { DeployJobRepository } from "../domain/deploy-job.repository";
import type { ProjectRepository } from "../domain/project.repository";
import { DeployProjectUseCase } from "../application/deploy-project.use-case";
import { ResourcePreflightService } from "../infrastructure/resource-preflight.service";
import { WorkerLock } from "../infrastructure/worker-lock";
import { DeployQueueService } from "../infrastructure/deploy-queue.service";

/**
 * Testes da FILA GLOBAL de deploy.
 *
 * O que precisa ser garantido (Wave 2):
 * - UM build por vez na VPS inteira (dois projetos não buildam junto);
 * - o mesmo commit do mesmo projeto não vira dois jobs;
 * - um job enfileirado SOBREVIVE a um restart da API;
 * - um job "running" quando a API morre vira "interrupted";
 * - em shutdown, nenhum job novo começa.
 */
class InMemoryDeployJobRepository implements DeployJobRepository {
  readonly jobs = new Map<string, DeployJob>();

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

  async findNextQueued(excludeIds: string[] = []): Promise<DeployJob | null> {
    return (
      [...this.jobs.values()]
        .filter((job) => job.status === "queued" && !excludeIds.includes(job.id))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0] ?? null
    );
  }

  async findOpenByProject(projectId: string): Promise<DeployJob | null> {
    return (
      [...this.jobs.values()]
        .filter((job) => job.projectId === projectId && (job.status === "queued" || job.status === "running"))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0] ?? null
    );
  }

  async findByProjectAndCommit(projectId: string, commitSha: string): Promise<DeployJob | null> {
    return (
      [...this.jobs.values()].find((job) => job.projectId === projectId && job.commitSha === commitSha) ?? null
    );
  }

  async findAllByStatus(status: DeployJobStatus): Promise<DeployJob[]> {
    return [...this.jobs.values()].filter((job) => job.status === status);
  }

  async findLatestByProject(projectId: string): Promise<DeployJob | null> {
    return [...this.jobs.values()].filter((job) => job.projectId === projectId).pop() ?? null;
  }

  async findLatestSuccessfulCommit(projectId: string): Promise<string | null> {
    const succeeded = [...this.jobs.values()]
      .filter(
        (job) =>
          job.projectId === projectId &&
          job.status === "succeeded" &&
          job.commitSha &&
          job.trigger !== "staging" &&
          job.trigger !== "build",
      )
      .pop();
    return succeeded?.commitSha ?? null;
  }

  async findRecent(limit: number): Promise<DeployJob[]> {
    return [...this.jobs.values()].slice(-limit);
  }

  async countByStatus(status: DeployJobStatus): Promise<number> {
    return [...this.jobs.values()].filter((job) => job.status === status).length;
  }
}

class FakePreflight {
  ok = true;
  reason: string | null = null;
  metrics: Record<string, unknown> = {};
  lastParams: Record<string, unknown> | null = null;
  async check(params: Record<string, unknown> = {}): Promise<{
    ok: boolean;
    reason: string | null;
    metrics: Record<string, unknown>;
  }> {
    this.lastParams = params;
    return { ok: this.ok, reason: this.reason, metrics: this.metrics };
  }
}

class FakeDeployProject {
  readonly executed: string[] = [];
  productionLimitMb = 0;
  stagingLimitMb = 0;
  private release: (() => void) | null = null;
  private started: Promise<void> | null = null;

  async executeJob(job: DeployJob): Promise<void> {
    this.executed.push(job.projectId);
    if (this.release) {
      await this.started;
    }
  }

  /**
   * Reserva de memória do projeto (usada pelo preflight da fila).
   * Sem este mock o serviço loga um warning em todo job.
   */
  async estimateMemoryReservation(): Promise<{
    productionLimitMb: number;
    stagingLimitMb: number;
    databaseBudgetTotalMb: number;
  }> {
    return {
      productionLimitMb: this.productionLimitMb,
      stagingLimitMb: this.stagingLimitMb,
      databaseBudgetTotalMb: 0,
    };
  }

  /** Faz o deploy ficar pendente até o teste liberar. */
  block(): void {
    this.started = new Promise<void>((resolve) => {
      this.release = resolve;
    });
  }

  unblock(): void {
    this.release?.();
  }
}

class FakeProjectRepository {
  projects: any[] = [];
  async findAll(): Promise<any[]> {
    return this.projects;
  }
  async findById(projectId: string): Promise<any | null> {
    return this.projects.find((project) => project.id === projectId) ?? null;
  }
  async findByCustomDomain(): Promise<any | null> {
    return null;
  }
  async findByRepoUrl(): Promise<any[]> {
    return [];
  }
  async save(project: any): Promise<any> {
    return project;
  }
  async delete(): Promise<void> {}
}

describe("DeployQueueService (fila global)", () => {
  let lockDir: string;
  let previousLockDir: string | undefined;
  let windowDir: string;
  let previousWindowFile: string | undefined;

  beforeEach(() => {
    lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-lock-"));
    previousLockDir = process.env.KORRELO_LOCK_DIR;
    process.env.KORRELO_LOCK_DIR = lockDir;
    windowDir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-window-"));
    previousWindowFile = process.env.KORRELO_BUILD_EXCLUSIVE_FILE;
    process.env.KORRELO_BUILD_EXCLUSIVE_FILE = path.join(windowDir, "build-exclusive.json");
  });

  afterEach(() => {
    if (previousLockDir === undefined) delete process.env.KORRELO_LOCK_DIR;
    else process.env.KORRELO_LOCK_DIR = previousLockDir;
    if (previousWindowFile === undefined) delete process.env.KORRELO_BUILD_EXCLUSIVE_FILE;
    else process.env.KORRELO_BUILD_EXCLUSIVE_FILE = previousWindowFile;
    delete process.env.KORRELO_SEQUENTIAL_PROJECTS;
    delete process.env.KORRELO_SEQUENTIAL_BUILD;
    delete process.env.KORRELO_BUILD_PROFILE;
    delete process.env.KORRELO_BUILD_EXTENDED_AUTHORIZED;
    delete process.env.KORRELO_BUILDKIT_MEMORY_MB;
    delete process.env.KORRELO_BUILDKIT_CPU_PERCENT;
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.rmSync(windowDir, { recursive: true, force: true });
  });

  function buildQueue(
    repo: InMemoryDeployJobRepository,
    preflight: FakePreflight,
    deploy: FakeDeployProject,
    projectRepo: FakeProjectRepository = new FakeProjectRepository(),
  ) {
    return new DeployQueueService(
      repo,
      projectRepo as unknown as ProjectRepository,
      new WorkerLock(),
      preflight as unknown as ResourcePreflightService,
      deploy as unknown as DeployProjectUseCase,
    );
  }

  it("estado INDETERMINADO bloqueia deploy do MESMO projeto (não de outros)", async () => {
    const repo = new InMemoryDeployJobRepository();
    const preflight = new FakePreflight();
    const deploy = new FakeDeployProject();
    const projectRepo = new FakeProjectRepository();
    projectRepo.projects = [
      { id: "p-indeterminate", name: "Quebrado", lastDeployStatus: "indeterminate" },
      { id: "p-saudavel", name: "Saudável", lastDeployStatus: "succeeded" },
    ];
    const queue = buildQueue(repo, preflight, deploy, projectRepo);

    await expect(
      queue.enqueue({ projectId: "p-indeterminate", commitSha: "abc123", branch: "main", trigger: "manual" }),
    ).rejects.toThrow(/INDETERMINADO/);
    // Nenhum job criado para o projeto bloqueado.
    expect(await repo.findOpenByProject("p-indeterminate")).toBeNull();

    // Outro projeto continua podendo enfileirar.
    const other = await queue.enqueue({
      projectId: "p-saudavel",
      commitSha: "def456",
      branch: "main",
      trigger: "manual",
    });
    expect(other.created).toBe(true);
  });

  it("dois projetos pedindo deploy ao mesmo tempo: só UM build começa", async () => {
    const repo = new InMemoryDeployJobRepository();
    const preflight = new FakePreflight();
    const deploy = new FakeDeployProject();
    deploy.block();
    const queue = buildQueue(repo, preflight, deploy);

    await queue.enqueue({ projectId: "proj-a", commitSha: "sha-a", branch: "main", trigger: "webhook" });
    await queue.enqueue({ projectId: "proj-b", commitSha: "sha-b", branch: "main", trigger: "webhook" });

    // Primeiro job começa (e fica pendurado, de propósito).
    const first = queue.processNextJob();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(deploy.executed).toEqual(["proj-a"]);

    // Enquanto o primeiro roda, o segundo NÃO começa (concorrência = 1).
    await queue.processNextJob();
    expect(deploy.executed).toEqual(["proj-a"]);

    // Liberando o primeiro, o segundo assume a fila.
    deploy.unblock();
    await first;
    await queue.processNextJob();
    expect(deploy.executed).toEqual(["proj-a", "proj-b"]);
  });

  it("o mesmo commit recebido duas vezes vira UM job só", async () => {
    const repo = new InMemoryDeployJobRepository();
    const queue = buildQueue(repo, new FakePreflight(), new FakeDeployProject());

    const first = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "sha-1",
      branch: "main",
      trigger: "webhook",
    });
    const second = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "sha-1",
      branch: "main",
      trigger: "webhook",
    });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.job.id).toBe(first.job.id);
    expect(repo.jobs.size).toBe(1);
  });

  it("force reaplica o MESMO commit sem perder a idempotência normal", async () => {
    const repo = new InMemoryDeployJobRepository();
    const queue = buildQueue(repo, new FakePreflight(), new FakeDeployProject());
    (queue as unknown as { kick: () => void }).kick = () => undefined;
    const commit = "b7a7422248ebab6f746da9e605cec7d1c96003c1";
    const completed = new DeployJob(
      "job-config-anterior",
      "proj-a",
      commit,
      "main",
      "manual",
      "succeeded",
      0,
      "complete",
      null,
      "",
      null,
      null,
      false,
      false,
      null,
      null,
      null,
      new Date(0),
      new Date(0),
      new Date(0),
    );
    await repo.save(completed);

    const normal = await queue.enqueue({
      projectId: "proj-a",
      commitSha: commit,
      branch: "main",
      trigger: "manual",
    });
    const forced = await queue.enqueue({
      projectId: "proj-a",
      commitSha: commit,
      branch: "main",
      trigger: "manual",
      force: true,
    });

    expect(normal.created).toBe(false);
    expect(forced.created).toBe(true);
    expect(forced.job.id).toBe("job-config-anterior");
    expect(forced.job.status).toBe("queued");
    expect(forced.job.commitSha).toBe(commit);
    // A reexecução vira a atividade mais recente (UI/status não mostra erro antigo).
    expect(forced.job.createdAt.getTime()).toBeGreaterThan(completed.createdAt.getTime());
  });

  it("pushes seguidos se COALESCEM: o job na fila do commit antigo é cancelado", async () => {
    const repo = new InMemoryDeployJobRepository();
    const queue = buildQueue(repo, new FakePreflight(), new FakeDeployProject());

    const oldJob = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "sha-1",
      branch: "main",
      trigger: "webhook",
    });
    const newJob = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "sha-2",
      branch: "main",
      trigger: "webhook",
    });

    expect(newJob.job.id).not.toBe(oldJob.job.id);
    expect((await repo.findById(oldJob.job.id))?.status).toBe("canceled");
    expect((await repo.findById(newJob.job.id))?.status).toBe("queued");
  });

  it("um job QUEUED sobrevive a um restart da API", async () => {
    const repo = new InMemoryDeployJobRepository();
    const firstQueue = buildQueue(repo, new FakePreflight(), new FakeDeployProject());
    const { job } = await firstQueue.enqueue({
      projectId: "proj-a",
      commitSha: "sha-1",
      branch: "main",
      trigger: "webhook",
    });

    // "Restart": uma nova instância da API com o MESMO repositório.
    const secondQueue = buildQueue(repo, new FakePreflight(), new FakeDeployProject());
    await secondQueue.recoverInterruptedJobs();

    const reloaded = await repo.findById(job.id);
    expect(reloaded?.status).toBe("queued");
  });

  it("um job RUNNING vira INTERRUPTED quando a API morre no meio do deploy", async () => {
    const repo = new InMemoryDeployJobRepository();
    const queue = buildQueue(repo, new FakePreflight(), new FakeDeployProject());
    const { job } = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "sha-1",
      branch: "main",
      trigger: "webhook",
    });
    await repo.save(job.withStatus("running").withStartedAt(new Date()));

    const restarted = buildQueue(repo, new FakePreflight(), new FakeDeployProject());
    await restarted.recoverInterruptedJobs();

    const recovered = await repo.findById(job.id);
    expect(recovered?.status).toBe("interrupted");
    expect(recovered?.errorMessage).toContain("interrompido");
  });

  it("um job interrompido pode ser reativado (retry controlado)", async () => {
    const repo = new InMemoryDeployJobRepository();
    const queue = buildQueue(repo, new FakePreflight(), new FakeDeployProject());
    const { job } = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "sha-1",
      branch: "main",
      trigger: "webhook",
    });
    await repo.save(job.withStatus("interrupted").withError("morreu"));

    const retried = await queue.retry(job.id);
    expect(retried?.created).toBe(true);
    expect((await repo.findById(job.id))?.status).toBe("queued");
    expect((await repo.findById(job.id))?.attempt).toBe(1);
  });

  it("gate de admissão bloqueia builds durante upgrade/canário", async () => {
    process.env.KORRELO_BUILD_ADMISSION_DISABLED = "1";
    try {
      const repo = new InMemoryDeployJobRepository();
      const deploy = new FakeDeployProject();
      const queue = buildQueue(repo, new FakePreflight(), deploy);

      const { job } = await queue.enqueue({
        projectId: "proj-a",
        commitSha: "b7a7422248ebab6f746da9e605cec7d1c96003c1",
        branch: "main",
        trigger: "webhook",
      });
      await queue.processNextJob();

      expect(deploy.executed).toEqual([]);
      expect((await repo.findById(job.id))?.status).toBe("queued");
      expect(queue.listPausedJobIds()).toContain(job.id);

      // Remover o gate no mesmo processo NÃO inicia o job antigo.
      delete process.env.KORRELO_BUILD_ADMISSION_DISABLED;
      await queue.processNextJob();
      expect(deploy.executed).toEqual([]);

      // Só um resume explícito libera.
      await queue.resume(job.id);
      await queue.processNextJob();
      expect(deploy.executed).toEqual(["proj-a"]);
    } finally {
      delete process.env.KORRELO_BUILD_ADMISSION_DISABLED;
    }
  });

  it("shutdown gracioso: nenhum job novo começa", async () => {
    const repo = new InMemoryDeployJobRepository();
    const deploy = new FakeDeployProject();
    const queue = buildQueue(repo, new FakePreflight(), deploy);

    queue.onApplicationShutdown();

    await queue.enqueue({ projectId: "proj-a", commitSha: "sha-1", branch: "main", trigger: "webhook" });
    await queue.processNextJob();

    expect(deploy.executed).toEqual([]);
    const stats = await queue.getStats();
    expect(stats.draining).toBe(true);
    expect(stats.queued).toBe(1);
  });

  it("sem recursos suficientes o job volta pra fila (e não quebra a produção)", async () => {
    const repo = new InMemoryDeployJobRepository();
    const preflight = new FakePreflight();
    preflight.ok = false;
    preflight.reason = "memória livre insuficiente";
    const deploy = new FakeDeployProject();
    const queue = buildQueue(repo, preflight, deploy);

    const { job } = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "sha-1",
      branch: "main",
      trigger: "webhook",
    });
    await queue.processNextJob();

    expect(deploy.executed).toEqual([]);
    const reloaded = await repo.findById(job.id);
    expect(reloaded?.status).toBe("queued");
    expect(reloaded?.stage).toBe("waiting-resources");
  });

  it("legacy mantém exatamente a reserva de staging no preflight", async () => {
    const repo = new InMemoryDeployJobRepository();
    const preflight = new FakePreflight();
    const deploy = new FakeDeployProject();
    deploy.productionLimitMb = 1757;
    deploy.stagingLimitMb = 768;
    const queue = buildQueue(repo, preflight, deploy);

    const { job } = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "b7a7422248ebab6f746da9e605cec7d1c96003c1",
      branch: "main",
      trigger: "manual",
    });
    await queue.processNextJob();

    expect(preflight.lastParams?.stagingReservationMb).toBe(768);
    expect(preflight.lastParams?.productionLimitMb).toBe(1757);
    expect(deploy.executed).toEqual(["proj-a"]);
    const stats = await queue.getStats();
    expect((stats.lastPreflight as Record<string, unknown>).deployStrategy).toBe("legacy");

    const current = await repo.findById(job.id);
    expect(current?.status === "running" || current?.status === "succeeded").toBe(true);
  });

  it("projeto sequencial usa o preflight da FASE DE BUILD (sem reserva de staging)", async () => {
    process.env.KORRELO_SEQUENTIAL_PROJECTS = "proj-a";
    const repo = new InMemoryDeployJobRepository();
    const preflight = new FakePreflight();
    const deploy = new FakeDeployProject();
    deploy.productionLimitMb = 1757;
    deploy.stagingLimitMb = 768;
    const queue = buildQueue(repo, preflight, deploy);

    await queue.enqueue({
      projectId: "proj-a",
      commitSha: "b7a7422248ebab6f746da9e605cec7d1c96003c1",
      branch: "main",
      trigger: "manual",
    });
    await queue.processNextJob();

    expect(preflight.lastParams?.stagingReservationMb).toBe(0);
    expect(preflight.lastParams?.productionLimitMb).toBe(1757);
    expect(deploy.executed).toEqual(["proj-a"]);
    const stats = await queue.getStats();
    expect((stats.lastPreflight as Record<string, unknown>).deployStrategy).toBe("sequential");
  });

  it("sequencial com recursos de build insuficientes NÃO inicia o deploy", async () => {
    process.env.KORRELO_SEQUENTIAL_PROJECTS = "proj-a";
    const repo = new InMemoryDeployJobRepository();
    const preflight = new FakePreflight();
    preflight.ok = false;
    preflight.reason = "memória livre insuficiente";
    const deploy = new FakeDeployProject();
    deploy.stagingLimitMb = 768;
    const queue = buildQueue(repo, preflight, deploy);

    const { job } = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "b7a7422248ebab6f746da9e605cec7d1c96003c1",
      branch: "main",
      trigger: "manual",
    });
    await queue.processNextJob();

    expect(preflight.lastParams?.stagingReservationMb).toBe(0);
    expect(deploy.executed).toEqual([]);
    const current = await repo.findById(job.id);
    expect(current?.status).toBe("queued");
    expect(current?.stage).toBe("waiting-resources");
  });

  it("projeto sequencial com SHA CURTO falha fechado antes do preflight", async () => {
    process.env.KORRELO_SEQUENTIAL_PROJECTS = "proj-a";
    const repo = new InMemoryDeployJobRepository();
    const preflight = new FakePreflight();
    const deploy = new FakeDeployProject();
    const queue = buildQueue(repo, preflight, deploy);

    const { job } = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "b7a74222",
      branch: "main",
      trigger: "manual",
    });
    await queue.processNextJob();

    expect(preflight.lastParams).toBeNull();
    expect(deploy.executed).toEqual([]);
    const current = await repo.findById(job.id);
    expect(current?.status).toBe("failed");
    expect(current?.errorMessage).toMatch(/SHA completo de 40 caracteres/);
  });

  it("projeto sequencial SEM commit falha fechado antes do preflight", async () => {
    process.env.KORRELO_SEQUENTIAL_PROJECTS = "proj-a";
    const repo = new InMemoryDeployJobRepository();
    const preflight = new FakePreflight();
    const deploy = new FakeDeployProject();
    const queue = buildQueue(repo, preflight, deploy);

    const { job } = await queue.enqueue({
      projectId: "proj-a",
      commitSha: null,
      branch: "main",
      trigger: "manual",
    });
    await queue.processNextJob();

    expect(preflight.lastParams).toBeNull();
    expect(deploy.executed).toEqual([]);
    const current = await repo.findById(job.id);
    expect(current?.status).toBe("failed");
    expect(current?.errorMessage).toMatch(/SHA completo de 40 caracteres/);
  });

  it("projeto fora da allowlist permanece legacy mesmo com SHA completo", async () => {
    process.env.KORRELO_SEQUENTIAL_PROJECTS = "outro-projeto";
    const repo = new InMemoryDeployJobRepository();
    const preflight = new FakePreflight();
    const deploy = new FakeDeployProject();
    deploy.stagingLimitMb = 768;
    const queue = buildQueue(repo, preflight, deploy);

    await queue.enqueue({
      projectId: "proj-a",
      commitSha: "b7a7422248ebab6f746da9e605cec7d1c96003c1",
      branch: "main",
      trigger: "manual",
    });
    await queue.processNextJob();

    expect(preflight.lastParams?.stagingReservationMb).toBe(768);
    const stats = await queue.getStats();
    expect((stats.lastPreflight as Record<string, unknown>).deployStrategy).toBe("legacy");
  });

  it("staging-only reutiliza o job do commit adotando o gatilho staging (nunca promove)", async () => {
    const repo = new InMemoryDeployJobRepository();
    const queue = buildQueue(repo, new FakePreflight(), new FakeDeployProject());
    (queue as unknown as { kick: () => void }).kick = () => undefined;

    const failed = new DeployJob(
      "job-failed-manual",
      "proj-a",
      "b7a7422248ebab6f746da9e605cec7d1c96003c1",
      "main",
      "manual",
      "failed",
      5,
      "complete",
      "Recursos insuficientes",
      "",
      null,
      null,
      false,
      false,
      null,
      null,
      null,
      new Date(),
      new Date(),
      new Date(),
    );
    await repo.save(failed);

    const result = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "b7a7422248ebab6f746da9e605cec7d1c96003c1",
      branch: "main",
      trigger: "staging",
    });

    expect(result.created).toBe(true);
    expect(result.job.id).toBe("job-failed-manual");
    expect(result.job.trigger).toBe("staging");
    expect((await repo.findById("job-failed-manual"))?.trigger).toBe("staging");
  });

  it("staging-only RECUSA job aberto de outro gatilho em vez de herdar promoção", async () => {
    const repo = new InMemoryDeployJobRepository();
    const queue = buildQueue(repo, new FakePreflight(), new FakeDeployProject());
    (queue as unknown as { kick: () => void }).kick = () => undefined;

    const open = DeployJob.create({
      projectId: "proj-a",
      commitSha: "b7a7422248ebab6f746da9e605cec7d1c96003c1",
      branch: "main",
      trigger: "manual",
    });
    await repo.save(open);

    await expect(
      queue.enqueue({
        projectId: "proj-a",
        commitSha: "b7a7422248ebab6f746da9e605cec7d1c96003c1",
        branch: "main",
        trigger: "staging",
      }),
    ).rejects.toThrow(/staging-only/);

    const untouched = await repo.findById(open.id);
    expect(untouched?.trigger).toBe("manual");
    expect(untouched?.status).toBe("queued");
    expect(untouched?.attempt).toBe(0);
  });

  it("staging-only aprovado não bloqueia o deploy real do mesmo commit", async () => {
    const repo = new InMemoryDeployJobRepository();
    const queue = buildQueue(repo, new FakePreflight(), new FakeDeployProject());
    (queue as unknown as { kick: () => void }).kick = () => undefined;

    const staging = new DeployJob(
      "job-staging-ok",
      "proj-a",
      "b7a7422248ebab6f746da9e605cec7d1c96003c1",
      "main",
      "staging",
      "succeeded",
      1,
      "complete",
      null,
      "",
      null,
      null,
      false,
      false,
      null,
      null,
      null,
      new Date(),
      new Date(),
      new Date(),
    );
    await repo.save(staging);

    const repeated = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "b7a7422248ebab6f746da9e605cec7d1c96003c1",
      branch: "main",
      trigger: "staging",
    });
    expect(repeated.created).toBe(false);

    const deploy = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "b7a7422248ebab6f746da9e605cec7d1c96003c1",
      branch: "main",
      trigger: "manual",
    });
    expect(deploy.created).toBe(true);
    expect(deploy.job.trigger).toBe("manual");
    expect((await repo.findById("job-staging-ok"))?.trigger).toBe("manual");
  });

  it("staging-only sobre commit JÁ implantado reenfileira como staging (sem promover)", async () => {
    const repo = new InMemoryDeployJobRepository();
    const queue = buildQueue(repo, new FakePreflight(), new FakeDeployProject());
    (queue as unknown as { kick: () => void }).kick = () => undefined;

    const deployed = new DeployJob(
      "job-deployed-manual",
      "proj-a",
      "b7a7422248ebab6f746da9e605cec7d1c96003c1",
      "main",
      "manual",
      "succeeded",
      1,
      "complete",
      null,
      "",
      null,
      null,
      false,
      false,
      null,
      null,
      null,
      new Date(),
      new Date(),
      new Date(),
    );
    await repo.save(deployed);

    const manualAgain = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "b7a7422248ebab6f746da9e605cec7d1c96003c1",
      branch: "main",
      trigger: "manual",
    });
    expect(manualAgain.created).toBe(false);

    const staging = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "b7a7422248ebab6f746da9e605cec7d1c96003c1",
      branch: "main",
      trigger: "staging",
    });
    expect(staging.created).toBe(true);
    expect(staging.job.trigger).toBe("staging");
  });

  it("build-only aprovado não bloqueia o deploy real do mesmo commit", async () => {
    const repo = new InMemoryDeployJobRepository();
    const queue = buildQueue(repo, new FakePreflight(), new FakeDeployProject());
    (queue as unknown as { kick: () => void }).kick = () => undefined;

    const build = DeployJob.create({
      projectId: "proj-a",
      commitSha: "b7a7422248ebab6f746da9e605cec7d1c96003c1",
      branch: "main",
      trigger: "build",
    }).withStatus("succeeded");
    await repo.save(build);

    const repeated = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "b7a7422248ebab6f746da9e605cec7d1c96003c1",
      branch: "main",
      trigger: "build",
    });
    expect(repeated.created).toBe(false);
    expect(repeated.job.trigger).toBe("build");

    const deploy = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "b7a7422248ebab6f746da9e605cec7d1c96003c1",
      branch: "main",
      trigger: "manual",
    });
    expect(deploy.created).toBe(true);
    expect(deploy.job.trigger).toBe("manual");
  });

  it("build-only RECUSA job aberto de outro gatilho", async () => {
    const repo = new InMemoryDeployJobRepository();
    const queue = buildQueue(repo, new FakePreflight(), new FakeDeployProject());
    (queue as unknown as { kick: () => void }).kick = () => undefined;

    const open = DeployJob.create({
      projectId: "proj-a",
      commitSha: null,
      branch: "main",
      trigger: "manual",
    });
    await repo.save(open);

    await expect(
      queue.enqueue({
        projectId: "proj-a",
        commitSha: "b7a7422248ebab6f746da9e605cec7d1c96003c1",
        branch: "main",
        trigger: "build",
      }),
    ).rejects.toThrow(/Build Only/);

    expect((await repo.findById(open.id))?.trigger).toBe("manual");
  });

  it("retry manual preserva o gatilho original e o SHA fixado", async () => {
    const repo = new InMemoryDeployJobRepository();
    const queue = buildQueue(repo, new FakePreflight(), new FakeDeployProject());
    (queue as unknown as { kick: () => void }).kick = () => undefined;

    const failed = new DeployJob(
      "job-retry-trigger",
      "proj-a",
      "b7a7422248ebab6f746da9e605cec7d1c96003c1",
      "main",
      "manual",
      "failed",
      1,
      "complete",
      "falhou",
      "",
      null,
      null,
      false,
      false,
      null,
      null,
      null,
      new Date(),
      new Date(),
      new Date(),
    );
    await repo.save(failed);

    const retried = await queue.retry("job-retry-trigger");
    expect(retried?.job.trigger).toBe("manual");
    expect(retried?.job.commitSha).toBe("b7a7422248ebab6f746da9e605cec7d1c96003c1");
  });

  it("retry manual abre NOVA janela de recursos sem perder o histórico", async () => {
    const repo = new InMemoryDeployJobRepository();
    const preflight = new FakePreflight();
    const deploy = new FakeDeployProject();
    const queue = buildQueue(repo, preflight, deploy);
    (queue as unknown as { kick: () => void }).kick = () => undefined;

    const failed = new DeployJob(
      "job-retry-window",
      "proj-a",
      "sha-fixo",
      "main",
      "manual",
      "failed",
      5,
      "complete",
      "Recursos insuficientes",
      "",
      null,
      null,
      false,
      false,
      null,
      null,
      null,
      new Date(Date.now() - 60_000),
      new Date(Date.now() - 50_000),
      new Date(Date.now() - 40_000),
    );
    await repo.save(failed);

    let clock = Date.now();
    const spy = jest.spyOn(Date, "now").mockImplementation(() => clock);
    preflight.ok = false;
    preflight.reason = "sem memória";

    const retried = await queue.retry(failed.id);
    expect(retried?.created).toBe(true);
    expect(retried?.job.status).toBe("queued");
    expect(retried?.job.attempt).toBe(6);
    expect(retried?.job.commitSha).toBe("sha-fixo");

    // Primeira avaliação da nova janela NÃO pode falhar de imediato.
    await queue.processNextJob();
    let current = await repo.findById(failed.id);
    expect(current?.status).toBe("queued");
    expect(current?.stage).toBe("waiting-resources");

    // Consome o restante da janela (5 tentativas no total).
    for (let index = 1; index < 5; index += 1) {
      clock += 20 * 60_000;
      await queue.processNextJob();
      current = await repo.findById(failed.id);
      if (index < 4) expect(current?.status).toBe("queued");
    }
    expect(current?.status).toBe("failed");
    expect(current?.errorMessage).toContain("Recursos insuficientes");
    expect(current?.commitSha).toBe("sha-fixo");
    expect(current?.attempt).toBeGreaterThanOrEqual(6);

    spy.mockRestore();
  });

  it("retry concorrente não duplica requeue nem perde o commit", async () => {
    const repo = new InMemoryDeployJobRepository();
    const queue = buildQueue(repo, new FakePreflight(), new FakeDeployProject());
    (queue as unknown as { kick: () => void }).kick = () => undefined;
    const failed = new DeployJob(
      "job-retry-race",
      "proj-a",
      "sha-race",
      "main",
      "manual",
      "failed",
      5,
      "complete",
      "Recursos insuficientes",
      "",
      null,
      null,
      false,
      false,
      null,
      null,
      null,
      new Date(),
      new Date(),
      new Date(),
    );
    await repo.save(failed);

    const results = await Promise.all([queue.retry(failed.id), queue.retry(failed.id)]);

    expect(results.filter((result) => result?.created === true)).toHaveLength(1);
    const current = await repo.findById(failed.id);
    expect(current?.status).toBe("queued");
    expect(current?.attempt).toBe(6);
    expect(current?.commitSha).toBe("sha-race");
  });

  it("restart do worker inicia nova janela de recursos para job antigo", async () => {
    const repo = new InMemoryDeployJobRepository();
    const failed = new DeployJob(
      "job-restart-window",
      "proj-a",
      "sha-restart",
      "main",
      "manual",
      "failed",
      5,
      "complete",
      "Recursos insuficientes",
      "",
      null,
      null,
      false,
      false,
      null,
      null,
      null,
      new Date(),
      new Date(),
      new Date(),
    );
    await repo.save(failed);

    const preflight = new FakePreflight();
    preflight.ok = false;
    preflight.reason = "sem memória";
    const queue = buildQueue(repo, preflight, new FakeDeployProject());
    (queue as unknown as { kick: () => void }).kick = () => undefined;

    const retried = await queue.retry(failed.id);
    expect(retried?.created).toBe(true);
    await queue.processNextJob();

    const current = await repo.findById(failed.id);
    expect(current?.status).toBe("queued");
    expect(current?.stage).toBe("waiting-resources");
    expect(current?.commitSha).toBe("sha-restart");
  });

  it("startup NÃO dispara deploy: jobs enfileirados antes do processo ficam pausados", async () => {
    const repo = new InMemoryDeployJobRepository();
    const deploy = new FakeDeployProject();

    // Job criado ANTES deste processo subir (ex.: enfileirado por uma versão
    // anterior do Korrelo).
    const oldJob = new DeployJob(
      "job-antigo",
      "proj-a",
      "sha-antigo",
      "main",
      "webhook",
      "queued",
      0,
      "queued",
      null,
      "",
      null,
      null,
      false,
      false,
      null,
      null,
      null,
      new Date(Date.now() - 60_000),
      null,
      null,
    );
    await repo.save(oldJob);

    const queue = buildQueue(repo, new FakePreflight(), deploy);
    await queue.pausePreExistingJobs();

    // O worker não pega o job pausado.
    await queue.processNextJob();
    expect(deploy.executed).toEqual([]);
    expect(queue.listPausedJobIds()).toContain("job-antigo");

    // Só um "resume" explícito libera.
    await queue.resume("job-antigo");
    await queue.processNextJob();
    expect(deploy.executed).toEqual(["proj-a"]);
  });

  it("deploy MANUAL explicito substitui o job pausado no startup (não fica preso)", async () => {
    const repo = new InMemoryDeployJobRepository();
    const deploy = new FakeDeployProject();

    const oldJob = new DeployJob(
      "job-pausado",
      "proj-a",
      "sha-antigo",
      "main",
      "webhook",
      "queued",
      0,
      "queued",
      "Pausado: o job foi enfileirado antes da última atualização do Korrelo.",
      "",
      null,
      null,
      false,
      false,
      null,
      null,
      null,
      new Date(Date.now() - 60_000),
      null,
      null,
    );
    await repo.save(oldJob);

    const queue = buildQueue(repo, new FakePreflight(), deploy);
    await queue.pausePreExistingJobs();
    expect(queue.listPausedJobIds()).toContain("job-pausado");

    const result = await queue.enqueue({
      projectId: "proj-a",
      commitSha: null,
      branch: "main",
      trigger: "manual",
    });

    // O clique manual é uma ação explícita do operador: não pode ser engolido
    // pelo job antigo pausado.
    expect(result.created).toBe(true);
    expect(result.job.id).not.toBe("job-pausado");
    expect(queue.listPausedJobIds()).not.toContain("job-pausado");
    const old = await repo.findById("job-pausado");
    expect(old?.status).toBe("canceled");

    // E o job novo realmente chega ao executor.
    await queue.processNextJob();
    expect(deploy.executed).toEqual(["proj-a"]);
  });

  it("job RUNNING nunca é cancelado nem substituído por deploy manual", async () => {
    const repo = new InMemoryDeployJobRepository();
    const deploy = new FakeDeployProject();
    const running = new DeployJob(
      "job-running",
      "proj-a",
      "sha-1",
      "main",
      "webhook",
      "running",
      1,
      "promote",
      null,
      "",
      null,
      null,
      false,
      false,
      null,
      null,
      null,
      new Date(Date.now() - 5_000),
      new Date(),
      null,
    );
    await repo.save(running);
    const queue = buildQueue(repo, new FakePreflight(), deploy);

    const result = await queue.enqueue({
      projectId: "proj-a",
      commitSha: null,
      branch: "main",
      trigger: "manual",
    });

    expect(result.created).toBe(false);
    expect(result.job.id).toBe("job-running");
    expect((await repo.findById("job-running"))?.status).toBe("running");
    expect((await repo.findAllByStatus("running")).length).toBe(1);
  });

  it("dois cliques manuais SIMULTÂNEOS não criam dois jobs", async () => {
    const repo = new InMemoryDeployJobRepository();
    const deploy = new FakeDeployProject();
    const queue = buildQueue(repo, new FakePreflight(), deploy);

    const [a, b] = await Promise.all([
      queue.enqueue({ projectId: "proj-a", commitSha: null, branch: "main", trigger: "manual" }),
      queue.enqueue({ projectId: "proj-a", commitSha: null, branch: "main", trigger: "manual" }),
    ]);

    const jobs = [...repo.jobs.values()].filter((job) => job.projectId === "proj-a");
    expect(jobs).toHaveLength(1);
    expect([a.created, b.created].filter(Boolean)).toHaveLength(1);
    expect(a.job.id).toBe(b.job.id);
  });

  it("job manual novo resolve o commit na execução (commitSha nulo no agendamento)", async () => {
    const repo = new InMemoryDeployJobRepository();
    const deploy = new FakeDeployProject();
    const queue = buildQueue(repo, new FakePreflight(), deploy);

    const result = await queue.enqueue({
      projectId: "proj-a",
      commitSha: null,
      branch: "main",
      trigger: "manual",
    });

    expect(result.created).toBe(true);
    expect(result.job.commitSha).toBeNull();
    expect(result.job.branch).toBe("main");
    expect(result.job.trigger).toBe("manual");
  });

  it("um SEGUNDO restart mantém o webhook antigo pausado (nada roda sozinho)", async () => {
    const repo = new InMemoryDeployJobRepository();
    const deploy = new FakeDeployProject();
    const oldJob = new DeployJob(
      "job-webhook-antigo",
      "proj-a",
      "sha-antigo",
      "main",
      "webhook",
      "queued",
      0,
      "queued",
      null,
      "",
      null,
      null,
      false,
      false,
      null,
      null,
      null,
      new Date(Date.now() - 120_000),
      null,
      null,
    );
    await repo.save(oldJob);

    const primeiroBoot = buildQueue(repo, new FakePreflight(), deploy);
    await primeiroBoot.pausePreExistingJobs();
    await primeiroBoot.processNextJob();

    // Simula um segundo restart: outra instância, mesmo banco.
    const segundoBoot = buildQueue(repo, new FakePreflight(), deploy);
    await segundoBoot.pausePreExistingJobs();
    await segundoBoot.processNextJob();

    expect(deploy.executed).toEqual([]);
    expect(segundoBoot.listPausedJobIds()).toContain("job-webhook-antigo");
    expect((await repo.findById("job-webhook-antigo"))?.status).toBe("queued");
  });

  it("falha ao cancelar o job pausado NÃO cria job novo nem deixa o antigo solto", async () => {
    class SaveFailingRepository extends InMemoryDeployJobRepository {
      failCanceledSave = true;
      override async save(job: DeployJob): Promise<DeployJob> {
        if (this.failCanceledSave && job.status === "canceled") {
          this.failCanceledSave = false;
          throw new Error("sqlite indisponível");
        }
        return super.save(job);
      }
    }

    const repo = new SaveFailingRepository();
    const deploy = new FakeDeployProject();
    const oldJob = new DeployJob(
      "job-pausado",
      "proj-a",
      "sha-antigo",
      "main",
      "webhook",
      "queued",
      0,
      "queued",
      "Pausado no startup.",
      "",
      null,
      null,
      false,
      false,
      null,
      null,
      null,
      new Date(Date.now() - 60_000),
      null,
      null,
    );
    await repo.save(oldJob);

    const queue = buildQueue(repo, new FakePreflight(), deploy);
    await queue.pausePreExistingJobs();

    await expect(
      queue.enqueue({ projectId: "proj-a", commitSha: null, branch: "main", trigger: "manual" }),
    ).rejects.toThrow(/sqlite indisponível/);

    // O job antigo continua QUEUED e PAUSADO; nenhum job novo foi criado.
    expect([...repo.jobs.values()].filter((job) => job.projectId === "proj-a")).toHaveLength(1);
    expect((await repo.findById("job-pausado"))?.status).toBe("queued");
    expect(queue.listPausedJobIds()).toContain("job-pausado");

    await queue.processNextJob();
    expect(deploy.executed).toEqual([]);
  });

  it("job em espera de recursos NÃO bloqueia outro projeto (fairness)", async () => {
    const repo = new InMemoryDeployJobRepository();
    const preflight = new FakePreflight();
    const deploy = new FakeDeployProject();

    const mk = (id: string, projectId: string, offsetMs: number) =>
      new DeployJob(
        id,
        projectId,
        null,
        "main",
        "manual",
        "queued",
        0,
        "queued",
        null,
        "",
        null,
        null,
        false,
        false,
        null,
        null,
        null,
        new Date(Date.now() - offsetMs),
        null,
        null,
      );
    await repo.save(mk("job-a", "proj-a", 5_000));
    await repo.save(mk("job-b", "proj-b", 1_000));

    const queue = buildQueue(repo, preflight, deploy);

    preflight.ok = false;
    preflight.reason = "sem memória";
    await queue.processNextJob(); // job-a entra em backoff de recursos
    expect((await repo.findById("job-a"))?.stage).toBe("waiting-resources");
    expect(deploy.executed).toEqual([]);

    preflight.ok = true;
    preflight.reason = null;
    await queue.processNextJob(); // job-b não pode ficar atrás do job-a

    expect(deploy.executed).toEqual(["proj-b"]);
  });

  it("cancelar só vale para job na fila; running é recusado", async () => {
    const repo = new InMemoryDeployJobRepository();
    const deploy = new FakeDeployProject();
    const queued = new DeployJob(
      "job-queued",
      "proj-a",
      null,
      "main",
      "manual",
      "queued",
      0,
      "waiting-resources",
      "Recursos insuficientes",
      "",
      null,
      null,
      false,
      false,
      null,
      null,
      null,
      new Date(Date.now() - 1_000),
      null,
      null,
    );
    const running = new DeployJob(
      "job-running",
      "proj-b",
      "sha-1",
      "main",
      "manual",
      "running",
      1,
      "building",
      null,
      "",
      null,
      null,
      false,
      false,
      null,
      null,
      null,
      new Date(Date.now() - 2_000),
      new Date(),
      null,
    );
    await repo.save(queued);
    await repo.save(running);
    const queue = buildQueue(repo, new FakePreflight(), deploy);

    const canceled = await queue.cancel("job-queued");
    expect(canceled.ok).toBe(true);
    expect((await repo.findById("job-queued"))?.status).toBe("canceled");

    await queue.processNextJob();
    expect(deploy.executed).toEqual([]);

    const refused = await queue.cancel("job-running");
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.reason).toBe("not_queued");
    expect((await repo.findById("job-running"))?.status).toBe("running");

    const missing = await queue.cancel("job-inexistente");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe("not_found");
  });

  it("describeJob informa espera, próximo teste e tentativas; pausa aparece", async () => {
    const repo = new InMemoryDeployJobRepository();
    const preflight = new FakePreflight();
    const deploy = new FakeDeployProject();
    const job = new DeployJob(
      "job-wait",
      "proj-a",
      null,
      "main",
      "webhook",
      "queued",
      0,
      "queued",
      null,
      "",
      null,
      null,
      false,
      false,
      null,
      null,
      null,
      new Date(Date.now() - 1_000),
      null,
      null,
    );
    await repo.save(job);
    const queue = buildQueue(repo, preflight, deploy);

    preflight.ok = false;
    preflight.reason = "sem memória";
    preflight.metrics = {
      freeMemMb: 2370,
      requiredHostMemoryMb: 2395,
      productionLimitMb: 1757,
      productionUsageMb: 386,
      memoryPolicyShadow: {
        basis: "observed-peak",
        requiredMb: 2048,
        savedMb: 347,
        confidence: "high",
      },
    };
    await queue.processNextJob();

    const waiting = queue.describeJob(await repo.findById("job-wait") as DeployJob);
    expect(waiting.waitingForResources).toBe(true);
    expect(waiting.paused).toBe(false);
    expect(waiting.maxResourceAttempts).toBeGreaterThan(0);
    expect(waiting.nextAttemptAt).not.toBeNull();
    expect(waiting.resourceCheck).toMatchObject({
      availableMemoryMb: 2370,
      requiredMemoryMb: 2395,
      productionLimitMb: 1757,
      productionUsageMb: 386,
      shadow: { basis: "observed-peak", requiredMb: 2048, savedMb: 347 },
    });

    const pausedQueue = buildQueue(repo, preflight, new FakeDeployProject());
    await pausedQueue.pausePreExistingJobs();
    const paused = pausedQueue.describeJob(await repo.findById("job-wait") as DeployJob);
    expect(paused.paused).toBe(true);
  });

  it("job aguardando recursos é retomado sozinho quando o host fica seguro", async () => {
    const repo = new InMemoryDeployJobRepository();
    const preflight = new FakePreflight();
    const deploy = new FakeDeployProject();
    const job = new DeployJob(
      "job-espera",
      "proj-a",
      null,
      "main",
      "manual",
      "queued",
      0,
      "queued",
      null,
      "",
      null,
      null,
      false,
      false,
      null,
      null,
      null,
      new Date(Date.now() - 1_000),
      null,
      null,
    );
    await repo.save(job);
    const queue = buildQueue(repo, preflight, deploy);

    const base = Date.now();
    const spy = jest.spyOn(Date, "now").mockReturnValue(base);

    preflight.ok = false;
    preflight.reason = "sem memória";
    await queue.processNextJob();
    expect(deploy.executed).toEqual([]);
    expect((await repo.findById("job-espera"))?.stage).toBe("waiting-resources");

    // Host fica seguro, mas ainda dentro do backoff: NÃO inicia.
    preflight.ok = true;
    preflight.reason = null;
    await queue.processNextJob();
    expect(deploy.executed).toEqual([]);

    // Passou o backoff: o próximo tick retoma sozinho.
    spy.mockReturnValue(base + 61_000);
    await queue.processNextJob();
    spy.mockRestore();

    expect(deploy.executed).toEqual(["proj-a"]);
  });

  it("job criado DEPOIS do startup não é pausado (push novo roda normalmente)", async () => {
    const repo = new InMemoryDeployJobRepository();
    const deploy = new FakeDeployProject();
    const queue = buildQueue(repo, new FakePreflight(), deploy);

    await queue.enqueue({ projectId: "proj-a", commitSha: "sha-1", branch: "main", trigger: "webhook" });
    await queue.pausePreExistingJobs();
    await queue.processNextJob();

    expect(deploy.executed).toEqual(["proj-a"]);
  });

  it("em DRAIN (atualização do Korrelo) nenhum job começa", async () => {
    const repo = new InMemoryDeployJobRepository();
    const deploy = new FakeDeployProject();
    const queue = buildQueue(repo, new FakePreflight(), deploy);

    const { job } = await queue.enqueue({
      projectId: "proj-a",
      commitSha: "sha-1",
      branch: "main",
      trigger: "webhook",
    });
    await queue.drain("atualização do Korrelo");
    expect(queue.isDraining()).toBe(true);

    await queue.processNextJob();
    expect(deploy.executed).toEqual([]);
    // O push NÃO foi perdido: o job continua enfileirado (aguardando).
    expect((await repo.findById(job.id))?.status).toBe("queued");

    // Ao liberar, o job roda normalmente.
    await queue.releaseDrain();
    expect(queue.isDraining()).toBe(false);
    await queue.processNextJob();
    expect(deploy.executed).toEqual(["proj-a"]);
  });

  it("drain do self-update mantém owner self-update e updateRunId para o rollout adotar", async () => {
    const repo = new InMemoryDeployJobRepository();
    const queue = buildQueue(repo, new FakePreflight(), new FakeDeployProject());
    const drainFile = path.join(lockDir, "worker-drain");
    const pidFile = path.join(lockDir, "upd-1.pid");
    const previousDrainFile = process.env.KORRELO_DRAIN_FILE;
    process.env.KORRELO_DRAIN_FILE = drainFile;
    fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid }), "utf-8");
    try {
      await queue.drain("atualização do Korrelo", { updateRunId: "upd-1", pidFile });

      const record = JSON.parse(fs.readFileSync(drainFile, "utf-8"));
      expect(record.owner).toBe("self-update");
      expect(record.updateRunId).toBe("upd-1");
      expect(record.pidFile).toBe(pidFile);
      expect(queue.isDraining()).toBe(true);
    } finally {
      if (previousDrainFile === undefined) delete process.env.KORRELO_DRAIN_FILE;
      else process.env.KORRELO_DRAIN_FILE = previousDrainFile;
      fs.rmSync(drainFile, { force: true });
    }
  });

  it("o drain expira sozinho (não trava os deploys para sempre)", async () => {
    const repo = new InMemoryDeployJobRepository();
    const deploy = new FakeDeployProject();
    const queue = buildQueue(repo, new FakePreflight(), deploy);

    // Arquivo de drain já vencido (simula um update que morreu no meio).
    const drainFile = path.join(lockDir, "worker-drain");
    fs.writeFileSync(drainFile, JSON.stringify({ at: new Date().toISOString(), expiresAt: Date.now() - 1000 }));

    process.env.KORRELO_DRAIN_FILE = drainFile;
    try {
      expect(queue.isDraining()).toBe(false);
      await queue.enqueue({ projectId: "proj-a", commitSha: "sha-1", branch: "main", trigger: "webhook" });
      await queue.processNextJob();
      expect(deploy.executed).toEqual(["proj-a"]);
    } finally {
      delete process.env.KORRELO_DRAIN_FILE;
    }
  });

  it("drain persistente (recuperacao nao confirmada) NAO e removido por PID morto/TTL", async () => {
    const repo = new InMemoryDeployJobRepository();
    const deploy = new FakeDeployProject();
    const queue = buildQueue(repo, new FakePreflight(), deploy);
    const drainFile = path.join(lockDir, "worker-drain");
    fs.writeFileSync(
      drainFile,
      JSON.stringify({
        at: new Date().toISOString(),
        expiresAt: Date.now() - 1000,
        owner: "rollout",
        pid: 999_999_999,
        persistent: true,
        recoveryRequired: true,
      }),
    );
    const previousDrainFile = process.env.KORRELO_DRAIN_FILE;
    process.env.KORRELO_DRAIN_FILE = drainFile;
    try {
      expect(queue.isDraining()).toBe(true);
      expect(fs.existsSync(drainFile)).toBe(true);
    } finally {
      if (previousDrainFile === undefined) delete process.env.KORRELO_DRAIN_FILE;
      else process.env.KORRELO_DRAIN_FILE = previousDrainFile;
      fs.rmSync(drainFile, { force: true });
    }
  });

  it("janela exclusiva: bloqueia fila, autoriza um único Build Only e exige Economy para release", async () => {
    process.env.KORRELO_BUILD_PROFILE = "extended";
    process.env.KORRELO_BUILD_EXTENDED_AUTHORIZED = "1";
    process.env.KORRELO_BUILDKIT_MEMORY_MB = "1280";
    process.env.KORRELO_BUILDKIT_CPU_PERCENT = "60";

    const repo = new InMemoryDeployJobRepository();
    const deploy = new FakeDeployProject();
    const projectRepo = new FakeProjectRepository();
    projectRepo.projects = [{ id: "p1", name: "Um" }, { id: "p2", name: "Dois" }];
    const queue = buildQueue(repo, new FakePreflight(), deploy, projectRepo);

    // Job já enfileirado ANTES da ativação.
    const older = await queue.enqueue({
      projectId: "p2",
      commitSha: "sha-old",
      branch: "main",
      trigger: "manual",
    });
    await queue.armBuildWindow("p1");

    await expect(
      queue.enqueue({ projectId: "p2", commitSha: "sha-x", branch: "main", trigger: "manual" }),
    ).rejects.toThrow(/Janela exclusiva/);
    await expect(
      queue.enqueue({ projectId: "p1", commitSha: "sha-x", branch: "main", trigger: "staging" }),
    ).rejects.toThrow(/Janela exclusiva/);

    const build = await queue.enqueue({
      projectId: "p1",
      commitSha: "sha-build",
      branch: "main",
      trigger: "build",
    });
    expect(build.created).toBe(true);
    expect(queue.getBuildWindow().snapshot).toMatchObject({
      state: "reserved",
      authorizedJobId: build.job.id,
    });

    // Segundo Build Only é recusado (autorização de uso único).
    await expect(
      queue.enqueue({ projectId: "p1", commitSha: "sha-other", branch: "main", trigger: "build" }),
    ).rejects.toThrow(/já possui um Build Only/);

    // Reservado ainda não roda, e o job antigo também não.
    await queue.processNextJob();
    expect(deploy.executed).toEqual([]);
    expect((await repo.findById(older.job.id))?.status).toBe("queued");

    // Autorização só vale para o jobId reservado.
    await expect(queue.authorizeBuildWindow("outro-job")).rejects.toThrow(/não encontrado|não corresponde/);
    await queue.authorizeBuildWindow(build.job.id);
    await queue.processNextJob();
    expect(deploy.executed).toEqual([]);

    // Ready libera SOMENTE o job autorizado, mesmo não sendo o mais antigo.
    await queue.readyBuildWindow();
    await queue.processNextJob();
    expect(deploy.executed).toEqual(["p1"]);
    expect(queue.getBuildWindow().snapshot?.state).toBe("recovery_required");

    // Retry continua bloqueado enquanto a janela existir.
    await expect(queue.retry(older.job.id)).rejects.toThrow(/Janela exclusiva/);

    await repo.save((await repo.findById(build.job.id))!.withStatus("succeeded"));

    // Perfil ainda Extended: release recusado.
    await expect(queue.releaseBuildWindow()).rejects.toThrow(/Economy|economy|esperado/);

    // Perfil Economy real: release libera e a fila antiga retoma.
    process.env.KORRELO_BUILD_PROFILE = "economy";
    process.env.KORRELO_BUILDKIT_MEMORY_MB = "1024";
    delete process.env.KORRELO_BUILD_EXTENDED_AUTHORIZED;
    await queue.releaseBuildWindow();
    expect(queue.getBuildWindow().active).toBe(false);
    await queue.processNextJob();
    expect(deploy.executed).toEqual(["p1", "p2"]);
  });

  it("restart do Core durante ready invalida a execução e exige recuperação explícita", async () => {
    process.env.KORRELO_BUILD_PROFILE = "extended";
    process.env.KORRELO_BUILD_EXTENDED_AUTHORIZED = "1";
    process.env.KORRELO_BUILDKIT_MEMORY_MB = "1280";
    process.env.KORRELO_BUILDKIT_CPU_PERCENT = "60";

    const repo = new InMemoryDeployJobRepository();
    const deploy = new FakeDeployProject();
    const projectRepo = new FakeProjectRepository();
    projectRepo.projects = [{ id: "p1", name: "Um" }];
    const first = buildQueue(repo, new FakePreflight(), deploy, projectRepo);
    await first.armBuildWindow("p1");
    const build = await first.enqueue({
      projectId: "p1",
      commitSha: "sha-build",
      branch: "main",
      trigger: "build",
    });
    await first.authorizeBuildWindow(build.job.id);
    await first.readyBuildWindow();

    const restarted = buildQueue(repo, new FakePreflight(), deploy, projectRepo);
    (restarted as unknown as { recoverBuildWindowOnStartup(): void }).recoverBuildWindowOnStartup();
    expect(restarted.getBuildWindow().snapshot).toMatchObject({
      state: "recovery_required",
      reason: "process-restarted-during-window",
    });

    await restarted.processNextJob();
    expect(deploy.executed).toEqual([]);

    // O job autorizado ficou na fila; o release exige cancelá-lo.
    await expect(restarted.releaseBuildWindow()).rejects.toThrow(/queued/);
    await restarted.cancel(build.job.id);
    process.env.KORRELO_BUILD_PROFILE = "economy";
    process.env.KORRELO_BUILDKIT_MEMORY_MB = "1024";
    delete process.env.KORRELO_BUILD_EXTENDED_AUTHORIZED;
    await restarted.releaseBuildWindow();
    expect(restarted.getBuildWindow().active).toBe(false);
  });

  it("WorkerLock externo impede o worker de iniciar um job (barreira de atualização)", async () => {
    const repo = new InMemoryDeployJobRepository();
    const deploy = new FakeDeployProject();
    const queue = buildQueue(repo, new FakePreflight(), deploy);
    const external = new WorkerLock();
    expect(await external.acquire()).toBe(true);
    try {
      await queue.enqueue({ projectId: "p1", commitSha: "sha", branch: "main", trigger: "webhook" });
      await queue.processNextJob();
      expect(deploy.executed).toEqual([]);
    } finally {
      await external.release();
    }
    await queue.processNextJob();
    expect(deploy.executed).toEqual(["p1"]);
  });

  it("armar a janela é recusado enquanto o WorkerLock está ocupado", async () => {
    const repo = new InMemoryDeployJobRepository();
    const projectRepo = new FakeProjectRepository();
    projectRepo.projects = [{ id: "p1", name: "Um" }];
    const queue = buildQueue(repo, new FakePreflight(), new FakeDeployProject(), projectRepo);
    const external = new WorkerLock();
    expect(await external.acquire()).toBe(true);
    try {
      await expect(queue.armBuildWindow("p1")).rejects.toThrow(/processando um job/);
      expect(queue.getBuildWindow().active).toBe(false);
    } finally {
      await external.release();
    }
  });
});
