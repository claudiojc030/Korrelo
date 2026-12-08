import { ConflictException } from "@nestjs/common";
import type { Project } from "../domain/project.entity";
import { Project as ProjectEntity } from "../domain/project.entity";
import type { EnvVar } from "../domain/env-var.entity";
import { DeployJob } from "../domain/deploy-job.entity";
import type { DeployJobStatus } from "../domain/deploy-job.entity";
import { ProjectEnvApplyUseCase } from "./project-env-apply.use-case";
import { computeEnvFingerprint, type EnvApplyMarker } from "../infrastructure/env-apply-state.store";

const FULL_SHA = "06d0fce1234567890abcdef1234567890abcdef12";

function makeProject(): Project {
  return ProjectEntity.create("Mesatta", "https://github.com/exemplo/mesatta.git")
    .withDetectedStack(JSON.stringify({ language: "Node.js", framework: "Next.js", recommendedPort: 3000 }))
    .withDeployment("korrelo-mesatta-8452004c", 39999)
    .withImages(`korrelo-mesatta-8452004c:commit-06d0fce12345-abcdef123456`, null)
    .withLastDeployStatus("succeeded");
}

function env(key: string, value: string): EnvVar {
  return { id: `${key}-id`, projectId: "proj-1", key, value, createdAt: new Date() } as EnvVar;
}

function job(status: DeployJobStatus, commitSha: string | null = FULL_SHA): DeployJob {
  return new DeployJob(
    `job-${status}`,
    "proj-1",
    commitSha,
    "main",
    "manual",
    status,
    0,
    status === "running" ? "building" : "queued",
    status === "failed" ? "falha simulada" : null,
    "",
    null,
    null,
    false,
    false,
    null,
    null,
    null,
    new Date(),
    null,
    null,
  );
}

class FakeProjectRepository {
  project: Project | null = makeProject();
  async findAll() {
    return this.project ? [this.project] : [];
  }
  async findById() {
    return this.project;
  }
  async findByCustomDomain() {
    return null;
  }
  async findByRepoUrl() {
    return this.project ? [this.project] : [];
  }
  async save(project: Project) {
    this.project = project;
    return project;
  }
  async delete() {
    this.project = null;
  }
}

class FakeEnvRepository {
  vars: EnvVar[] = [env("API_KEY", "segredo")];
  async findByProjectId() {
    return this.vars;
  }
  async replaceAll(_projectId: string, input: { key: string; value: string }[]) {
    this.vars = input.map((entry) => env(entry.key, entry.value));
    return this.vars;
  }
  async upsertOne() {}
}

class FakeJobRepository {
  open: DeployJob | null = null;
  latest: DeployJob | null = job("succeeded");
  lastSuccessfulCommit: string | null = FULL_SHA;
  async create(value: DeployJob) {
    return value;
  }
  async save(value: DeployJob) {
    return value;
  }
  async findById() {
    return null;
  }
  async findNextQueued() {
    return null;
  }
  async findOpenByProject() {
    return this.open;
  }
  async findByProjectAndCommit() {
    return null;
  }
  async findAllByStatus() {
    return [];
  }
  async findLatestByProject() {
    return this.latest;
  }
  async findLatestSuccessfulCommit() {
    return this.lastSuccessfulCommit;
  }
  async findRecent() {
    return [];
  }
  async countByStatus() {
    return 0;
  }
}

class FakeStateStore {
  marker: EnvApplyMarker | null = null;
  written: EnvApplyMarker[] = [];
  async read() {
    return this.marker;
  }
  async write(_projectId: string, marker: EnvApplyMarker) {
    this.marker = marker;
    this.written.push(marker);
  }
}

function build() {
  const projects = new FakeProjectRepository();
  const envs = new FakeEnvRepository();
  const jobs = new FakeJobRepository();
  const state = new FakeStateStore();
  const enqueue = jest.fn(async () => ({ job: job("queued"), created: true, deferred: false }));
  const queue = { enqueue } as never;
  const useCase = new ProjectEnvApplyUseCase(
    projects as never,
    envs as never,
    jobs as never,
    queue,
    state as never,
  );
  return { projects, envs, jobs, state, enqueue, useCase };
}

function appliedMarker(vars: EnvVar[]): EnvApplyMarker {
  return { fingerprint: computeEnvFingerprint(vars), jobId: "job-antigo", appliedAt: new Date().toISOString() };
}

describe("ProjectEnvApplyUseCase", () => {
  it("não enfileira quando o hash salvo já é o aplicado", async () => {
    const { envs, state, enqueue, useCase } = build();
    state.marker = appliedMarker(envs.vars);

    const status = await useCase.status("proj-1");
    const applied = await useCase.apply("proj-1");

    expect(status.status).toBe("applied");
    expect(applied.status).toBe("applied");
    expect(applied.created).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("alteração de valor enfileira reaplicação no MESMO commit de produção", async () => {
    const { envs, state, enqueue, useCase } = build();
    state.marker = appliedMarker(envs.vars);
    envs.vars = [env("API_KEY", "novo-segredo")];

    const result = await useCase.apply("proj-1");

    expect(result.status).toBe("queued");
    expect(result.created).toBe(true);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ commitSha: FULL_SHA, trigger: "manual", force: true }),
    );
  });

  it("inclusão e remoção de variável ficam pendentes até aplicar", async () => {
    const { envs, state, useCase } = build();
    state.marker = appliedMarker(envs.vars);

    envs.vars = [env("API_KEY", "segredo"), env("NOVA", "1")];
    expect((await useCase.status("proj-1")).status).toBe("pending");

    envs.vars = [];
    expect((await useCase.status("proj-1")).status).toBe("pending");
  });

  it("salvar sem mudanças não enfileira deploy", async () => {
    const { envs, state, enqueue, useCase } = build();
    state.marker = appliedMarker(envs.vars);

    await useCase.apply("proj-1");

    expect(enqueue).not.toHaveBeenCalled();
  });

  it("concorrência: job em andamento não é duplicado nem marcado como aplicado", async () => {
    const { envs, state, jobs, enqueue, useCase } = build();
    state.marker = appliedMarker([env("API_KEY", "antigo")]);
    envs.vars = [env("API_KEY", "novo")];
    jobs.open = job("running");

    const status = await useCase.status("proj-1");
    const result = await useCase.apply("proj-1");

    expect(status.status).toBe("running");
    expect(result.status).toBe("running");
    expect(result.created).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("falha anterior aparece como failed, sem mentir que aplicou", async () => {
    const { envs, state, jobs, useCase } = build();
    state.marker = appliedMarker([env("API_KEY", "antigo")]);
    envs.vars = [env("API_KEY", "novo")];
    jobs.latest = job("failed");

    const status = await useCase.status("proj-1");

    expect(status.status).toBe("failed");
    expect(status.error).toContain("falha simulada");
  });

  it("recuperação após falha reenfileira o mesmo commit", async () => {
    const { envs, state, jobs, enqueue, useCase } = build();
    state.marker = appliedMarker([env("API_KEY", "antigo")]);
    envs.vars = [env("API_KEY", "novo")];
    jobs.latest = job("failed");

    const result = await useCase.apply("proj-1");

    expect(result.status).toBe("queued");
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ commitSha: FULL_SHA, force: true }),
    );
  });

  it("recusa aplicar sem commit comprovado em produção", async () => {
    const { jobs, useCase } = build();
    jobs.lastSuccessfulCommit = null;

    await expect(useCase.apply("proj-1")).rejects.toBeInstanceOf(ConflictException);
  });
});
