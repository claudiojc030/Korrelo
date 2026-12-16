import { NODE_BASE_IMAGE, NodeDockerfileGenerator } from "./node-dockerfile-generator";

/**
 * A imagem base dos projetos Node precisa estar na linha corrigida do
 * ciclo de outubro/2026 (CVE-2026-111497). Trocar isto NÃO reconstrói
 * containers existentes: só vale no próximo deploy.
 */
describe("NodeDockerfileGenerator (imagem base)", () => {
  const stack = {
    language: "Node.js",
    framework: "Next.js",
    packageManager: "npm",
    buildCommand: "npm run build",
    startCommand: "npm run start",
    recommendedPort: 3000,
    confidence: "high",
    detectedAt: new Date().toISOString(),
  } as any;

  it("usa a imagem corrigida da linha 22", () => {
    expect(NODE_BASE_IMAGE).toBe("node:22.23.4-alpine");

    const { dockerfile } = new NodeDockerfileGenerator().generate(stack);

    expect(dockerfile).toContain(`FROM ${NODE_BASE_IMAGE} AS deps`);
    expect(dockerfile).toContain(`FROM ${NODE_BASE_IMAGE} AS builder`);
    expect(dockerfile).toContain(`FROM ${NODE_BASE_IMAGE} AS runner`);
    expect(dockerfile).not.toContain("node:20");
  });

  it("mantém o build de baixa memória opcional no Dockerfile", () => {
    const generator = new NodeDockerfileGenerator();
    const standard = generator.generate(stack, { buildMemoryMb: 700 }).dockerfile;
    expect(standard).toContain('ENV NODE_OPTIONS="--max-old-space-size=700"');
    expect(standard).not.toContain("KORRELO_BUILD_LOW_MEMORY");

    const lowMemory = generator.generate(stack, {
      buildMemoryMb: 576,
      lowMemory: true,
      nodeOptions: "--max-old-space-size=576 --max-semi-space-size=2 --v8-pool-size=1",
    }).dockerfile;
    expect(lowMemory).toContain("ARG KORRELO_BUILD_LOW_MEMORY=1");
    expect(lowMemory).toContain(
      'ARG KORRELO_BUILD_NODE_OPTIONS="--max-old-space-size=576 --max-semi-space-size=2 --v8-pool-size=1"',
    );
    expect(lowMemory).toContain('ENV NODE_OPTIONS="${KORRELO_BUILD_NODE_OPTIONS}"');
    expect(lowMemory).toContain('ENV KORRELO_BUILD_LOW_MEMORY="${KORRELO_BUILD_LOW_MEMORY}"');
    expect(lowMemory).toContain("RUN npm run build");
  });

  it("mantém o build reprodutível e a imagem final sem devDependencies", () => {
    const { dockerfile } = new NodeDockerfileGenerator().generate(stack, { buildMemoryMb: 700 });

    expect(dockerfile).toContain("npm ci");
    expect(dockerfile).toContain("npm prune --omit=dev");
    expect(dockerfile).toContain("--max-old-space-size=700");
    expect(dockerfile).toContain("NEXT_TELEMETRY_DISABLED=1");
    expect(dockerfile).toContain("ENV CI=1");
    expect(dockerfile).toContain("EXPOSE 3000");
  });
});
