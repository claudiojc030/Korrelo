import {
  SequentialDeployError,
  SequentialDeployRunner,
  isSequentialBuildEnabled,
  sequentialCandidateReference,
  type SequentialPhaseOrchestrator,
  type SequentialPhasePreflight,
} from "./sequential-deploy.runner";
import type { DeployConfig } from "../domain/container-orchestrator";

function config(): DeployConfig {
  return {
    projectPath: "/tmp/proj",
    containerName: "korrelo-mesatta-8452004c",
    hostPort: 3100,
    containerPort: 3000,
    memoryLimitMb: 1757,
    staging: { containerName: "korrelo-mesatta-8452004c-staging", hostPort: 3101, memoryLimitMb: 768 },
    databases: [],
    imageName: "korrelo-mesatta-8452004c",
    imageTag: "commit-aaaaaaabbbbb",
    composeFilePath: "docker-compose.korrelo.job-1.yml",
    composeEnvFilePath: "/tmp/.compose.env",
    projectId: "8452004c-0000-0000-0000-000000000000",
    commitSha: "a".repeat(40),
  };
}

const IMAGE_ID = `sha256:${"1".repeat(64)}`;
const OTHER_ID = `sha256:${"2".repeat(64)}`;

function harness(options: {
  waits?: Array<{ safe: boolean; reason?: string | null }>;
  buildError?: Error;
  stagingError?: Error;
  imageIds?: Array<string | null>;
  containerIds?: Array<string | null>;
  metadata?: {
    imageId: string;
    labels: Record<string, string>;
    architecture: string | null;
    os: string | null;
  } | null;
} = {}) {
  const calls: string[] = [];
  const waits = [...(options.waits ?? [{ safe: true }, { safe: true }])];
  const imageIds = [...(options.imageIds ?? [IMAGE_ID, IMAGE_ID])];
  const containerIds = [...(options.containerIds ?? [IMAGE_ID])];
  const orchestrator: SequentialPhaseOrchestrator = {
    buildCandidate: jest.fn(async () => {
      calls.push("build");
      if (options.buildError) throw options.buildError;
      return "build log";
    }),
    startStaging: jest.fn(async () => {
      calls.push("staging");
      if (options.stagingError) throw options.stagingError;
      return "staging log";
    }),
    imageId: jest.fn(async () => {
      calls.push("image");
      return imageIds.length > 0 ? (imageIds.shift() as string | null) : IMAGE_ID;
    }),
    containerImageId: jest.fn(async () => {
      calls.push("container");
      return containerIds.length > 0 ? (containerIds.shift() as string | null) : IMAGE_ID;
    }),
    imageMetadata: jest.fn(async () => options.metadata ?? null),
  };
  const preflight: SequentialPhasePreflight = {
    waitForSafeHost: jest.fn(async (_input) => {
      calls.push("wait");
      const next = waits.shift() ?? { safe: true };
      return {
        safe: next.safe,
        reason: next.reason ?? (next.safe ? null : "sem memória"),
        waitedSec: 0,
        attempts: 1,
      };
    }),
  };
  const runner = new SequentialDeployRunner(orchestrator, preflight);
  return { runner, orchestrator, preflight, calls };
}

function input() {
  return {
    config: config(),
    productionLimitMb: 1757,
    productionContainerName: "korrelo-mesatta-8452004c",
    buildRequirementMb: 1024,
    stagingRequirementMb: 768,
    log: jest.fn(),
  };
}

