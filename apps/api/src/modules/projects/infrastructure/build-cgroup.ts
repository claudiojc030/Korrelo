import { readFile as fsReadFile } from "node:fs/promises";
import * as path from "node:path";
import { runCommand } from "../../../infrastructure/command-runner";
import { parsePsiMemory, type MemoryPressure } from "../../../infrastructure/host-resources";

/**
 * MÉTRICAS DO CGROUP DO BUILDER BUILDKIT.
 *
 * O PSI de `/proc/pressure/memory` é global: ele não diz se a pressão vem do
 * build ou da produção. Este leitor abre o cgroup do container do builder
 * (docker-container driver) e devolve memória, OOM, PSI e throttling daquele
 * cgroup isolado.
 *
 * A indisponibilidade é EXPLÍCITA: cada falha carrega um motivo sanitizado
 * (container ausente, parado, sem permissão, caminho não encontrado etc.).
 * Nunca inferir ausência de OOM quando `memory.events` não foi lido.
 *
 * Somente leitura. Nunca altera cgroup, container ou daemon.
 */

export interface BuildCgroupEvents {
  low: number;
  high: number;
  max: number;
  oom: number;
  oomKill: number;
  oomGroupKill: number;
}

export interface BuildCgroupCpuStat {
  usageUsec: number | null;
  nrPeriods: number | null;
  nrThrottled: number | null;
  throttledUsec: number | null;
}

export type BuildCgroupUnavailableReason =
  | "unsupported_platform"
  | "container_not_found"
  | "container_not_running"
  | "container_identity_mismatch"
  | "inspect_failed"
  | "pid_unavailable"
  | "cgroup_path_not_found"
  | "permission_denied"
  | "read_failed";

export interface BuildCgroupSample {
  available: boolean;
  /** true quando a memória principal foi lida, mas algum arquivo faltou. */
  partial?: boolean;
  /** Motivo sanitizado quando `available=false` (ou leitura parcial). */
  reason?: BuildCgroupUnavailableReason | null;
  /** Detalhe curto e sanitizado (código de erro/arquivo), sem segredos. */
  detail?: string | null;
  containerId: string | null;
  cgroupPath: string | null;
  memoryCurrentMb: number | null;
  memoryPeakMb: number | null;
  memoryMaxMb: number | null;
  memoryHighMb: number | null;
  /** Pico/uso de memória anônima (working set) via memory.stat, quando lido. */
  memoryAnonMb?: number | null;
  /** Páginas de arquivo (cache reclaimável) no cgroup do builder. */
  memoryFileMb?: number | null;
  /** Slab/kernel no cgroup. */
  memorySlabMb?: number | null;
  memoryEvents: BuildCgroupEvents | null;
  memoryPressure: MemoryPressure;
  cpuStat: BuildCgroupCpuStat | null;
}

export interface BuildCgroupReaderOptions {
  containerName: string;
  cgroupRoot?: string;
  platform?: NodeJS.Platform;
  readFile?: (filePath: string) => Promise<string>;
  command?: (
    args: string[],
    options: { timeoutMs: number },
  ) => Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>;
}

interface ReadResult {
  ok: boolean;
  value: string | null;
  errorCode: string | null;
}

const INSPECT_TIMEOUT_MS = 5_000;
const DEFAULT_CGROUP_ROOT = "/sys/fs/cgroup";
const CGROUP_FILES = [
  "memory.current",
  "memory.peak",
  "memory.max",
  "memory.high",
  "memory.events",
  "memory.pressure",
  "cpu.stat",
] as const;

