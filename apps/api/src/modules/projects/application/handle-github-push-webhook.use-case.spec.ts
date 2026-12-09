import { HandleGithubPushWebhookUseCase } from "./handle-github-push-webhook.use-case";
import { Project } from "../domain/project.entity";

function project(autoDeployEnabled: boolean): Project {
  return Project.create("Projeto", "https://github.com/exemplo/projeto.git").withAutoDeploy(
    autoDeployEnabled,
    "main",
  );
}

function build(autoDeployEnabled = true) {
  const projects = [project(autoDeployEnabled)];
  const enqueue = jest.fn(async () => ({ job: { id: "job-1" }, created: true }));
  const useCase = new HandleGithubPushWebhookUseCase(
    {
      findByRepoUrl: async () => projects,
    } as never,
    { enqueue } as never,
  );
  return { useCase, enqueue };
}

function event() {
  return {
    repositoryCloneUrl: "https://github.com/exemplo/projeto.git",
    ref: "refs/heads/main",
    commitSha: "a".repeat(40),
  };
}

describe("HandleGithubPushWebhookUseCase — segurança de auto-deploy", () => {
  afterEach(() => {
    delete process.env.KORRELO_AUTO_DEPLOY_DISABLED;
  });

  it("não enfileira quando o projeto está com auto-deploy desligado", async () => {
    const { useCase, enqueue } = build(false);
    const result = await useCase.execute(event());
    expect(result.jobs).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("não enfileira quando o kill switch global está ligado", async () => {
    process.env.KORRELO_AUTO_DEPLOY_DISABLED = "1";
    const { useCase, enqueue } = build(true);
    const result = await useCase.execute(event());
    expect(result.jobs).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("enfileira normalmente quando projeto e kill switch permitem", async () => {
    const { useCase, enqueue } = build(true);
    const result = await useCase.execute(event());
    expect(result.jobs).toEqual(["job-1"]);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});
