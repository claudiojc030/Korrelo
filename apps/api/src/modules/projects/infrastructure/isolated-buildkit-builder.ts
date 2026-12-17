import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runCommand } from "../../../infrastructure/command-runner";
import type { BuildArtifactPruneOutcome } from "../domain/container-orchestrator";
import { BuildCgroupReader, type BuildCgroupSample } from "./build-cgroup";
import { resolveBuildProfile, type BuildProfileName } from "../domain/build-profile";

/**
 * BUILDER BUILDKIT ISOLADO (Smart Deploy V3).
 *
 * O build de projetos não pode rodar no builder padrão do daemon que hospeda
 * Mesatta/Mongo/Evolution. Aqui criamos um builder `docker-container` dedicado,
 * com cgroup próprio de memória/CPU, limite de paralelismo e sem restart
 * automático. O Docker daemon de produção NÃO é reiniciado nem reconfigurado.
 *
 * Cancelamento é restrito ao container do builder (`docker buildx rm`), nunca
 * ao daemon, aos containers de produção, volumes ou bancos.
 */

const DEFAULT_BUILDER_CPU_PERCENT = 70;
const DEFAULT_BUILDER_CPUSET = "";
const BUILDER_CPU_PERIOD = 100_000;
const BUILDX_TIMEOUT_MS = 120_000;
const BUILDX_CANCEL_TIMEOUT_MS = 60_000;
const BUILDX_INSPECT_TIMEOUT_MS = 20_000;

export interface IsolatedBuildConfig {
  name: string;
  memoryMb: number;
  cpuPercent: number;
  cpusetCpus: string | null;
  maxParallelism: number;
  pidsLimit: number;
  profileName: BuildProfileName;
  legacyOverride: boolean;
  cacheMax: string;
  configPath: string;
}

export interface IsolatedBuildLimitsOverride {
  memoryMb?: number;
  cpuPercent?: number;
  profileName?: BuildProfileName;
  legacyOverride?: boolean;
}

export interface IsolatedBuildContext {
  builderName: string;
  profileName: BuildProfileName;
  legacyOverride: boolean;
  env: NodeJS.ProcessEnv;
  limits: {
    memoryMb: number;
    cpuPercent: number;
    cpusetCpus: string | null;
    maxParallelism: number;
    pidsLimit: number;
  };
}

export interface BuildCancelResult {
  cancelled: boolean;
  reason: string;
  verified: boolean;
  detail: string;
}

