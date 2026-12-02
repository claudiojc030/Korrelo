import { DeployJob } from "../domain/deploy-job.entity";
import { PrismaDeployJobRepository } from "./prisma-deploy-job.repository";

/**
 * O job é único por (projeto, commit). O staging-only reutiliza esse job e
 * troca o gatilho para "staging"; se o UPDATE não persistir `trigger`, o
 * worker relê "manual"/"webhook" do banco e promove a produção.
 */
describe("PrismaDeployJobRepository — persistência do gatilho", () => {
  const SHA = "b7a7422248ebab6f746da9e605cec7d1c96003c1";

  function fakePrisma() {
    const upsert = jest.fn(async ({ create }: { create: unknown }) => create);
    return { upsert, client: { deployJob: { upsert } } };
  }

  it("update inclui o gatilho staging adotado no requeue", async () => {
    const prisma = fakePrisma();
    const repository = new PrismaDeployJobRepository(prisma.client as never);

    const requeued = DeployJob.create({
      projectId: "8452004c-97b3-410d-b0b8-73bb0ef9dad7",
      commitSha: SHA,
      branch: "master",
      trigger: "manual",
    }).requeued("staging");

    const saved = await repository.save(requeued);

    expect(prisma.upsert).toHaveBeenCalledTimes(1);
    const args = prisma.upsert.mock.calls[0][0] as unknown as {
      update: { trigger: string; status: string };
    };
    expect(args.update.trigger).toBe("staging");
    expect(args.update.status).toBe("queued");
    expect(saved.trigger).toBe("staging");
  });
});