function unavailable(
  reason: BuildCgroupUnavailableReason,
  detail: string | null = null,
  extra: Partial<BuildCgroupSample> = {},
): BuildCgroupSample {
  return {
    available: false,
    partial: false,
    reason,
    detail,
    containerId: null,
    cgroupPath: null,
    memoryCurrentMb: null,
    memoryPeakMb: null,
    memoryMaxMb: null,
    memoryHighMb: null,
    memoryAnonMb: null,
    memoryFileMb: null,
    memorySlabMb: null,
    memoryEvents: null,
    memoryPressure: { available: false, someAvg10: null, fullAvg10: null },
    cpuStat: null,
    ...extra,
  };
}

function parseMb(raw: string | null): number | null {
  if (!raw) return null;
  const value = raw.trim();
  if (value === "max") return null;
  const bytes = Number.parseInt(value, 10);
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  return Math.round(bytes / 1024 / 1024);
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : "unknown";
}

function safeDetail(value: string | null | undefined): string | null {
  if (!value) return null;
  return value.replace(/[\r\n\t]+/g, " ").trim().slice(0, 200) || null;
}

export function parseMemoryEvents(raw: string): BuildCgroupEvents {
  const events: BuildCgroupEvents = {
    low: 0,
    high: 0,
    max: 0,
    oom: 0,
    oomKill: 0,
    oomGroupKill: 0,
  };
  for (const line of raw.split(/\r?\n/)) {
    const [key, value] = line.trim().split(/\s+/);
    if (!key || value === undefined) continue;
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) continue;
    if (key === "low") events.low = parsed;
    if (key === "high") events.high = parsed;
    if (key === "max") events.max = parsed;
    if (key === "oom") events.oom = parsed;
    if (key === "oom_kill") events.oomKill = parsed;
    if (key === "oom_group_kill") events.oomGroupKill = parsed;
  }
  return events;
}

export function parseCpuStat(raw: string): BuildCgroupCpuStat {
  const values = new Map<string, number>();
  for (const line of raw.split(/\r?\n/)) {
    const [key, value] = line.trim().split(/\s+/);
    if (!key || value === undefined) continue;
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed)) values.set(key, parsed);
  }
  return {
    usageUsec: values.get("usage_usec") ?? null,
    nrPeriods: values.get("nr_periods") ?? null,
    nrThrottled: values.get("nr_throttled") ?? null,
    throttledUsec: values.get("throttled_usec") ?? null,
  };
}

export function parseMemoryStat(raw: string): {
  anonMb: number | null;
  fileMb: number | null;
  slabMb: number | null;
} {
  const values = new Map<string, number>();
  for (const line of raw.split(/\r?\n/)) {
    const [key, value] = line.trim().split(/\s+/);
    if (!key || value === undefined) continue;
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed)) values.set(key, parsed);
  }
  const toMb = (key: string): number | null => {
    const value = values.get(key);
    return value !== undefined && Number.isFinite(value) && value >= 0
      ? Math.round(value / 1024 / 1024)
      : null;
  };
  return { anonMb: toMb("anon"), fileMb: toMb("file"), slabMb: toMb("slab") };
}

export class BuildCgroupReader {
  private readonly containerName: string;
  private readonly cgroupRoot: string;
  private readonly platform: NodeJS.Platform;
  private readonly readFile: (filePath: string) => Promise<string>;
  private readonly command: NonNullable<BuildCgroupReaderOptions["command"]>;

  private cachedContainerId: string | null = null;
  private cachedCgroupPath: string | null = null;

  constructor(options: BuildCgroupReaderOptions) {
    this.containerName = options.containerName;
    this.cgroupRoot = options.cgroupRoot ?? DEFAULT_CGROUP_ROOT;
    this.platform = options.platform ?? process.platform;
    this.readFile = options.readFile ?? ((filePath) => fsReadFile(filePath, "utf-8"));
    this.command =
      options.command ??
      ((args, commandOptions) => runCommand("docker", args, { timeoutMs: commandOptions.timeoutMs }));
  }

