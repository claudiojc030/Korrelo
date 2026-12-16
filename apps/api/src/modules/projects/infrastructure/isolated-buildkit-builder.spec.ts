import {
  IsolatedBuildKitBuilder,
  buildkitdConfigToml,
  buildxCreateArgs,
  buildxRemoveArgs,
  builderContainerName,
  readIsolatedBuildConfig,
  type BuilderCommandRunner,
} from "./isolated-buildkit-builder";

const MEMORY_MB = 1536;
const CPU_PERCENT = 80;
const CONTAINER = builderContainerName(`korrelo-buildkit-v3-${MEMORY_MB}m-${CPU_PERCENT}p-1j`);

class FakeDocker implements BuilderCommandRunner {
  readonly calls: string[][] = [];
  builderExists = false;
  limitsCorrect = true;
  inspectMemoryMb = MEMORY_MB;
  inspectCpuPercent = CPU_PERCENT;
  removeBuilderFails = false;
  builderContainerLingers = false;
  builderContainers: string[] | null = null;
  failBuildxVersion = false;
  private removed = false;

  async run(
    _command: string,
    args: string[],
    _options: { timeoutMs: number },
  ): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
    this.calls.push(args);
    const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "", timedOut: false });
    const fail = (stderr = "falha simulada") => ({ exitCode: 1, stdout: "", stderr, timedOut: false });

    if (args[0] === "buildx" && args[1] === "version") {
      return this.failBuildxVersion ? fail("buildx ausente") : ok("github.com/docker/buildx v0.39.1");
    }
    if (args[0] === "compose" && args[1] === "version") {
      return ok("Docker Compose version v2.0.0");
    }
    if (args[0] === "version") {
      return ok("29.0.0");
    }
    if (args[0] === "buildx" && args[1] === "prune") {
      return ok("pruned cache");
    }
    if (args[0] === "buildx" && args[1] === "inspect" && args[2] === "--bootstrap") {
      return ok();
    }
    if (args[0] === "buildx" && args[1] === "inspect") {
      return this.builderExists ? ok() : fail("no builder");
    }
    if (args[0] === "buildx" && args[1] === "create") {
      this.builderExists = true;
      this.removed = false;
      return ok();
    }
    if (args[0] === "buildx" && args[1] === "rm") {
      if (this.removeBuilderFails) return fail("rm falhou");
      this.builderExists = false;
      this.removed = true;
      return ok();
    }
    if (args[0] === "inspect" && args[1] === "--format") {
      const memory = this.limitsCorrect ? this.inspectMemoryMb * 1024 * 1024 : 1;
      const quota = this.limitsCorrect ? this.inspectCpuPercent * 1000 : 80000;
      return ok(`${memory}|${memory}|${quota}|100000|no|0|${this.limitsCorrect ? 256 : 1}|true`);
    }
    if (args[0] === "update") {
      return ok();
    }
    if (args[0] === "ps") {
      if (this.builderContainers !== null && args.includes("--filter")) {
        return ok(this.builderContainers.join("\n"));
      }
      if (this.builderContainerLingers && !this.removed) return ok("builder-container-id\n");
      return ok(this.removed ? "" : "builder-container-id\n");
    }
    if (args[0] === "rm" && args[1] === "-f") {
      this.removed = true;
      return ok();
    }
    return fail(`comando inesperado: ${args.join(" ")}`);
  }
}

function builderWith(fake: FakeDocker): IsolatedBuildKitBuilder {
  const builder = new IsolatedBuildKitBuilder();
  builder.setCommandRunner(fake);
  return builder;
}

