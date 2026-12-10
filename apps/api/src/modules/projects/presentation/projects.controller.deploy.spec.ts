import { ProjectsController } from "./projects.controller";

/**
 * Contrato do 202 do deploy manual: o painel precisa saber se um job NOVO foi
 * criado e se ele ficou adiado pelo drain. Antes, a resposta era sempre
 * `{ ok: true }` e um clique engolido por job pausado parecia sucesso.
 */
const FULL_SHA = "b7a7422248ebab6f746da9e605cec7d1c96003c1";

describe("POST /projects/:id/deploy — resposta 202", () => {
  function makeContext(enqueueResult: unknown, resolvedSha = FULL_SHA) {
    const enqueue = jest.fn(async () => enqueueResult);
    const resolve = jest.fn(async () => ({ commitSha: resolvedSha }));
    const context = {
      getProject: { execute: async () => ({ id: "proj-1", deployBranch: "master" }) },
      deployQueue: { enqueue },
      resolveDeployCommit: { execute: resolve },
    };
    return { context, enqueue, resolve };
  }

  function callDeploy(enqueueResult: unknown) {
    const { context } = makeContext(enqueueResult);
    return ProjectsController.prototype.deploy.call(context as never, "proj-1");
  }

  it("informa created=true quando o job é novo", async () => {
    const body = await callDeploy({
      job: { id: "job-novo", status: "queued" },
      created: true,
      deferred: false,
    });
    expect(body).toEqual({
      ok: true,
      jobId: "job-novo",
      status: "queued",
      created: true,
      deferred: false,
    });
  });

  it("informa created=false quando deduplica com job já aberto", async () => {
    const body = await callDeploy({
      job: { id: "job-existente", status: "queued" },
      created: false,
    });
    expect(body.created).toBe(false);
    expect(body.jobId).toBe("job-existente");
    expect(body.deferred).toBe(false);
  });

  it("informa deferred=true quando o worker está em drain", async () => {
    const body = await callDeploy({
      job: { id: "job-drain", status: "queued" },
      created: true,
      deferred: true,
    });
    expect(body.deferred).toBe(true);
    expect(body.created).toBe(true);
  });

  it("usa o SHA explícito sem consultar a branch", async () => {
    const { context, enqueue, resolve } = makeContext({
      job: { id: "job-explicit", status: "queued" },
      created: true,
    });
    const sha = "a".repeat(40);

    await ProjectsController.prototype.deploy.call(
      context as never,
      "proj-1",
      { commit: sha },
    );

    expect(resolve).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ commitSha: sha }));
  });

  it("resolve o HEAD da branch antes de enfileirar quando o commit não é enviado", async () => {
    const { context, enqueue, resolve } = makeContext({
      job: { id: "job-resolved", status: "queued" },
      created: true,
    });

    await ProjectsController.prototype.deploy.call(context as never, "proj-1");

    expect(resolve).toHaveBeenCalledWith("proj-1");
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ commitSha: FULL_SHA, trigger: "manual" }),
    );
  });

  it("recusa SHA inválido sem enfileirar", async () => {
    const { context, enqueue } = makeContext({
      job: { id: "job-invalid", status: "queued" },
      created: true,
    });

    await expect(
      ProjectsController.prototype.deploy.call(context as never, "proj-1", {
        commit: "abc123",
      }),
    ).rejects.toThrow(/SHA completo de 40 caracteres/);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("falha fechado quando o HEAD da branch não pôde ser resolvido", async () => {
    const { context, enqueue } = makeContext(
      { job: { id: "job-nope", status: "queued" }, created: true },
      "",
    );

    await expect(
      ProjectsController.prototype.deploy.call(context as never, "proj-1"),
    ).rejects.toThrow(/Não foi possível fixar o SHA completo/);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("staging-only sem commit também fixa o SHA antes da fila", async () => {
    const { context, enqueue, resolve } = makeContext({
      job: { id: "job-staging", status: "queued" },
      created: true,
    });

    await ProjectsController.prototype.deployStagingOnly.call(context as never, "proj-1");

    expect(resolve).toHaveBeenCalledWith("proj-1");
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ commitSha: FULL_SHA, trigger: "staging" }),
    );
  });

  it("build-only sem commit também fixa o SHA antes da fila", async () => {
    process.env.KORRELO_SEQUENTIAL_BUILD = "1";
    try {
      const { context, enqueue, resolve } = makeContext({
        job: { id: "job-build", status: "queued" },
        created: true,
        deferred: false,
      });

      const body = await ProjectsController.prototype.buildOnly.call(context as never, "proj-1");

      expect(resolve).toHaveBeenCalledWith("proj-1");
      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ commitSha: FULL_SHA, trigger: "build" }),
      );
      expect(body).toMatchObject({ buildOnly: true, jobId: "job-build" });
    } finally {
      delete process.env.KORRELO_SEQUENTIAL_BUILD;
    }
  });

  it("build-only recusa projeto fora da allowlist sem enfileirar", async () => {
    const { context, enqueue } = makeContext({
      job: { id: "job-build", status: "queued" },
      created: true,
    });

    await expect(
      ProjectsController.prototype.buildOnly.call(context as never, "proj-1"),
    ).rejects.toThrow(/Build Only exige o pipeline sequencial/);
    expect(enqueue).not.toHaveBeenCalled();
  });
});
