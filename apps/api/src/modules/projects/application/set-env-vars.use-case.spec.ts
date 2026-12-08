import { SetEnvVarsUseCase } from "./set-env-vars.use-case";
import type { EnvVar } from "../domain/env-var.entity";
import type { Project } from "../domain/project.entity";
import { Project as ProjectEntity } from "../domain/project.entity";

class FakeEnvRepository {
  vars: EnvVar[] = [];
  replaceAll = jest.fn(async (_projectId: string, input: { key: string; value: string }[]) => {
    this.vars = input.map((entry, index) => ({
      id: `id-${index}`,
      projectId: "proj-1",
      key: entry.key,
      value: entry.value,
      createdAt: new Date(),
    }));
    return this.vars;
  });
  async findByProjectId() {
    return this.vars;
  }
  async upsertOne() {}
}

class FakeProjectRepository {
  async findById(): Promise<Project | null> {
    return ProjectEntity.create("Projeto", "https://github.com/exemplo/projeto.git");
  }
  async findAll() {
    return [];
  }
  async findByCustomDomain() {
    return null;
  }
  async findByRepoUrl() {
    return [];
  }
  async save(project: Project) {
    return project;
  }
  async delete() {}
}

function build() {
  const envs = new FakeEnvRepository();
  const useCase = new SetEnvVarsUseCase(envs as never, new FakeProjectRepository() as never);
  return { envs, useCase };
}

describe("SetEnvVarsUseCase — detecção de mudança", () => {
  it("alteração de valor marca changed=true", async () => {
    const { envs, useCase } = build();
    envs.vars = [{ id: "1", projectId: "proj-1", key: "API_KEY", value: "antigo", createdAt: new Date() }];

    const result = await useCase.execute("proj-1", [{ key: "API_KEY", value: "novo" }]);

    expect(result.changed).toBe(true);
    expect(envs.replaceAll).toHaveBeenCalled();
  });

  it("inclusão de variável marca changed=true", async () => {
    const { envs, useCase } = build();
    envs.vars = [{ id: "1", projectId: "proj-1", key: "API_KEY", value: "x", createdAt: new Date() }];

    const result = await useCase.execute("proj-1", [
      { key: "API_KEY", value: "x" },
      { key: "NOVA", value: "1" },
    ]);

    expect(result.changed).toBe(true);
  });

  it("remoção de variável marca changed=true", async () => {
    const { envs, useCase } = build();
    envs.vars = [{ id: "1", projectId: "proj-1", key: "API_KEY", value: "x", createdAt: new Date() }];

    const result = await useCase.execute("proj-1", []);

    expect(result.changed).toBe(true);
  });

  it("salvar exatamente o mesmo conjunto não grava nem marca mudança", async () => {
    const { envs, useCase } = build();
    envs.vars = [{ id: "1", projectId: "proj-1", key: "API_KEY", value: "x", createdAt: new Date() }];

    const result = await useCase.execute("proj-1", [{ key: "API_KEY", value: "x" }]);

    expect(result.changed).toBe(false);
    expect(envs.replaceAll).not.toHaveBeenCalled();
  });
});
