import { DockerComposeFileBuilder } from "./docker-compose-file-builder";
import type { DeployConfig } from "../domain/container-orchestrator";

function baseConfig(overrides: Partial<DeployConfig> = {}): DeployConfig {
  return {
    projectPath: "/tmp/proj",
    containerName: "korrelo-app-1234abcd",
    hostPort: 3100,
    containerPort: 3000,
    memoryLimitMb: 700,
    staging: { containerName: "korrelo-app-1234abcd-staging", hostPort: 3101, memoryLimitMb: 300 },
    databases: [],
    imageName: "korrelo-app-1234abcd",
    imageTag: "commit-abc123def456",
    envFilePath: "/tmp/secrets/app-1234abcd/.env.korrelo",
    projectId: "1234abcd-0000-0000-0000-000000000000",
    deployJobId: "job-1",
    commitSha: "abc123def4567890",
    ...overrides,
  };
}

describe("DockerComposeFileBuilder (Wave 2)", () => {
  const builder = new DockerComposeFileBuilder();

  it("a tag vem SEMPRE do Korrelo (sem default de commit no compose)", () => {
    const compose = builder.build(baseConfig(), "Node.js");
    // Variável obrigatória: compose sem KORRELO_IMAGE_TAG falha antes de
    // tocar em container (em vez de usar a tag de um deploy que falhou).
    expect(compose).toContain(
      "image: korrelo-app-1234abcd:${KORRELO_IMAGE_TAG:?KORRELO_IMAGE_TAG obrigatoria (definida pelo Korrelo)}",
    );
    // Nenhuma tag candidata embutida como default.
    expect(compose).not.toContain(":-commit-");
    expect(compose).not.toContain("commit-abc123def456");
  });

  it("staging é efêmero: sem restart e com a label de temporário", () => {
    const compose = builder.build(baseConfig(), "Node.js");
    const stagingBlock = compose.slice(compose.indexOf("  app_staging:"));

    expect(stagingBlock).toContain('restart: "no"');
    expect(stagingBlock).toContain('korrelo.ephemeral: "true"');
    expect(stagingBlock).toContain('korrelo.projectId: "1234abcd-0000-0000-0000-000000000000"');
    expect(stagingBlock).toContain('korrelo.deployJobId: "job-1"');
    expect(stagingBlock).toContain('korrelo.commitSha: "abc123def4567890"');
  });

  it("o app de produção NÃO é marcado como efêmero e continua com restart", () => {
    const compose = builder.build(baseConfig(), "Node.js");
    const appBlock = compose.slice(compose.indexOf("  app:"), compose.indexOf("  app_staging:"));

    expect(appBlock).toContain("restart: unless-stopped");
    expect(appBlock).not.toContain("korrelo.ephemeral");
  });

  it("app e candidato compartilham uploads-data; app_staging usa volume próprio sem dados da produção", () => {
    const compose = builder.build(
      baseConfig({
        candidate: { containerName: "korrelo-app-1234abcd-candidate", hostPort: 3102 },
      }),
      "Node.js",
    );
    const appBlock = compose.slice(compose.indexOf("  app:"), compose.indexOf("  app_staging:"));
    const stagingBlock = compose.slice(
      compose.indexOf("  app_staging:"),
      compose.indexOf("  app_candidate:"),
    );
    const candidateBlock = compose.slice(
      compose.indexOf("  app_candidate:"),
      compose.lastIndexOf("\nvolumes:"),
    );

    expect(appBlock).toContain("- uploads-data:/app/uploads");
    expect(appBlock).not.toContain("uploads-staging-data");
    expect(candidateBlock).toContain("- uploads-data:/app/uploads");
    expect(candidateBlock).not.toContain("uploads-staging-data");
    expect(candidateBlock).toContain('KORRELO_DEPLOY_ENV: "candidate"');
    expect(stagingBlock).toContain("- uploads-staging-data:/app/uploads");
    expect(stagingBlock).not.toContain("- uploads-data:/app/uploads");
    expect(compose).toContain("  uploads-data:\n");
    expect(compose).toContain("  uploads-staging-data:\n");
  });

  it("o arquivo de ambiente fica FORA do diretório do projeto", () => {
    const compose = builder.build(baseConfig(), "Node.js");
    expect(compose).toContain("- /tmp/secrets/app-1234abcd/.env.korrelo");
  });

  it("staging tem limite de memória próprio (menor que o de produção)", () => {
    const compose = builder.build(baseConfig(), "Node.js");
    expect(compose).toContain("mem_limit: 700m");
    expect(compose).toContain("mem_limit: 300m");
  });

  it("passa os build args do modo de baixa memória no bloco build", () => {
    const compose = builder.build(
      baseConfig({
        buildFingerprint: "fingerprint-1",
        buildResources: {
          memoryMb: 1024,
          cpuPercent: 60,
          profileName: "auto",
          lowMemory: true,
          nodeHeapMb: 576,
          nodeOptions: "--max-old-space-size=576 --max-semi-space-size=2 --v8-pool-size=1",
        },
      }),
      "Node.js",
    );
    expect(compose).toContain('KORRELO_BUILD_LOW_MEMORY: "1"');
    expect(compose).toContain(
      'KORRELO_BUILD_NODE_OPTIONS: "--max-old-space-size=576 --max-semi-space-size=2 --v8-pool-size=1"',
    );
    expect(compose).toContain("build:");

    const standard = builder.build(baseConfig(), "Node.js");
    expect(standard).not.toContain("KORRELO_BUILD_LOW_MEMORY");
  });

  it("sem healthcheck configurado, o compose não ganha healthcheck", () => {
    const compose = builder.build(baseConfig(), "Node.js");
    expect(compose).not.toContain("healthcheck:");
  });

  it("healthcheck configurado aparece com start_period (não reinicia app lento)", () => {
    const compose = builder.build(
      baseConfig({
        healthcheck: {
          enabled: true,
          path: "/healthz",
          intervalSeconds: 30,
          timeoutSeconds: 5,
          retries: 3,
          startPeriodSeconds: 120,
        },
      }),
      "Node.js",
    );

    expect(compose).toContain("healthcheck:");
    expect(compose).toContain("interval: 30s");
    expect(compose).toContain("timeout: 5s");
    expect(compose).toContain("retries: 3");
    expect(compose).toContain("start_period: 120s");
    expect(compose).toContain("/healthz");
  });

  it("memswap_limit só é emitido quando configurado (default: comportamento atual)", () => {
    const without = builder.build(baseConfig(), "Node.js");
    expect(without).not.toContain("memswap_limit");

    const with_ = builder.build(baseConfig({ memswapLimitMb: 700 }), "Node.js");
    expect(with_).toContain("memswap_limit: 700m");
  });

  it("o heap do Node fica dentro do limite do container", () => {
    const compose = builder.build(baseConfig(), "Node.js");
    // 700 * 0.7 = 490
    expect(compose).toContain('NODE_OPTIONS: "--max-old-space-size=490"');
  });

  it("app e app_staging usam o mesmo contexto de build e a mesma referência de imagem", () => {
    const compose = builder.build(baseConfig(), "Node.js");
    const appBlock = compose.slice(compose.indexOf("  app:"), compose.indexOf("  app_staging:"));
    const stagingBlock = compose.slice(compose.indexOf("  app_staging:"));

    for (const block of [appBlock, stagingBlock]) {
      expect(block).toContain("    build: .");
      expect(block).toContain(
        "image: korrelo-app-1234abcd:${KORRELO_IMAGE_TAG:?KORRELO_IMAGE_TAG obrigatoria (definida pelo Korrelo)}",
      );
    }
  });

  it("projeto normal mantém korrelo-shared e não recebe limites de CPU/PIDs", () => {
    const compose = builder.build(baseConfig(), "Node.js");

    expect(compose).toContain("      - korrelo-shared");
    expect(compose).toContain("  korrelo-shared:\n    external: true");
    expect(compose).not.toContain("cpus:");
    expect(compose).not.toContain("pids_limit:");
  });

  it("projeto isolado usa somente a rede default e recebe CPU/PIDs explícitos", () => {
    const compose = builder.build(
      baseConfig({
        isolation: { enabled: true, cpus: 0.25, pidsLimit: 64 },
        healthcheck: {
          enabled: true,
          path: "/healthz",
          intervalSeconds: 10,
          timeoutSeconds: 2,
          retries: 3,
          startPeriodSeconds: 5,
        },
      }),
      "Node.js",
    );

    expect(compose).not.toContain("korrelo-shared");
    expect(compose).toContain("    networks:\n      - default");
    expect(compose).toContain("cpus: 0.25");
    expect(compose).toContain("pids_limit: 64");
    expect(compose.match(/cpus: 0\.25/g)).toHaveLength(2);
    expect(compose.match(/pids_limit: 64/g)).toHaveLength(2);
    expect(compose).toContain("127.0.0.1:3100:3000");
    expect(compose).toContain("127.0.0.1:3101:3000");
    expect(compose).toContain("healthcheck:");
  });

  it("projeto isolado não declara nem referencia a rede compartilhada", () => {
    const compose = builder.build(
      baseConfig({ isolation: { enabled: true, cpus: 0.25, pidsLimit: 64 } }),
      "Node.js",
    );

    expect(compose).not.toContain("external: true");
    expect(compose).not.toContain("korrelo-shared");
  });

  it("cada slot recebe seu papel explícito em KORRELO_DEPLOY_ENV", () => {
    const compose = builder.build(
      baseConfig({
        candidate: { containerName: "korrelo-app-1234abcd-candidate", hostPort: 3102 },
      }),
      "Node.js",
    );
    const appBlock = compose.slice(compose.indexOf("  app:"), compose.indexOf("  app_staging:"));
    const stagingBlock = compose.slice(
      compose.indexOf("  app_staging:"),
      compose.indexOf("  app_candidate:"),
    );
    const candidateBlock = compose.slice(
      compose.indexOf("  app_candidate:"),
      compose.lastIndexOf("\nvolumes:"),
    );

    expect(appBlock).toContain('KORRELO_DEPLOY_ENV: "production"');
    expect(stagingBlock).toContain('KORRELO_DEPLOY_ENV: "staging"');
    expect(candidateBlock).toContain('KORRELO_DEPLOY_ENV: "candidate"');
  });

  it("env_file exclusivo do staging só entra no app_staging", () => {
    const compose = builder.build(
      baseConfig({ stagingEnvFilePath: "/tmp/secrets/app-1234abcd/.env.korrelo.staging" }),
      "Node.js",
    );
    const appBlock = compose.slice(compose.indexOf("  app:"), compose.indexOf("  app_staging:"));
    const stagingBlock = compose.slice(compose.indexOf("  app_staging:"));

    expect(appBlock).not.toContain(".env.korrelo.staging");
    expect(stagingBlock).toContain("- /tmp/secrets/app-1234abcd/.env.korrelo.staging");
    // O arquivo comum continua valendo para os dois.
    expect(stagingBlock).toContain("- /tmp/secrets/app-1234abcd/.env.korrelo");
  });

  it("sem env extra, o staging usa apenas o arquivo comum", () => {
    const compose = builder.build(baseConfig(), "Node.js");
    const stagingBlock = compose.slice(compose.indexOf("  app_staging:"));

    expect(stagingBlock).not.toContain(".env.korrelo.staging");
  });

  it("a imagem recebe labels de projeto/commit/fingerprint para reuso seguro", () => {
    const compose = builder.build(
      baseConfig({ buildFingerprint: "f".repeat(64) }),
      "Node.js",
    );
    expect(compose).toContain("    build:");
    expect(compose).toContain("      context: .");
    expect(compose).toContain('        korrelo.projectId: "1234abcd-0000-0000-0000-000000000000"');
    expect(compose).toContain('        korrelo.commitSha: "abc123def4567890"');
    expect(compose).toContain(`        korrelo.buildFingerprint: "${"f".repeat(64)}"`);
    expect(compose.match(/korrelo\.buildFingerprint/g)).toHaveLength(2);
  });

  it("slot candidato blue-green usa mesma imagem/limites de produção, porta alternativa e sem env de staging", () => {
    const compose = builder.build(
      baseConfig({
        candidate: { containerName: "korrelo-app-1234abcd-candidate", hostPort: 3102 },
        buildFingerprint: "f".repeat(64),
      }),
      "Node.js",
    );
    expect(compose).toContain("  app_candidate:");
    const candidateBlock = compose.slice(compose.indexOf("  app_candidate:"));
    expect(candidateBlock).toContain("container_name: korrelo-app-1234abcd-candidate");
    expect(candidateBlock).toContain('127.0.0.1:3102:3000');
    expect(candidateBlock).toContain('restart: "no"');
    expect(candidateBlock).toContain('korrelo.ephemeral: "true"');
    expect(candidateBlock).toContain("mem_limit: 700m");
    // Candidato NÃO é staging, mas tem papel próprio para não rodar rotinas de background.
    expect(candidateBlock).toContain('KORRELO_DEPLOY_ENV: "candidate"');
    expect(candidateBlock).not.toContain('KORRELO_DEPLOY_ENV: "staging"');
    expect(candidateBlock).not.toContain("app_staging");
  });
});
