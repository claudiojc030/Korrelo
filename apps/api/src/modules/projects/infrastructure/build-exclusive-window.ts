import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * JANELA EXCLUSIVA DE BUILD ONLY.
 *
 * Arquivo persistente, sem expiração automática. Enquanto existir, a fila
 * bloqueia novos jobs e nenhum job comum começa. Somente o job autorizado
 * pode rodar, e apenas quando o estado for "ready".
 *
 * Ciclo de vida:
 *   armed -> reserved (job criado) -> authorized (operador aprova o jobId)
 *         -> ready (operador libera a execução) -> running
 *         -> recovery_required (fim/falha/interrupção)
 *         -> release (somente após Economy restaurado e validado).
 *
 * Não há TTL: falha, restart ou interrupção do operador mantêm a fila
 * bloqueada. A recuperação é sempre explícita e auditável.
 *
 * Escritas usam arquivo temporário + rename atômico e um lock por diretório.
 */

export type BuildExclusiveState =
  | "armed"
  | "reserved"
  | "authorized"
  | "ready"
  | "running"
  | "recovery_required";

const STATES: BuildExclusiveState[] = [
  "armed",
  "reserved",
  "authorized",
  "ready",
  "running",
  "recovery_required",
];

export interface BuildExclusiveSnapshot {
  state: BuildExclusiveState;
  /**
   * Job Build Only reservado/autorizado. Em "reserved" pode ser null
   * enquanto o job está sendo criado; em "authorized" em diante é o
   * identificador imutável da autorização de uso único.
   */
  authorizedJobId: string | null;
  profile: "extended";
  allowedProjectId: string | null;
  updatedAt: string;
  reason: string;
}

export class BuildExclusiveWindowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BuildExclusiveWindowError";
  }
}

const DEFAULT_FILE = path.join(os.homedir(), ".korrelo", "build-exclusive.json");

function filePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.KORRELO_BUILD_EXCLUSIVE_FILE?.trim() || DEFAULT_FILE;
}

export class BuildExclusiveWindow {
  private readonly path: string;

  constructor(options: { path?: string; env?: NodeJS.ProcessEnv } = {}) {
    this.path = options.path ?? filePath(options.env);
  }

  get file(): string {
    return this.path;
  }

  /** Qualquer arquivo existente bloqueia a fila, inclusive JSON inválido. */
  isActive(): boolean {
    return fs.existsSync(this.path);
  }