describe("IsolatedBuildKitBuilder", () => {
  beforeEach(() => {
    process.env.KORRELO_BUILDKIT_MEMORY_MB = String(MEMORY_MB);
    process.env.KORRELO_BUILDKIT_CPU_PERCENT = String(CPU_PERCENT);
    process.env.KORRELO_BUILDKIT_MAX_PARALLELISM = "1";
    process.env.KORRELO_BUILDKIT_CPUSET = "0";
    delete process.env.KORRELO_ISOLATED_BUILD;
  });

  afterEach(() => {
    delete process.env.KORRELO_BUILDKIT_MEMORY_MB;
    delete process.env.KORRELO_BUILDKIT_CPU_PERCENT;
    delete process.env.KORRELO_BUILDKIT_MAX_PARALLELISM;
    delete process.env.KORRELO_BUILDKIT_CPUSET;
    delete process.env.KORRELO_ISOLATED_BUILD;
  });

  it("cria builder dedicado com memória, CPU, cpuset, restrição de restart e paralelismo 1", async () => {
    const fake = new FakeDocker();
    const context = await builderWith(fake).ensure();

    const create = fake.calls.find((args) => args[0] === "buildx" && args[1] === "create");
    expect(create).toBeDefined();
    expect(create).toEqual(
      expect.arrayContaining(["--driver", "docker-container", "--buildkitd-config", expect.any(String)]),
    );
    expect(create).not.toContain("--config");
    const configIndex = create!.indexOf("--buildkitd-config");
    expect(create![configIndex + 1]).toContain(".buildkitd.toml");
    const opts = create![create!.indexOf("--driver-opt") + 1];
    expect(opts).toContain(`memory=${MEMORY_MB}m`);
    expect(opts).toContain(`memory-swap=${MEMORY_MB}m`);
    expect(opts).toContain("cpu-quota=80000");
    expect(opts).toContain("cpu-shares=256");
    expect(opts).toContain("default-load=true");
    expect(opts).toContain("restart-policy=no");
    expect(opts).toContain("cpuset-cpus=0");
    expect(fake.calls.some((args) => args[0] === "update" && args.includes("--pids-limit"))).toBe(true);
    expect(context.env.BUILDX_BUILDER).toContain("korrelo-buildkit-v3-");
    expect(context.limits.maxParallelism).toBe(1);
  });

  it("reutiliza builder já criado sem recriar", async () => {
    const fake = new FakeDocker();
    fake.builderExists = true;
    await builderWith(fake).ensure();
    expect(fake.calls.filter((args) => args[0] === "buildx" && args[1] === "create")).toHaveLength(0);
  });

  it("recria builder removido externamente e invalida o cache de ensure", async () => {
    const fake = new FakeDocker();
    const builder = builderWith(fake);
    await builder.ensure();
    fake.builderExists = false;

    await builder.ensure();

    expect(fake.calls.filter((args) => args[0] === "buildx" && args[1] === "create")).toHaveLength(2);
  });

  it("remove builder antigo do outro perfil sem tocar em imagens/containers", async () => {
    delete process.env.KORRELO_BUILDKIT_MEMORY_MB;
    process.env.KORRELO_BUILD_PROFILE = "extended";
    process.env.KORRELO_BUILD_EXTENDED_AUTHORIZED = "1";
    try {
      const fake = new FakeDocker();
      fake.inspectMemoryMb = 1280;
      fake.builderContainers = [
        "buildx_buildkit_korrelo-buildkit-v3-1024m-60p-1j0",
        "buildx_buildkit_korrelo-buildkit-v3-1280m-60p-1j0",
      ];
      await builderWith(fake).ensure();

      expect(
        fake.calls.some(
          (args) =>
            args[0] === "buildx" &&
            args[1] === "rm" &&
            args.includes("korrelo-buildkit-v3-1024m-60p-1j"),
        ),
      ).toBe(true);
      expect(fake.calls.some((args) => args[0] === "system" || args[0] === "image")).toBe(false);
      expect(fake.calls.some((args) => args[0] === "restart")).toBe(false);
    } finally {
      delete process.env.KORRELO_BUILD_PROFILE;
      delete process.env.KORRELO_BUILD_EXTENDED_AUTHORIZED;
      process.env.KORRELO_BUILDKIT_MEMORY_MB = String(MEMORY_MB);
    }
  });

  it("recria builder antigo quando o cgroup real não comprova os limites", async () => {
    const fake = new FakeDocker();
    fake.builderExists = true;
    fake.limitsCorrect = false;
    const builder = builderWith(fake);

    await expect(builder.ensure()).rejects.toThrow(/NÃO comprovou os limites/);
    expect(fake.calls.some((args) => args[0] === "buildx" && args[1] === "rm")).toBe(true);
    expect(fake.calls.filter((args) => args[0] === "buildx" && args[1] === "create")).toHaveLength(1);
  });

  it("falha fechado quando o build isolado é desligado explicitamente", async () => {
    process.env.KORRELO_ISOLATED_BUILD = "off";
    await expect(builderWith(new FakeDocker()).ensure()).rejects.toThrow(/DESLIGADO/);
  });

  it("falha fechado quando Buildx/Compose/Docker não estão compatíveis", async () => {
    const fake = new FakeDocker();
    fake.failBuildxVersion = true;
    await expect(builderWith(fake).ensure()).rejects.toThrow(/Docker Buildx indisponível/);
    expect(fake.calls.some((args) => args[0] === "buildx" && args[1] === "create")).toBe(false);
  });

  it("GC do builder usa teto de cache e nunca prune de imagens", async () => {
    const fake = new FakeDocker();
    fake.builderExists = true;
    const result = await builderWith(fake).pruneCache();
    const prune = fake.calls.find((args) => args[0] === "buildx" && args[1] === "prune");
    expect(result.ok).toBe(true);
    expect(prune).toEqual(
      expect.arrayContaining(["--max-used-space", "2GB", "--builder"]),
    );
    expect(fake.calls.some((args) => args[0] === "image" || args[0] === "system")).toBe(false);
  });

  it("cancelamento remove apenas o builder e comprova que ele sumiu", async () => {
    const fake = new FakeDocker();
    fake.builderExists = true;
    const result = await builderWith(fake).cancel("teste");

    expect(result.cancelled).toBe(true);
    expect(result.verified).toBe(true);
    expect(fake.calls.some((args) => args[0] === "buildx" && args[1] === "rm")).toBe(true);
    expect(fake.calls.some((args) => args[0] === "restart")).toBe(false);
    expect(fake.calls.some((args) => args[0] === "compose")).toBe(false);
    expect(fake.calls.some((args) => args.includes("--rmi"))).toBe(false);
  });

  it("cancelamento usa fallback restrito ao container do builder", async () => {
    const fake = new FakeDocker();
    fake.builderExists = true;
    fake.removeBuilderFails = true;
    fake.builderContainerLingers = true;

    const result = await builderWith(fake).cancel("teste");

    expect(result.verified).toBe(true);
    expect(fake.calls.some((args) => args[0] === "rm" && args[1] === "-f")).toBe(true);
    expect(fake.calls.every((args) => !args.includes("korrelo-mesatta"))).toBe(true);
  });

  it("gera config BuildKit com max-parallelism e nome determinístico", () => {
    const config = readIsolatedBuildConfig({
      KORRELO_BUILDKIT_MEMORY_MB: "1536",
      KORRELO_BUILDKIT_CPU_PERCENT: "80",
      KORRELO_BUILDKIT_MAX_PARALLELISM: "1",
    });
    expect(config.name).toBe("korrelo-buildkit-v3-1536m-80p-1j");
    expect(buildkitdConfigToml(1)).toContain("max-parallelism = 1");
    expect(buildxCreateArgs(config).join(" ")).toContain("memory=1536m");
    expect(buildxRemoveArgs(config.name).join(" ")).toContain("--keep-state");
    expect(CONTAINER).toContain(config.name);
  });

  it("default de memória é 1024 MB (economia) e perfil ampliado exige autorização", () => {
    const config = readIsolatedBuildConfig({});
    expect(config.memoryMb).toBe(1024);
    expect(config.pidsLimit).toBe(256);
    expect(config.cpusetCpus).toBeNull();
    expect(buildxCreateArgs(config).join(" ")).not.toContain("cpuset-cpus");

    expect(() =>
      readIsolatedBuildConfig({ KORRELO_BUILD_PROFILE: "extended" }),
    ).toThrow(/autorização explícita/i);

    const extended = readIsolatedBuildConfig({
      KORRELO_BUILD_PROFILE: "extended",
      KORRELO_BUILD_EXTENDED_AUTHORIZED: "1",
    });
    expect(extended.memoryMb).toBe(1280);
    expect(extended.cpuPercent).toBe(60);
  });

  it("plano automático pode usar memória e mais de um núcleo sem afetar o teto legado de 95%", async () => {
    const legacy = readIsolatedBuildConfig({
      KORRELO_BUILDKIT_MEMORY_MB: "1024",
      KORRELO_BUILDKIT_CPU_PERCENT: "200",
    });
    expect(legacy.cpuPercent).toBe(95);
    expect(legacy.name).toContain("1024m-95p");

    const fake = new FakeDocker();
    fake.inspectMemoryMb = 5376;
    fake.inspectCpuPercent = 200;
    const context = await builderWith(fake).ensure({
      memoryMb: 5376,
      cpuPercent: 200,
      profileName: "auto",
      legacyOverride: false,
    });
    const create = fake.calls.find((args) => args[0] === "buildx" && args[1] === "create");
    expect(create).toBeDefined();
    const opts = create![create!.indexOf("--driver-opt") + 1];
    expect(opts).toContain("memory=5376m");
    expect(opts).toContain("memory-swap=5376m");
    expect(opts).toContain("cpu-quota=200000");
    expect(context.builderName).toContain("5376m-200p");
    expect(context.profileName).toBe("auto");
    expect(context.limits.memoryMb).toBe(5376);
    expect(context.limits.cpuPercent).toBe(200);
  });
});
