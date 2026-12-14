import { Logger } from "@nestjs/common";
import type { IDisposable, IPty } from "node-pty";
import type { ShellSession } from "../domain/shell-session";

const TERM_TIMEOUT_MS = 1_500;
const KILL_TIMEOUT_MS = 1_000;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function waitForExit(getExited: () => boolean, timeoutMs: number): Promise<boolean> {
  if (getExited()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (getExited()) {
        clearInterval(timer);
        resolve(true);
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        clearInterval(timer);
        resolve(false);
      }
    }, 25);
    timer.unref?.();
  });
}

/**
 * Sessão PTY propriedade do gateway. O encerramento é idempotente, escuta
 * apenas o PID exato criado por esta sessão (nunca pkill/processos genéricos),
 * tenta SIGHUP/kill do handle e escala para SIGKILL do PID exato se ainda não
 * houver confirmação de saída. Processos deliberadamente desacoplados do PTY
 * (ex.: daemon com setsid) não são alcançados por esse mecanismo.
 */
export class PtyShellSession implements ShellSession {
  private readonly logger = new Logger("TerminalProcess");
  private proc: IPty | null;
  private spawnErrorMessage: string | null;
  private readonly callbacks = {
    data: [] as Array<(data: string) => void>,
    exit: [] as Array<(code: number | null) => void>,
    error: [] as Array<(message: string) => void>,
  };
  private disposables: IDisposable[] = [];
  private exited = false;
  private termination: Promise<void> | null = null;
  private readonly label: string;

  constructor(proc: IPty | null, spawnErrorMessage: string | null, label: string) {
    this.proc = proc;
    this.spawnErrorMessage = spawnErrorMessage;
    this.label = label;
    if (proc) {
      this.disposables.push(
        proc.onData((data) => {
          for (const callback of [...this.callbacks.data]) callback(data);
        }),
      );
      this.disposables.push(
        proc.onExit(({ exitCode }) => {
          this.handleExit(exitCode);
        }),
      );
    }
  }

  get pid(): number | null {
    return this.proc?.pid ?? null;
  }

  write(data: string): void {
    if (this.exited || !this.proc) return;
    try {
      this.proc.write(data);
    } catch {
      /* processo já encerrando */
    }
  }

  resize(cols: number, rows: number): void {
    if (this.exited || !this.proc || !Number.isFinite(cols) || !Number.isFinite(rows)) return;
    try {
      this.proc.resize(Math.max(1, Math.floor(cols)), Math.max(1, Math.floor(rows)));
    } catch {
      /* processo já encerrando */
    }
  }

  onData(callback: (data: string) => void): void {
    this.callbacks.data.push(callback);
  }

  onExit(callback: (code: number | null) => void): void {
    if (this.exited) {
      queueMicrotask(() => callback(null));
      return;
    }
    this.callbacks.exit.push(callback);
  }

  onError(callback: (message: string) => void): void {
    if (this.spawnErrorMessage) {
      queueMicrotask(() => callback(this.spawnErrorMessage!));
      return;
    }
    this.callbacks.error.push(callback);
  }

  async terminate(): Promise<void> {
    if (!this.termination) {
      this.termination = this.doTerminate();
    }
    return this.termination;
  }

  private handleExit(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    for (const callback of [...this.callbacks.exit]) {
      try {
        callback(code);
      } catch {
        /* callback do gateway não deve interromper limpeza */
      }
    }
    this.callbacks.exit = [];
    this.callbacks.data = [];
  }

  private disposeListeners(): void {
    for (const disposable of this.disposables) {
      try {
        disposable.dispose();
      } catch {
        /* best effort */
      }
    }
    this.disposables = [];
  }

  private async doTerminate(): Promise<void> {
    const proc = this.proc;
    if (!proc || this.exited) {
      this.disposeListeners();
      this.proc = null;
      return;
    }
    const pid = proc.pid;
    try {
      proc.kill();
    } catch (error) {
      this.logger.warn(`[${this.label}] falha ao enviar término inicial (pid=${pid}): ${(error as Error).message}`);
    }
    let confirmed = await waitForExit(() => this.exited, TERM_TIMEOUT_MS);
    if (!confirmed && !this.exited && Number.isSafeInteger(pid) && pid > 0 && isProcessAlive(pid)) {
      this.logger.warn(`[${this.label}] processo pid=${pid} não saiu após término inicial; escalando`);
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        this.logger.warn(`[${this.label}] falha no escalonamento (pid=${pid}): ${(error as Error).message}`);
      }
      confirmed = await waitForExit(() => this.exited, KILL_TIMEOUT_MS);
    }
    if (!confirmed && !this.exited) {
      this.logger.error(`[${this.label}] não foi possível confirmar encerramento do pid=${pid}`);
    }
    this.disposeListeners();
    this.proc = null;
    this.callbacks.data = [];
    this.callbacks.error = [];
  }
}
