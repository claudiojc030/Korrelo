import { Injectable, Logger } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveWorkerRuntimePaths } from "./worker-paths";

/**
 * Lock de worker em arquivo.
 *
 * POR QUE UM LOCK EM ARQUIVO E NÃO SÓ "CONCURRÊNCIA = 1 NO CÓDIGO":
 * o Core roda em PM2, e ninguém impede que alguém suba uma segunda
 * instância da API (ou um segundo nó apontando pro mesmo SQLite). Duas
 * instâncias processando a fila ao mesmo tempo = dois builds simultâneos,
 * que é exatamente o que a Wave 2 quer impedir. O lock em arquivo é a
 *_barreira entre processos na mesma máquina_.
 *
 * COMO FUNCIONA:
 * - criação EXCLUSIVA do arquivo (`wx`): o sistema operacional garante que
 *   só um processo cria o arquivo por vez (O_EXCL). É atômico em FS local.
 * - o arquivo guarda o PID de quem pegou o lock + quando.
 * - o worker RENOVA o lock (touch) de tempos em tempos enquanto trabalha: se
 *   o processo morre, o "batimento" para e outro pode assumir depois do
 *   timeout de lock órfão.
 *
 * LIMITAÇÕES (documentadas de propósito):
 * - depende de O_EXCL ser atômico: vale em FS local (ext4/xfs/btrfs/APFS/NTFS).
 *   Em NFS/SMB o `wx` pode não ser atômico - não usar o Core com o SQLite
 *   em rede sem revisar isto.
 * - o dono é identificado pelo PID. Um processo VIVO nunca perde o lock por
 *   idade do mtime; o heartbeat só serve como sinal auxiliar. Lock ilegível,
 *   PID ausente/inválido ou propriedade ambígua NÃO é removido
 *   automaticamente (fail-closed).
 */
const HEARTBEAT_INTERVAL_MS = 60 * 1000;

export interface LockHandle {
  path: string;
  acquiredAt: number;
}

@Injectable()
export class WorkerLock {
  private readonly logger = new Logger(WorkerLock.name);
  private handle: LockHandle | null = null;
  private heartbeat: NodeJS.Timeout | null = null;

  private get lockPath(): string {
    // Mesmo resolvedor usado pelo rollout. KORRELO_LOCK_DIR é independente
    // de KORRELO_DRAIN_FILE; o caminho é o do processo Core efetivo.
    return resolveWorkerRuntimePaths(process.env).workerLockPath;
  }

  /** Tenta pegar o lock. Devolve false se outro worker está com ele. */
  async acquire(): Promise<boolean> {
    if (this.handle) return true;

    const lockPath = this.lockPath;
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(lockPath, "wx");
        const acquiredAt = Date.now();
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, acquiredAt }));
        fs.closeSync(fd);
        this.handle = { path: lockPath, acquiredAt };
        this.startHeartbeat();
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") {
          this.logger.warn(`[deploy] não foi possível criar o lock do worker: ${(error as Error).message}`);
          return false;
        }

        // Já existe: é um lock órfão (o processo morreu) ou um worker ativo?
        if (this.isStale(lockPath)) {
          this.logger.warn("[deploy] lock do worker abandonado - assumindo");
          try {
            fs.rmSync(lockPath, { force: true });
          } catch {
            return false;
          }
          continue;
        }
        return false;
      }
    }

    return false;
  }

  async release(): Promise<void> {
    this.stopHeartbeat();
    if (!this.handle) return;
    const lockPath = this.handle.path;
    this.handle = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(lockPath, "utf-8")) as { pid?: unknown };
      if (parsed?.pid !== process.pid) {
        // Outra operação passou a ser dona do arquivo: nunca removê-la.
        this.logger.warn("[deploy] lock do worker pertence a outro processo; não será removido");
        return;
      }
      fs.rmSync(lockPath, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.logger.warn(`[deploy] não foi possível remover o próprio lock: ${(error as Error).message}`);
      }
    }
  }

  /** true quando este processo é o dono do lock. */
  isHeldByMe(): boolean {
    return this.handle !== null;
  }

  private isStale(lockPath: string): boolean {
    try {
      const content = fs.readFileSync(lockPath, "utf-8");
      const parsed = JSON.parse(content) as { pid?: unknown };
      if (!Number.isSafeInteger(parsed?.pid) || (parsed.pid as number) <= 0) {
        this.logger.warn("[deploy] lock do worker sem PID válido; não será removido automaticamente");
        return false;
      }
      // Processo vivo = dono vivo, mesmo que o mtime esteja antigo. O mtime
      // nunca autoriza remover um lock cujo PID ainda existe.
      return !isProcessAlive(parsed.pid as number);
    } catch {
      this.logger.warn("[deploy] lock do worker ilegível; não será removido automaticamente");
      return false;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => {
      if (!this.handle) return;
      try {
        const now = new Date();
        fs.utimesSync(this.handle.path, now, now);
      } catch {
        // Se o sumiu (removido na mão), o próximo acquire() recria.
      }
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeat.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // EPERM = o processo existe, mas é de outro usuário.
    return code === "EPERM";
  }
}