  async sample(): Promise<BuildCgroupSample> {
    if (this.platform !== "linux") {
      return unavailable("unsupported_platform", `plataforma=${this.platform}`);
    }

    const located = await this.locate();
    if (!located.ok) return unavailable(located.reason, located.detail);

    const results = new Map<string, ReadResult>();
    await Promise.all(
      CGROUP_FILES.map(async (file) => {
        results.set(file, await this.read(path.join(located.cgroupPath, file)));
      }),
    );

    const core = results.get("memory.current");
    if (!core?.ok) {
      // Caminho pode ter desaparecido junto com o container. Não cachear um
      // caminho inválido: a próxima amostra tenta localizar de novo.
      this.cachedCgroupPath = null;
      const code = core?.errorCode ?? "unknown";
      const reason: BuildCgroupUnavailableReason =
        code === "EACCES" || code === "EPERM"
          ? "permission_denied"
          : code === "ENOENT"
            ? "cgroup_path_not_found"
            : "read_failed";
      return unavailable(reason, `memory.current:${code}`, {
        containerId: located.containerId,
        cgroupPath: located.cgroupPath,
      });
    }

    const missing = CGROUP_FILES.filter((file) => !results.get(file)?.ok);
    const events = results.get("memory.events");
    const pressure = results.get("memory.pressure");
    const cpu = results.get("cpu.stat");
    const parsedPressure = pressure?.value ? parsePsiMemory(pressure.value) : null;
    const statRead = await this.read(path.join(located.cgroupPath, "memory.stat"));
    const parsedStat = statRead.ok && statRead.value ? parseMemoryStat(statRead.value) : null;

    return {
      available: true,
      partial: missing.length > 0,
      reason: null,
      detail: missing.length > 0 ? `faltando=${missing.join(",")}` : null,
      containerId: located.containerId,
      cgroupPath: located.cgroupPath,
      memoryCurrentMb: parseMb(core.value),
      memoryPeakMb: parseMb(results.get("memory.peak")?.value ?? null),
      memoryMaxMb: parseMb(results.get("memory.max")?.value ?? null),
      memoryHighMb: parseMb(results.get("memory.high")?.value ?? null),
      memoryAnonMb: parsedStat?.anonMb ?? null,
      memoryFileMb: parsedStat?.fileMb ?? null,
      memorySlabMb: parsedStat?.slabMb ?? null,
      memoryEvents: events?.value ? parseMemoryEvents(events.value) : null,
      memoryPressure: parsedPressure
        ? { available: true, someAvg10: parsedPressure.someAvg10, fullAvg10: parsedPressure.fullAvg10 }
        : { available: false, someAvg10: null, fullAvg10: null },
      cpuStat: cpu?.value ? parseCpuStat(cpu.value) : null,
    };
  }

