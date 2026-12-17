import { execFile } from "node:child_process";
import { BUILD_CACHE_RESERVE, DockerComposeOrchestrator } from "./docker-compose-orchestrator";

jest.mock("node:child_process", () => ({ execFile: jest.fn() }));

const mockedExecFile = execFile as unknown as jest.Mock;

describe("pruneUnusedBuildArtifacts (limpeza por job)", () => {
  beforeEach(() => {
    mockedExecFile.mockReset();
  });

  it("nao executa nenhum prune global de imagens/builder", async () => {
    const result = await new DockerComposeOrchestrator().pruneUnusedBuildArtifacts();

    expect(mockedExecFile).not.toHaveBeenCalled();
    expect(result.imagePrune.ok).toBe(true);
    expect(result.builderPrune.ok).toBe(true);
    expect(result.imagePrune.output).toMatch(/prune global de imagens desativado/);
    expect(result.builderPrune.output).toMatch(/prune global do builder desativado/);
    expect(result.reservedSpace).toBe(BUILD_CACHE_RESERVE);
    expect(BUILD_CACHE_RESERVE).toBe("2GB");
  });

  it("aplica o teto somente no cache do builder isolado quando ele existe", async () => {
    const pruneCache = jest.fn().mockResolvedValue({ ok: true, output: "cache podado", error: null });
    const orchestrator = new DockerComposeOrchestrator({ pruneCache } as never);

    const result = await orchestrator.pruneUnusedBuildArtifacts();

    expect(pruneCache).toHaveBeenCalledTimes(1);
    expect(mockedExecFile).not.toHaveBeenCalled();
    expect(result.isolatedBuilderPrune).toEqual({ ok: true, output: "cache podado", error: null });
  });

  it("falha do prune isolado e reportada e nao lanca", async () => {
    const pruneCache = jest.fn().mockResolvedValue({ ok: false, output: null, error: "falha x" });
    const orchestrator = new DockerComposeOrchestrator({ pruneCache } as never);

    const result = await orchestrator.pruneUnusedBuildArtifacts();

    expect(result.isolatedBuilderPrune?.ok).toBe(false);
    expect(result.isolatedBuilderPrune?.error).toBe("falha x");
    expect(mockedExecFile).not.toHaveBeenCalled();
  });
});
