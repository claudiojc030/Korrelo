import "reflect-metadata";
import { Test } from "@nestjs/testing";
import { DeployProjectUseCase } from "./deploy-project.use-case";
import { SequentialDeployRunner } from "./sequential-deploy.runner";

/**
 * Regressão de INTEGRAÇÃO (DI real do Nest, sem mock do runner).
 *
 * O parâmetro `sequentialRunner` é opcional e tipado como
 * `SequentialDeployRunner | null`. Sem `@Inject(SequentialDeployRunner)` o
 * `design:paramtypes` vira `Object`, o provider real nunca é encontrado e o
 * campo fica nulo — exatamente o "runner sequencial indisponível" visto no
 * worker em produção. Este teste compila a classe pelo container do Nest e
 * exige que a instância injetada seja o runner registrado.
 */
describe("DeployProjectUseCase — injeção do SequentialDeployRunner", () => {
  it("o container real entrega o runner sequencial ao use case", async () => {
    const runner = { prepare: jest.fn() } as unknown as SequentialDeployRunner;

    const moduleRef = await Test.createTestingModule({
      providers: [DeployProjectUseCase, { provide: SequentialDeployRunner, useValue: runner }],
    })
      .useMocker(() => ({}))
      .compile();

    const useCase = moduleRef.get(DeployProjectUseCase);
    const injected = (useCase as unknown as { sequentialRunner: unknown }).sequentialRunner;

    expect(injected).toBe(runner);
    expect(injected).not.toBeNull();
  });
});