  snapshot(): BuildExclusiveSnapshot | null {
    if (!fs.existsSync(this.path)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.path, "utf-8")) as Partial<BuildExclusiveSnapshot>;
      if (!parsed || !STATES.includes(parsed.state as BuildExclusiveState)) return null;
      if (typeof parsed.allowedProjectId !== "string" || !parsed.allowedProjectId) return null;
      if (parsed.profile !== "extended") return null;
      return {
        state: parsed.state as BuildExclusiveState,
        authorizedJobId: typeof parsed.authorizedJobId === "string" ? parsed.authorizedJobId : null,
        profile: "extended",
        allowedProjectId: parsed.allowedProjectId,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
        reason: typeof parsed.reason === "string" ? parsed.reason : "build-exclusive",
      };
    } catch {
      return null;
    }
  }

  authorizedJobId(): string | null {
    return this.snapshot()?.authorizedJobId ?? null;
  }

  arm(allowedProjectId: string, reason = "profile-switch-extended"): void {
    if (!allowedProjectId) {
      throw new BuildExclusiveWindowError("allowedProjectId é obrigatório para armar a janela.");
    }
    this.withLock(() => {
      if (fs.existsSync(this.path)) {
        throw new BuildExclusiveWindowError(
          `Já existe janela exclusiva em ${this.path}; recuperação administrativa necessária.`,
        );
      }
      this.write({
        state: "armed",
        authorizedJobId: null,
        profile: "extended",
        allowedProjectId,
        reason,
      });
    });
  }

  /** Reserva atômica: apenas um pedido Build Only do projeto autorizado. */
  reserve(projectId: string): void {
    this.withLock(() => {
      const current = this.readStrict();
      if (current.state !== "armed") {
        throw new BuildExclusiveWindowError(
          `Janela não está armada (estado=${current.state}); Build Only recusado.`,
        );
      }
      if (current.allowedProjectId !== projectId) {
        throw new BuildExclusiveWindowError(
          `Projeto ${projectId} não é o autorizado para esta janela.`,
        );
      }
      this.write({ ...current, state: "reserved", authorizedJobId: null });
    });
  }

  /** Vincula o job recém-criado à reserva. Ainda NÃO autoriza a execução. */
  bindJob(jobId: string): void {
    if (!jobId) throw new BuildExclusiveWindowError("jobId vazio");
    this.withLock(() => {
      const current = this.readStrict();
      if (current.state !== "reserved" || current.authorizedJobId !== null) {
        throw new BuildExclusiveWindowError(
          `Reserva já consumida (estado=${current.state}); job ${jobId} recusado.`,
        );
      }
      this.write({ ...current, authorizedJobId: jobId });
    });
  }

  /** Aprova explicitamente o job reservado. Uso único. */
  authorize(jobId: string): void {
    if (!jobId) throw new BuildExclusiveWindowError("jobId vazio");
    this.withLock(() => {
      const current = this.readStrict();
      if (current.state !== "reserved") {
        throw new BuildExclusiveWindowError(
          `Janela não está reservada (estado=${current.state}); autorização recusada.`,
        );
      }
      if (current.authorizedJobId !== jobId) {
        throw new BuildExclusiveWindowError(
          `Job ${jobId} não corresponde ao reservado (${current.authorizedJobId ?? "nenhum"}).`,
        );
      }
      this.write({ ...current, state: "authorized" });
    });
  }

  /** Libera a execução do job autorizado. Ação explícita do operador. */
  markReady(): void {
    this.withLock(() => {
      const current = this.readStrict();
      if (current.state !== "authorized" || !current.authorizedJobId) {
        throw new BuildExclusiveWindowError(
          `Janela não está autorizada (estado=${current.state}); ready recusado.`,
        );
      }
      this.write({ ...current, state: "ready" });
    });
  }

  markRunning(jobId: string): void {
    this.withLock(() => {
      const current = this.readStrict();
      if (current.state !== "ready" || current.authorizedJobId !== jobId) {
        throw new BuildExclusiveWindowError(
          `Job ${jobId} não é o autorizado/ready (estado=${current.state}).`,
        );
      }
      this.write({ ...current, state: "running" });
    });
  }

  markRecovery(jobId: string, reason = "build-finished"): void {
    this.withLock(() => {
      const current = this.readStrict();
      if (current.authorizedJobId !== jobId) {
        throw new BuildExclusiveWindowError(
          `Job ${jobId} não corresponde ao autorizado (${current.authorizedJobId ?? "nenhum"}).`,
        );
      }
      if (current.state === "recovery_required") return;
      if (current.state !== "running" && current.state !== "ready") {
        throw new BuildExclusiveWindowError(
          `Transição para recovery inválida a partir de ${current.state}.`,
        );
      }
      this.write({ ...current, state: "recovery_required", reason });
    });
  }

  /**
   * Desiste da janela ANTES de a execução terminar. Permitido enquanto o
   * job ainda não está "running"; se o worker tiver vencido a corrida, o
   * estado já é "running" e o abandon é recusado.
   */
  abandon(reason = "operator-abandoned"): void {
    this.withLock(() => {
      const current = this.readStrict();
      if (current.state === "recovery_required") return;
      if (current.state === "running") {
        throw new BuildExclusiveWindowError(
          "Build em execução: abortar somente após o término e a restauração do perfil.",
        );
      }
      this.write({ ...current, state: "recovery_required", reason });
    });
  }

  /**
   * Restart do Core durante "ready"/"running" invalida a liberação anterior.
   * A fila permanece bloqueada até restauração e release explícitos.
   */
  forceRecoveryAfterRestart(): boolean {
    return this.withLock(() => {
      const current = this.readStrict();
      if (current.state !== "ready" && current.state !== "running") return false;
      this.write({
        ...current,
        state: "recovery_required",
        reason: "process-restarted-during-window",
      });
      return true;
    });
  }

  /** Desfaz uma reserva que ainda não criou/vinculou job (volta para armed). */
  revertReservation(): void {
    this.withLock(() => {
      if (!fs.existsSync(this.path)) return;
      const current = this.readStrict();
      if (current.state === "reserved" && current.authorizedJobId === null) {
        this.write({ ...current, state: "armed" });
      }
    });
  }

  /**
   * Remove a janela. Só é permitido depois de Economy restaurado e validado;
   * essa validação é feita pelo serviço (ambiente real do processo + fila).
   */
  releaseAfterRecovery(): void {
    this.withLock(() => {
      const current = this.readStrict();
      if (current.state !== "recovery_required") {
        throw new BuildExclusiveWindowError(
          `Release recusado: estado=${current.state}; esperado recovery_required.`,
        );
      }
      fs.rmSync(this.path, { force: true });
    });
  }

  private readStrict(): BuildExclusiveSnapshot {
    if (!fs.existsSync(this.path)) {
      throw new BuildExclusiveWindowError(`Janela ausente em ${this.path}.`);
    }
    const value = this.snapshot();
    if (!value) {
      throw new BuildExclusiveWindowError(
        `Janela em estado ilegível em ${this.path}; recuperação administrativa necessária.`,
      );
    }
    return value;
  }

  private write(value: Omit<BuildExclusiveSnapshot, "updatedAt">): void {
    const payload: BuildExclusiveSnapshot = { ...value, updatedAt: new Date().toISOString() };
    const dir = path.dirname(this.path);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { encoding: "utf-8", mode: 0o600 });
    fs.renameSync(tmp, this.path);
    try {
      fs.chmodSync(this.path, 0o600);
    } catch {
      /* Windows de laboratório */
    }
  }

  private withLock<T>(fn: () => T): T {
    const lock = `${this.path}.lock`;
    fs.mkdirSync(path.dirname(this.path), { recursive: true, mode: 0o700 });
    try {
      fs.mkdirSync(lock);
    } catch {
      throw new BuildExclusiveWindowError(
        `Lock ocupado/stale em ${lock}; recuperação administrativa necessária.`,
      );
    }
    try {
      return fn();
    } finally {
      try {
        fs.rmdirSync(lock);
      } catch {
        /* best effort */
      }
    }
  }
}