describe("SequentialDeployRunner", () => {
  it("build-only compila, verifica a imagem e NÃO sobe staging", async () => {
    const { runner, orchestrator, preflight } = harness({ imageIds: [null, IMAGE_ID] });

    const result = await runner.prepare({ ...input(), buildOnly: true });

    expect(orchestrator.buildCandidate).toHaveBeenCalledTimes(1);
    expect(orchestrator.startStaging).not.toHaveBeenCalled();
    expect(preflight.waitForSafeHost).toHaveBeenCalledTimes(1);
    expect(result.imageId).toBe(IMAGE_ID);
    expect(result.stagingStarted).toBe(false);
    expect(result.stagingLog).toBe("");
    expect(result.buildLog).toContain("Build Only");
    expect(result.buildTelemetry?.outcome).toBe("completed");
  });

  it("build-only recusa tag existente sem identidade comprovada", async () => {
    const { runner, orchestrator } = harness({ imageIds: [IMAGE_ID] });

    await expect(runner.prepare({ ...input(), buildOnly: true })).rejects.toThrow(
      /não sobrescreve tags existentes/i,
    );
    expect(orchestrator.buildCandidate).not.toHaveBeenCalled();
    expect(orchestrator.startStaging).not.toHaveBeenCalled();
  });

  it("build-only reutiliza imagem comprovada sem rebuild e sem staging", async () => {
    const fingerprint = "f".repeat(64);
    const base = config();
    const { runner, orchestrator } = harness({
      imageIds: [IMAGE_ID],
      metadata: {
        imageId: IMAGE_ID,
        labels: {
          "korrelo.projectId": base.projectId as string,
          "korrelo.commitSha": base.commitSha as string,
          "korrelo.buildFingerprint": fingerprint,
        },
        architecture: "amd64",
        os: "linux",
      },
    });

    const result = await runner.prepare({
      ...input(),
      config: { ...base, buildFingerprint: fingerprint },
      buildOnly: true,
    });

    expect(orchestrator.buildCandidate).not.toHaveBeenCalled();
    expect(orchestrator.startStaging).not.toHaveBeenCalled();
    expect(result.stagingStarted).toBe(false);
    expect(result.buildLog).toContain("Build Only");
  });

  it("builda uma vez, reavalia e sobe o staging sem novo build", async () => {
    const { runner, orchestrator, preflight, calls } = harness();

    const result = await runner.prepare(input());

    expect(result.imageId).toBe(IMAGE_ID);
    expect(orchestrator.buildCandidate).toHaveBeenCalledTimes(1);
    expect(orchestrator.startStaging).toHaveBeenCalledTimes(1);
    expect(orchestrator.imageId).toHaveBeenCalledTimes(2);
    expect(calls).toEqual(["wait", "build", "image", "wait", "staging", "image", "container"]);
    expect(result.buildLog).toContain("[build] telemetria:");
    expect(result.buildTelemetry?.outcome).toBe("completed");
    expect(preflight.waitForSafeHost).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ phase: "build", requiredMemoryMb: 1024, stagingReservationMb: 0 }),
    );
    expect(preflight.waitForSafeHost).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ phase: "staging", requiredMemoryMb: 0, stagingReservationMb: 768 }),
    );
  });

  it("reutiliza imagem com projeto+commit+fingerprint válidos sem build", async () => {
    const fingerprint = "f".repeat(64);
    const { runner, orchestrator, preflight, calls } = harness({
      metadata: {
        imageId: IMAGE_ID,
        labels: {
          "korrelo.projectId": "8452004c-0000-0000-0000-000000000000",
          "korrelo.commitSha": "a".repeat(40),
          "korrelo.buildFingerprint": fingerprint,
        },
        architecture: process.arch === "x64" ? "amd64" : process.arch,
        os: "linux",
      },
    });
    const base = input();
    const result = await runner.prepare({
      ...base,
      config: { ...base.config, buildFingerprint: fingerprint },
    });

    expect(result.imageId).toBe(IMAGE_ID);
    expect(orchestrator.buildCandidate).not.toHaveBeenCalled();
    expect(orchestrator.startStaging).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["image", "wait", "staging", "image", "container"]);
    expect(preflight.waitForSafeHost).toHaveBeenCalledTimes(1);
    expect(preflight.waitForSafeHost).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "staging", stagingReservationMb: 768 }),
    );
  });

  it("fingerprint divergente força build normal", async () => {
    const { runner, orchestrator } = harness({
      metadata: {
        imageId: IMAGE_ID,
        labels: {
          "korrelo.projectId": "8452004c-0000-0000-0000-000000000000",
          "korrelo.commitSha": "a".repeat(40),
          "korrelo.buildFingerprint": "outro",
        },
        architecture: process.arch === "x64" ? "amd64" : process.arch,
        os: "linux",
      },
    });
    const base = input();

    await runner.prepare({
      ...base,
      config: { ...base.config, buildFingerprint: "f".repeat(64) },
    });

    expect(orchestrator.buildCandidate).toHaveBeenCalledTimes(1);
  });

  it("imagem igual à de produção com identidade inválida falha fechado", async () => {
    const base = input();
    const { runner, orchestrator } = harness({ metadata: null });

    await expect(
      runner.prepare({
        ...base,
        productionImage: "korrelo-mesatta-8452004c:commit-aaaaaaabbbbb",
        config: { ...base.config, buildFingerprint: "f".repeat(64) },
      }),
    ).rejects.toMatchObject({ phase: "build" });
    expect(orchestrator.buildCandidate).not.toHaveBeenCalled();
  });

  it("imagem igual à de produção sem labels reutiliza quando o ID do container comprova", async () => {
    const fingerprint = "f".repeat(64);
    const reference = `korrelo-mesatta-8452004c:commit-${"a".repeat(12)}-${fingerprint.slice(0, 12)}`;
    const { runner, orchestrator } = harness({
      metadata: {
        imageId: IMAGE_ID,
        labels: {},
        architecture: process.arch === "x64" ? "amd64" : process.arch,
        os: "linux",
      },
    });
    const base = input();

    const result = await runner.prepare({
      ...base,
      productionImage: reference,
      config: { ...base.config, imageTag: reference.split(":")[1], buildFingerprint: fingerprint },
    });

    expect(result.imageId).toBe(IMAGE_ID);
    expect(orchestrator.buildCandidate).not.toHaveBeenCalled();
    expect(orchestrator.startStaging).toHaveBeenCalledTimes(1);
  });

  it("imagem igual à de produção com ID do container divergente falha sem build", async () => {
    const fingerprint = "f".repeat(64);
    const reference = `korrelo-mesatta-8452004c:commit-${"a".repeat(12)}-${fingerprint.slice(0, 12)}`;
    const { runner, orchestrator } = harness({
      metadata: {
        imageId: IMAGE_ID,
        labels: {},
        architecture: process.arch === "x64" ? "amd64" : process.arch,
        os: "linux",
      },
      // A tag resolve para IMAGE_ID, mas o container executa outra imagem.
      containerIds: [OTHER_ID],
    });
    const base = input();

    await expect(
      runner.prepare({
        ...base,
        productionImage: reference,
        config: { ...base.config, imageTag: reference.split(":")[1], buildFingerprint: fingerprint },
      }),
    ).rejects.toMatchObject({ phase: "build" });
    expect(orchestrator.buildCandidate).not.toHaveBeenCalled();
  });

  it("labels conflitantes bloqueiam reuso mesmo com ID do container igual", async () => {
    const fingerprint = "f".repeat(64);
    const reference = `korrelo-mesatta-8452004c:commit-${"a".repeat(12)}-${fingerprint.slice(0, 12)}`;
    const { runner, orchestrator } = harness({
      metadata: {
        imageId: IMAGE_ID,
        labels: { "korrelo.projectId": "outro-projeto" },
        architecture: process.arch === "x64" ? "amd64" : process.arch,
        os: "linux",
      },
    });
    const base = input();

    await expect(
      runner.prepare({
        ...base,
        productionImage: reference,
        config: { ...base.config, imageTag: reference.split(":")[1], buildFingerprint: fingerprint },
      }),
    ).rejects.toMatchObject({ phase: "build" });
    expect(orchestrator.buildCandidate).not.toHaveBeenCalled();
  });

  it("watchdog cancela o builder isolado e impede staging/promoção", async () => {
    const { orchestrator, preflight } = harness();
    let cancelled = false;
    orchestrator.buildCandidate = jest.fn(
      () =>
        new Promise<string>((_resolve, reject) => {
          orchestrator.cancelBuild = jest.fn(async () => {
            cancelled = true;
            reject(new Error("build cancelado pelo builder"));
          });
        }),
    );
    const watchdog = {
      start: (options: { onCritical: (reason: string) => Promise<void> }) => {
        void options.onCritical("PSI memória crítico");
        return { stop: jest.fn(), tripped: () => "PSI memória crítico" };
      },
    } as never;
    const guarded = new SequentialDeployRunner(orchestrator, preflight, watchdog);
    const base = input();

    await expect(
      guarded.prepare({ ...base, buildRequirementMb: 1200 }),
    ).rejects.toMatchObject({ phase: "build" });

    expect(cancelled).toBe(true);
    expect(orchestrator.startStaging).not.toHaveBeenCalled();
  });

  it("não builda quando o preflight da primeira fase reprova", async () => {
    const { runner, orchestrator } = harness({ waits: [{ safe: false }] });

    await expect(runner.prepare(input())).rejects.toMatchObject({ phase: "preflight-build" });
    expect(orchestrator.buildCandidate).not.toHaveBeenCalled();
    expect(orchestrator.startStaging).not.toHaveBeenCalled();
  });

  it("falha de build não cria staging", async () => {
    const { runner, orchestrator } = harness({ buildError: new Error("camada falhou") });

    await expect(runner.prepare(input())).rejects.toMatchObject({
      phase: "build",
      imageBuilt: false,
    });
    expect(orchestrator.startStaging).not.toHaveBeenCalled();
  });

  it("falha/timeout do build também limpa o builder isolado", async () => {
    const { runner, orchestrator } = harness({ buildError: new Error("timeout do cliente") });
    const cancelBuild = jest.fn(async () => undefined);
    orchestrator.cancelBuild = cancelBuild;

    await expect(runner.prepare(input())).rejects.toMatchObject({ phase: "build" });

    expect(cancelBuild).toHaveBeenCalledTimes(1);
    expect(orchestrator.startStaging).not.toHaveBeenCalled();
  });

  it("memória insuficiente após o build não sobe staging", async () => {
    const { runner, orchestrator } = harness({ waits: [{ safe: true }, { safe: false }] });

    await expect(runner.prepare(input())).rejects.toMatchObject({
      phase: "preflight-staging",
      imageBuilt: true,
    });
    expect(orchestrator.buildCandidate).toHaveBeenCalledTimes(1);
    expect(orchestrator.startStaging).not.toHaveBeenCalled();
  });

  it("imagem não verificável após o build bloqueia o staging", async () => {
    const { runner, orchestrator } = harness({ imageIds: [null] });

    await expect(runner.prepare(input())).rejects.toMatchObject({ phase: "image-missing" });
    expect(orchestrator.startStaging).not.toHaveBeenCalled();
  });

  it("imagem diferente entre build e staging bloqueia", async () => {
    const { runner } = harness({ imageIds: [IMAGE_ID, OTHER_ID] });

    await expect(runner.prepare(input())).rejects.toMatchObject({
      phase: "image-changed",
      stagingStarted: true,
    });
  });

  it("container de staging rodando outra imagem bloqueia mesmo com a tag correta", async () => {
    const { runner } = harness({ containerIds: [OTHER_ID] });

    await expect(runner.prepare(input())).rejects.toMatchObject({
      phase: "image-changed",
      stagingStarted: true,
    });
  });

  it("falha ao subir staging é reportada sem promoção", async () => {
    const { runner } = harness({ stagingError: new Error("porta ocupada") });

    await expect(runner.prepare(input())).rejects.toMatchObject({
      phase: "staging",
      imageBuilt: true,
    });
  });

  it("não existe caminho para build duplicado", async () => {
    const { runner, orchestrator } = harness();

    await runner.prepare(input());

    expect(orchestrator.buildCandidate).toHaveBeenCalledTimes(1);
    expect(orchestrator.startStaging).toHaveBeenCalledTimes(1);
  });

  it("referência do candidato exige nome e tag", () => {
    expect(sequentialCandidateReference(config())).toBe(
      "korrelo-mesatta-8452004c:commit-aaaaaaabbbbb",
    );
    expect(sequentialCandidateReference({ ...config(), imageTag: undefined })).toBeNull();
  });

  it("flag é OFF por padrão e só liga com valor explícito", () => {
    expect(isSequentialBuildEnabled({})).toBe(false);
    expect(isSequentialBuildEnabled({ KORRELO_SEQUENTIAL_BUILD: "0" })).toBe(false);
    expect(isSequentialBuildEnabled({ KORRELO_SEQUENTIAL_BUILD: "false" })).toBe(false);
    expect(isSequentialBuildEnabled({ KORRELO_SEQUENTIAL_BUILD: "1" })).toBe(true);
    expect(isSequentialBuildEnabled({ KORRELO_SEQUENTIAL_BUILD: "true" })).toBe(true);
  });

  it("erro carrega fase e estado para diagnóstico sem vazar segredos", async () => {
    const { runner } = harness({ waits: [{ safe: false, reason: "PSI alto" }] });

    try {
      await runner.prepare(input());
      throw new Error("deveria falhar");
    } catch (error) {
      expect(error).toBeInstanceOf(SequentialDeployError);
      expect((error as SequentialDeployError).phase).toBe("preflight-build");
      expect((error as Error).message).toContain("PSI alto");
    }
  });
});