function envIntFrom(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function readIsolatedBuildConfig(
  env: NodeJS.ProcessEnv = process.env,
  override?: IsolatedBuildLimitsOverride | null,
): IsolatedBuildConfig {
  const profile = resolveBuildProfile(env);
  const overrideMemory =
    typeof override?.memoryMb === "number" && Number.isFinite(override.memoryMb) && override.memoryMb > 0
      ? Math.round(override.memoryMb)
      : null;
  const memoryMb = overrideMemory ?? profile.memoryMb;
  // Compatibilidade: sem override (perfis explícitos/legados), mantém o teto
  // histórico de 95% de UM núcleo. Só o plano automático dimensionado pode
  // usar mais de um núcleo (até 800% = 8 núcleos).
  const legacyCpuPercent = Math.min(
    95,
    Math.max(
      10,
      envIntFrom(env, "KORRELO_BUILDKIT_CPU_PERCENT", profile.cpuPercent ?? DEFAULT_BUILDER_CPU_PERCENT),
    ),
  );
  const overrideCpuPercent =
    typeof override?.cpuPercent === "number" &&
    Number.isFinite(override.cpuPercent) &&
    override.cpuPercent > 0
      ? Math.min(800, Math.max(10, Math.round(override.cpuPercent)))
      : null;
  const effectiveCpuPercent = overrideCpuPercent ?? legacyCpuPercent;
  const maxParallelism = Math.max(1, envIntFrom(env, "KORRELO_BUILDKIT_MAX_PARALLELISM", 1));
  const pidsLimit = Math.max(32, envIntFrom(env, "KORRELO_BUILDKIT_PIDS_LIMIT", 256));
  const cacheMax = (env.KORRELO_BUILDKIT_CACHE_MAX ?? "2GB").trim() || "2GB";
  const cpuset = (env.KORRELO_BUILDKIT_CPUSET ?? DEFAULT_BUILDER_CPUSET).trim();
  const name =
    env.KORRELO_BUILDKIT_BUILDER?.trim() ||
    `korrelo-buildkit-v3-${memoryMb}m-${effectiveCpuPercent}p-${maxParallelism}j`;
  const stateDir = env.KORRELO_BUILD_STATE_DIR?.trim() || path.join(os.tmpdir(), "korrelo-build");
  return {
    name,
    memoryMb,
    cpuPercent: effectiveCpuPercent,
    cpusetCpus: cpuset.length > 0 ? cpuset : null,
    maxParallelism,
    pidsLimit,
    profileName: override?.profileName ?? profile.name,
    legacyOverride:
      override?.legacyOverride !== undefined
        ? override.legacyOverride
        : profile.legacyOverride === true && !env.KORRELO_BUILD_PROFILE,
    cacheMax,
    configPath: path.join(stateDir, `${name}.buildkitd.toml`),
  };
}

export function computeBuildHeapMb(
  builderMemoryMb: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  // O heap do Node é apenas parte do build: webpack/Next, source maps, cache e
  // buffers do sistema também vivem no cgroup. 75% deixa margem para isso sem
  // usar o orçamento de staging como teto (erro antigo do gerador).
  const raw = Number.parseFloat(env.KORRELO_BUILD_HEAP_RATIO ?? "");
  const ratio = Number.isFinite(raw) && raw > 0 ? Math.min(0.9, Math.max(0.5, raw)) : 0.75;
  return Math.max(512, Math.min(builderMemoryMb, Math.floor(builderMemoryMb * ratio)));
}

/**
 * Requisito de MemAvailable para a fase de build.
 *
 * É o limite REAL do builder + recursos auxiliares (dockerd/containerd, page
 * cache da exportação/load), nunca um valor fixo independente da configuração.
 * O preflight ainda soma a margem de segurança por cima.
 */
export function readBuildMemoryRequirementMb(
  env: NodeJS.ProcessEnv = process.env,
  override?: IsolatedBuildLimitsOverride | null,
): number {
  const config = readIsolatedBuildConfig(env, override);
  const auxiliaryMb = envIntFrom(env, "KORRELO_BUILD_AUX_MEMORY_MB", 256);
  const explicit = envIntFrom(env, "KORRELO_BUILD_MEMORY_REQUIREMENT_MB", 0);
  return Math.max(config.memoryMb + auxiliaryMb, explicit);
}

export function buildkitdConfigToml(maxParallelism: number): string {
  return [
    "# Gerado pelo Korrelo. Build em VPS pequena: UM passo por vez.",
    "[worker.oci]",
    `  max-parallelism = ${maxParallelism}`,
    "",
  ].join("\n");
}

export function buildxCreateArgs(config: IsolatedBuildConfig): string[] {
  const quota = Math.round((config.cpuPercent / 100) * BUILDER_CPU_PERIOD);
  const driverOpts = [
    `memory=${config.memoryMb}m`,
    // Mesmo valor de memory+swap: swap efetivo ZERO no builder.
    `memory-swap=${config.memoryMb}m`,
    `cpu-quota=${quota}`,
    `cpu-period=${BUILDER_CPU_PERIOD}`,
    // CPU shares baixos: produção tem prioridade relativa quando disputa CPU.
    "cpu-shares=256",
    "default-load=true",
    "restart-policy=no",
  ];
  if (config.cpusetCpus) driverOpts.push(`cpuset-cpus=${config.cpusetCpus}`);
  return [
    "buildx",
    "create",
    "--name",
    config.name,
    "--driver",
    "docker-container",
    "--buildkitd-config",
    config.configPath,
    "--driver-opt",
    driverOpts.join(","),
  ];
}

export function buildxRemoveArgs(name: string, keepState = true): string[] {
  return ["buildx", "rm", "--force", ...(keepState ? ["--keep-state"] : []), name];
}

export function builderContainerName(name: string): string {
  return `buildx_buildkit_${name}0`;
}

export interface BuilderCommandRunner {
  run(
    command: string,
    args: string[],
    options: { timeoutMs: number },
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>;
}

const defaultRunner: BuilderCommandRunner = {
  run: (command, args, options) => runCommand(command, args, options),
};

@Injectable()
export class IsolatedBuildKitBuilder implements OnModuleInit {
  private readonly logger = new Logger(IsolatedBuildKitBuilder.name);
  private ensured: IsolatedBuildContext | null = null;
  private activeConfig: IsolatedBuildConfig | null = null;
  private commands: BuilderCommandRunner;
  private cgroupReader: BuildCgroupReader | null = null;
  private cgroupReaderName: string | null = null;

  constructor() {
    this.commands = defaultRunner;
  }

  /**
   * Após restart inesperado do Core, o container do builder pode ter ficado
   * para trás (junto com processos de build). Remove SOMENTE o builder; cache
   * é preservado via --keep-state. Jobs running viram interrupted no worker.
   */
  async onModuleInit(): Promise<void> {
    if (process.env.NODE_ENV === "test" || process.env.JEST_WORKER_ID) return;
    try {
      await this.cancel("limpeza de builder órfão no startup");
    } catch (error) {
      this.logger.warn(
        `[build] limpeza de startup do builder não pôde ser concluída: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** Injeção usada apenas nos testes unitários. */
  setCommandRunner(runner: BuilderCommandRunner): void {
    this.commands = runner;
    this.ensured = null;
  }

  get config(): IsolatedBuildConfig {
    return this.activeConfig ?? readIsolatedBuildConfig();
  }

  /**
   * Leitor somente-leitura do cgroup do container do builder. O caminho é
   * resolvido em tempo de execução (o builder pode ser recriado).
   */
  createCgroupReader(override?: IsolatedBuildLimitsOverride | null): BuildCgroupReader {
    const config = override ? readIsolatedBuildConfig(process.env, override) : this.config;
    if (!this.cgroupReader || this.cgroupReaderName !== config.name) {
      this.cgroupReaderName = config.name;
      this.cgroupReader = new BuildCgroupReader({
        containerName: builderContainerName(config.name),
      });
    }
    return this.cgroupReader;
  }

  async sampleCgroup(): Promise<BuildCgroupSample> {
    return this.createCgroupReader().sample();
  }

  private async cachedBuilderIsValid(
    context: IsolatedBuildContext,
    config: IsolatedBuildConfig,
  ): Promise<boolean> {
    if (context.builderName !== config.name) return false;
    if (context.limits.memoryMb !== config.memoryMb) return false;
    if (context.limits.cpuPercent !== config.cpuPercent) return false;
    if (context.limits.maxParallelism !== config.maxParallelism) return false;
    if (context.limits.pidsLimit !== config.pidsLimit) return false;
    if (!(await this.inspectBuilder(config.name))) return false;
    return (await this.verifyBuilderLimits(config)).ok;
  }

  /**
   * Garante que o builder dedicado existe e que os limites REAIS estão no
   * container. Se algo não puder ser comprovado, falha fechado: o build não
   * pode cair no builder padrão do daemon de produção.
   */
  async ensure(override?: IsolatedBuildLimitsOverride | null): Promise<IsolatedBuildContext> {
    if ((process.env.KORRELO_ISOLATED_BUILD ?? "").trim().toLowerCase() === "off") {
      throw new Error(
        "Build isolado está DESLIGADO por KORRELO_ISOLATED_BUILD=off. " +
          "Builds de projeto ficam bloqueados para não derrubar a VPS.",
      );
    }

    const config = readIsolatedBuildConfig(process.env, override);
    this.activeConfig = config;
    if (this.ensured) {
      if (await this.cachedBuilderIsValid(this.ensured, config)) {
        return this.ensured;
      }
      this.ensured = null;
    }

    await this.assertCompatibleEnvironment();
    await fs.mkdir(path.dirname(config.configPath), { recursive: true });
    await fs.writeFile(config.configPath, buildkitdConfigToml(config.maxParallelism), {
      encoding: "utf-8",
      mode: 0o600,
    });

    const exists = await this.inspectBuilder(config.name);
    if (!exists) {
      const created = await this.exec(buildxCreateArgs(config), BUILDX_TIMEOUT_MS);
      if (created.exitCode !== 0) {
        throw new Error(
          `Não foi possível criar o builder isolado "${config.name}": ${this.errorText(created)}`,
        );
      }
      const boot = await this.exec(["buildx", "inspect", "--bootstrap", config.name], BUILDX_TIMEOUT_MS);
      if (boot.exitCode !== 0) {
        throw new Error(
          `Builder isolado "${config.name}" não iniciou: ${this.errorText(boot)}`,
        );
      }
      const pids = await this.applyPidsLimit(config);
      if (!pids.ok) {
        throw new Error(`Builder isolado sem pids.max comprovado: ${pids.detail}`);
      }
    }

    const verified = await this.verifyBuilderLimits(config);
    if (!verified.ok) {
      // Builder antigo/adulterado: recria UMA vez com os limites corretos.
      await this.exec(buildxRemoveArgs(config.name, true), BUILDX_CANCEL_TIMEOUT_MS);
      const recreated = await this.exec(buildxCreateArgs(config), BUILDX_TIMEOUT_MS);
      if (recreated.exitCode !== 0) {
        throw new Error(
          `Falha ao recriar builder isolado com limites comprovados: ${this.errorText(recreated)}`,
        );
      }
      const boot = await this.exec(["buildx", "inspect", "--bootstrap", config.name], BUILDX_TIMEOUT_MS);
      if (boot.exitCode !== 0) {
        throw new Error(`Builder isolado não reiniciou: ${this.errorText(boot)}`);
      }
      const pids = await this.applyPidsLimit(config);
      if (!pids.ok) {
        throw new Error(`Builder isolado recriado sem pids.max comprovado: ${pids.detail}`);
      }
      const rechecked = await this.verifyBuilderLimits(config);
      if (!rechecked.ok) {
        throw new Error(
          `Builder isolado NÃO comprovou os limites de segurança (${rechecked.detail}). ` +
            "Build bloqueado; o daemon de produção não foi tocado.",
        );
      }
    }

    const context: IsolatedBuildContext = {
      builderName: config.name,
      profileName: config.profileName,
      legacyOverride: config.legacyOverride,
      env: {
        BUILDX_BUILDER: config.name,
        KORRELO_ISOLATED_BUILD: "1",
      },
      limits: {
        memoryMb: config.memoryMb,
        cpuPercent: config.cpuPercent,
        cpusetCpus: config.cpusetCpus,
        maxParallelism: config.maxParallelism,
        pidsLimit: config.pidsLimit,
      },
    };
    this.ensured = context;
    await this.cleanupStaleKorreloBuilders(config);
    this.logger.log(
      `[build] builder isolado pronto: ${config.name} ` +
        `(profile=${config.profileName}${config.legacyOverride ? "/legacy" : ""}, mem=${config.memoryMb}MB, ` +
        `cpu=${config.cpuPercent}%, swap=0, parallel=${config.maxParallelism}, pids=${config.pidsLimit})`,
    );
    return context;
  }

  /**
   * Cancela SOMENTE o builder. `docker buildx rm --force` remove o container
   * do BuildKit, encerrando o trabalho pesado; o daemon, os containers de
   * produção, volumes e bancos não são tocados.
   */
  /**
   * Libera o container do builder (processos/buildkitd) mantendo o estado de
   * cache pelo volume nomeado (--keep-state). Nunca toca em produção.
   */
  async release(reason: string): Promise<BuildCancelResult> {
    return this.cancel(`liberacao: ${reason}`);
  }

  async cancel(reason: string): Promise<BuildCancelResult> {
    const config = this.activeConfig ?? this.config;
    const removed = await this.exec(buildxRemoveArgs(config.name, true), BUILDX_CANCEL_TIMEOUT_MS);
    this.ensured = null;

    // Fallback restrito: se o container do builder ainda existir, remove
    // apenas ELE. Nunca `docker restart`, `docker system prune` ou containers
    // de produção.
    let verified = removed.exitCode === 0;
    let detail = this.errorText(removed);
    const container = builderContainerName(config.name);
    const listed = await this.exec(
      ["ps", "-a", "--filter", `name=^${container}$`, "--format", "{{.ID}}"],
      BUILDX_INSPECT_TIMEOUT_MS,
    );
    if (listed.exitCode === 0 && listed.stdout.trim()) {
      const id = listed.stdout.trim().split(/\s+/)[0];
      const forced = await this.exec(["rm", "-f", id], BUILDX_CANCEL_TIMEOUT_MS);
      verified = forced.exitCode === 0;
      detail = this.errorText(forced);
      const after = await this.exec(
        ["ps", "-a", "--filter", `name=^${container}$`, "--format", "{{.ID}}"],
        BUILDX_INSPECT_TIMEOUT_MS,
      );
      verified = after.exitCode === 0 && !after.stdout.trim();
      if (!verified) {
        detail = `container do builder ainda existe após cancelamento (${container})`;
      }
    }

    this.logger.warn(
      `[build] builder isolado cancelado (${reason}); verificado=${verified}` +
        (detail ? `; detalhe=${detail}` : ""),
    );
    return { cancelled: removed.exitCode === 0 || verified, reason, verified, detail };
  }

  /**
   * Remove SOMENTE cache do builder dedicado, com teto explícito. Nunca toca
   * nas imagens de produção nem em volumes comerciais.
   */
  async pruneCache(): Promise<BuildArtifactPruneOutcome> {
    const config = this.activeConfig ?? this.config;
    let created = false;
    try {
      const exists = await this.inspectBuilder(config.name);
      if (!exists) {
        // O container do builder foi liberado entre etapas com --keep-state.
        // Recria apenas o builder isolado para alcancar o volume de cache e
        // aplica o teto; depois remove o container novamente.
        await this.ensure({
          memoryMb: config.memoryMb,
          cpuPercent: config.cpuPercent,
          profileName: config.profileName,
          legacyOverride: config.legacyOverride,
        });
        created = true;
      }
    } catch (error) {
      return {
        ok: false,
        output: null,
        error: `builder isolado nao pode ser aberto para prune de cache: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
    const result = await this.exec(
      [
        "buildx",
        "prune",
        "--builder",
        config.name,
        "--force",
        "--max-used-space",
        config.cacheMax,
        "--timeout",
        "60s",
      ],
      BUILDX_CANCEL_TIMEOUT_MS,
    );
    if (result.exitCode !== 0) {
      if (created) await this.release("fim do prune de cache com erro").catch(() => undefined);
      return {
        ok: false,
        output: this.errorText(result),
        error: this.errorText(result),
      };
    }
    if (created) await this.release("fim do prune de cache").catch(() => undefined);
    return {
      ok: true,
      output: (result.stdout || result.stderr || "").trim().slice(0, 500) || "cache do builder podado",
      error: null,
    };
  }

  private async assertCompatibleEnvironment(): Promise<void> {
    const checks: Array<{ label: string; args: string[] }> = [
      { label: "Docker Engine", args: ["version", "--format", "{{.Server.Version}}"] },
      { label: "Docker Buildx", args: ["buildx", "version"] },
      { label: "Docker Compose", args: ["compose", "version"] },
    ];
    for (const check of checks) {
      const result = await this.exec(check.args, BUILDX_INSPECT_TIMEOUT_MS);
      if (result.exitCode !== 0) {
        throw new Error(
          `${check.label} indisponível/incompatível: ${this.errorText(result)}. ` +
            "O build isolado foi bloqueado; os containers de produção não foram tocados.",
        );
      }
    }

    if (process.platform === "linux") {
      let controllers = "";
      try {
        controllers = await fs.readFile("/sys/fs/cgroup/cgroup.controllers", "utf-8");
      } catch (error) {
        throw new Error(
          "cgroup v2 não pôde ser comprovado em /sys/fs/cgroup/cgroup.controllers " +
            `(${error instanceof Error ? error.message : String(error)}). ` +
            "Build bloqueado para não usar isolamento não comprovado.",
        );
      }
      if (!controllers.split(/\s+/).includes("memory")) {
        throw new Error(
          "cgroup v2 sem controlador de memória. Build isolado bloqueado; produção não foi tocada.",
        );
      }
    }
  }

  private async inspectBuilder(name: string): Promise<boolean> {
    const result = await this.exec(["buildx", "inspect", name], BUILDX_INSPECT_TIMEOUT_MS);
    return result.exitCode === 0;
  }

  /**
   * Remove builders ANTIGOS do Korrelo (troca Economy/Extended), sempre por
   * nome explícito e com `--keep-state`. Nunca usa prune global, nunca toca
   * imagens/containers comerciais.
   */
  private async cleanupStaleKorreloBuilders(config: IsolatedBuildConfig): Promise<void> {
    if (config.name !== `korrelo-buildkit-v3-${config.memoryMb}m-${config.cpuPercent}p-${config.maxParallelism}j`) {
      // Nome customizado pelo operador: não presumir que outros builders são
      // nossos.
      return;
    }
    const result = await this.exec(
      [
        "ps",
        "-a",
        "--filter",
        "name=buildx_buildkit_korrelo-buildkit-v3-",
        "--format",
        "{{.Names}}",
      ],
      BUILDX_INSPECT_TIMEOUT_MS,
    );
    if (result.exitCode !== 0) return;

    const currentContainer = builderContainerName(config.name);
    for (const container of result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) {
      if (container === currentContainer) continue;
      const match = /^buildx_buildkit_(korrelo-buildkit-v3-.+)0$/.exec(container);
      if (!match) continue;
      const staleBuilder = match[1];
      if (staleBuilder === config.name) continue;
      const removed = await this.exec(
        ["buildx", "rm", "--force", "--keep-state", staleBuilder],
        BUILDX_CANCEL_TIMEOUT_MS,
      );
      if (removed.exitCode === 0) {
        this.logger.warn(`[build] builder antigo do Korrelo removido: ${staleBuilder}`);
      }
    }
  }

  private async applyPidsLimit(
    config: IsolatedBuildConfig,
  ): Promise<{ ok: boolean; detail: string }> {
    const container = builderContainerName(config.name);
    const result = await this.exec(
      ["update", "--pids-limit", String(config.pidsLimit), container],
      BUILDX_INSPECT_TIMEOUT_MS,
    );
    if (result.exitCode !== 0) {
      return { ok: false, detail: this.errorText(result) };
    }
    return { ok: true, detail: `pids=${config.pidsLimit}` };
  }

  private async verifyBuilderLimits(
    config: IsolatedBuildConfig,
  ): Promise<{ ok: boolean; detail: string }> {
    const container = builderContainerName(config.name);
    const result = await this.exec(
      [
        "inspect",
        "--format",
        "{{.HostConfig.Memory}}|{{.HostConfig.MemorySwap}}|{{.HostConfig.CpuQuota}}|{{.HostConfig.CpuPeriod}}|{{.HostConfig.RestartPolicy.Name}}|{{.HostConfig.CpusetCpus}}|{{.HostConfig.PidsLimit}}|{{.State.Running}}",
        container,
      ],
      BUILDX_INSPECT_TIMEOUT_MS,
    );
    if (result.exitCode !== 0) {
      return { ok: false, detail: `container do builder não inspecionável: ${this.errorText(result)}` };
    }
    const [memoryRaw, swapRaw, quotaRaw, periodRaw, restart, cpuset, pidsRaw, running] =
      result.stdout.trim().split("|");
    const expectedMemory = config.memoryMb * 1024 * 1024;
    const expectedQuota = Math.round((config.cpuPercent / 100) * BUILDER_CPU_PERIOD);
    const memory = Number.parseInt(memoryRaw ?? "", 10);
    const swap = Number.parseInt(swapRaw ?? "", 10);
    const quota = Number.parseInt(quotaRaw ?? "", 10);
    const period = Number.parseInt(periodRaw ?? "", 10);
    const problems: string[] = [];
    if (memory !== expectedMemory) problems.push(`memória=${memoryRaw} (esperado ${expectedMemory})`);
    if (swap !== expectedMemory) problems.push(`memory+swap=${swapRaw} (esperado ${expectedMemory})`);
    if (quota !== expectedQuota) problems.push(`cpu-quota=${quotaRaw} (esperado ${expectedQuota})`);
    if (period !== BUILDER_CPU_PERIOD) problems.push(`cpu-period=${periodRaw} (esperado ${BUILDER_CPU_PERIOD})`);
    if ((restart ?? "").trim() !== "no") problems.push(`restart=${restart || "?"} (esperado no)`);
    if ((running ?? "").trim() !== "true") {
      problems.push(`running=${running || "?"} (esperado true)`);
    }
    if (config.cpusetCpus && (cpuset ?? "").trim() !== config.cpusetCpus) {
      problems.push(`cpuset=${cpuset || "?"} (esperado ${config.cpusetCpus})`);
    }
    const pids = Number.parseInt(pidsRaw ?? "", 10);
    if (pids !== config.pidsLimit) {
      problems.push(`pids=${pidsRaw ?? "?"} (esperado ${config.pidsLimit})`);
    }
    return { ok: problems.length === 0, detail: problems.join("; ") };
  }

  private async exec(
    args: string[],
    timeoutMs: number,
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
    try {
      return await this.commands.run("docker", args, { timeoutMs });
    } catch (error) {
      return {
        exitCode: null,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        timedOut: false,
      };
    }
  }

  private errorText(result: { stderr: string; stdout: string; timedOut: boolean }): string {
    const text = (result.stderr || result.stdout || "").trim();
    if (text) return text.slice(0, 500);
    return result.timedOut ? "timeout" : "sem saída";
  }
}