  private async locate(): Promise<
    | { ok: true; containerId: string; cgroupPath: string }
    | { ok: false; reason: BuildCgroupUnavailableReason; detail: string }
  > {
    const inspected = await this.inspect();
    if (!inspected.ok) return inspected;

    const { containerId, pid, running, name } = inspected;
    const normalizedName = name.replace(/^\//, "");
    if (normalizedName && normalizedName !== this.containerName) {
      return {
        ok: false,
        reason: "container_identity_mismatch",
        detail: safeDetail(`name=${normalizedName}`) ?? "nome divergente",
      };
    }
    if (!running) {
      return { ok: false, reason: "container_not_running", detail: "State.Running=false" };
    }
    if (pid <= 0) {
      return { ok: false, reason: "pid_unavailable", detail: `pid=${pid}` };
    }

    if (
      this.cachedContainerId === containerId &&
      this.cachedCgroupPath &&
      (await this.read(path.join(this.cachedCgroupPath, "memory.current"))).ok
    ) {
      return { ok: true, containerId, cgroupPath: this.cachedCgroupPath };
    }

    const resolved = await this.resolvePath(containerId, pid);
    if (!resolved.ok) {
      this.cachedContainerId = null;
      this.cachedCgroupPath = null;
      return resolved;
    }
    this.cachedContainerId = containerId;
    this.cachedCgroupPath = resolved.cgroupPath;
    return { ok: true, containerId, cgroupPath: resolved.cgroupPath };
  }

  private async resolvePath(
    containerId: string,
    pid: number,
  ): Promise<
    | { ok: true; cgroupPath: string }
    | { ok: false; reason: BuildCgroupUnavailableReason; detail: string }
  > {
    let lastCode: string | null = null;

    try {
      const raw = await this.readFile(`/proc/${pid}/cgroup`);
      const match = /^0::(.+)$/m.exec(raw);
      if (match?.[1]) {
        const candidate = path.join(this.cgroupRoot, match[1]);
        // O PID 1 do container vive em um sub-cgroup `init`; o limite de
        // memória do Docker fica no `.scope` pai. Ler o pai inclui o init e
        // todos os processos do build.
        const candidates =
          path.basename(candidate) === "init"
            ? [path.dirname(candidate), candidate]
            : [candidate];
        for (const entry of candidates) {
          const probe = await this.read(path.join(entry, "memory.current"));
          if (probe.ok) return { ok: true, cgroupPath: entry };
          lastCode = probe.errorCode ?? lastCode;
        }
      }
    } catch (error) {
      lastCode = errorCode(error);
    }

    const fallbacks = [
      path.join(this.cgroupRoot, "system.slice", `docker-${containerId}.scope`),
      path.join(this.cgroupRoot, "docker", containerId),
    ];
    for (const candidate of fallbacks) {
      const probe = await this.read(path.join(candidate, "memory.current"));
      if (probe.ok) return { ok: true, cgroupPath: candidate };
      lastCode = probe.errorCode ?? lastCode;
    }

    const permission = lastCode === "EACCES" || lastCode === "EPERM";
    return {
      ok: false,
      reason: permission ? "permission_denied" : "cgroup_path_not_found",
      detail: safeDetail(`proc/${pid}/cgroup${lastCode ? `:${lastCode}` : ""}`) ?? "cgroup não encontrado",
    };
  }

  private async inspect(): Promise<
    | { ok: true; containerId: string; pid: number; running: boolean; name: string }
    | { ok: false; reason: BuildCgroupUnavailableReason; detail: string }
  > {
    try {
      const result = await this.command(
        [
          "inspect",
          "--format",
          "{{.Id}}|{{.State.Pid}}|{{.State.Running}}|{{.Name}}",
          this.containerName,
        ],
        { timeoutMs: INSPECT_TIMEOUT_MS },
      );
      if (result.exitCode !== 0) {
        const stderr = safeDetail(result.stderr || result.stdout) ?? "";
        const notFound = /no such (object|container)/i.test(stderr);
        return {
          ok: false,
          reason: result.timedOut ? "inspect_failed" : notFound ? "container_not_found" : "inspect_failed",
          detail: result.timedOut ? "timeout" : stderr || `exit=${result.exitCode}`,
        };
      }
      const [containerId, pidRaw, runningRaw, name] = result.stdout.trim().split("|");
      if (!containerId) {
        return { ok: false, reason: "inspect_failed", detail: "id vazio" };
      }
      const pid = Number.parseInt(pidRaw ?? "", 10);
      return {
        ok: true,
        containerId,
        pid: Number.isFinite(pid) ? pid : -1,
        running: (runningRaw ?? "").trim() === "true",
        name: (name ?? "").trim(),
      };
    } catch (error) {
      return {
        ok: false,
        reason: "inspect_failed",
        detail: safeDetail(error instanceof Error ? error.message : String(error)) ?? "erro desconhecido",
      };
    }
  }

  private async read(filePath: string): Promise<ReadResult> {
    try {
      return { ok: true, value: await this.readFile(filePath), errorCode: null };
    } catch (error) {
      return { ok: false, value: null, errorCode: errorCode(error) };
    }
  }
}
