"use strict";

/**
 * Barreira de sincronização com o WorkerLock do Core.
 *
 * O Core (inclusive b2ba0ed) usa `deploy-worker.lock` com criação O_EXCL.
 * O updater adquire ESSE MESMO arquivo antes de criar o drain:
 *
 *   1. se um worker está rodando, ele mantém o lock e a aquisição falha;
 *   2. quando o updater possui o lock, nenhum worker consegue iniciar;
 *   3. o drain é escrito atomicamente DEPOIS da aquisição;
 *   4. o lock é mantido até o Core novo subir; depois o drain continua
 *      bloqueando até a validação final.
 *
 * O lock é considerado órfão pelo Core se o PID morrer ou se o mtime ficar
 * velho. Por isso o updater renova o mtime enquanto estiver vivo.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_LOCK_DIR = path.join(os.homedir(), ".korrelo");
const HEARTBEAT_MS = 60_000;

function defaultWorkerLockPath(env = process.env) {
  const dir = env.KORRELO_LOCK_DIR?.trim() || DEFAULT_LOCK_DIR;
  return path.join(dir, "deploy-worker.lock");
}

function readLock(lockPath) {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, "utf-8"));
    return {
      pid: Number(raw.pid) || null,
      acquiredAt: Number(raw.acquiredAt) || null,
    };
  } catch {
    return null;
  }
}

/**
 * Tenta adquirir a barreira, aguardando o worker terminar.
 *
 * @returns {Promise<{ok:boolean, reason:string|null, lockPath:string, release:Function}>}
 */
async function acquireWorkerBarrier({
  lockPath = defaultWorkerLockPath(),
  timeoutMs = 120_000,
  retryMs = 1_000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
} = {}) {
  const started = now();
  let lastOwner = null;

  while (now() - started <= timeoutMs) {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    try {
      const fd = fs.openSync(lockPath, "wx");
      const acquiredAt = now();
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, acquiredAt }));
      fs.closeSync(fd);
      try {
        fs.chmodSync(lockPath, 0o600);
      } catch {
        /* Windows de laboratório */
      }

      const heartbeat = setInterval(() => {
        try {
          const current = readLock(lockPath);
          if (current?.pid === process.pid) {
            const stamp = new Date();
            fs.utimesSync(lockPath, stamp, stamp);
          }
        } catch {
          /* lock sumiu: não recriar automaticamente */
        }
      }, HEARTBEAT_MS);
      heartbeat.unref?.();

      let released = false;
      return {
        ok: true,
        reason: null,
        lockPath,
        release() {
          if (released) return true;
          released = true;
          clearInterval(heartbeat);
          try {
            const current = readLock(lockPath);
            if (!current || current.pid !== process.pid) return false;
            fs.rmSync(lockPath, { force: true });
            return true;
          } catch {
            return false;
          }
        },
      };
    } catch (error) {
      if (error?.code !== "EEXIST") {
        return {
          ok: false,
          reason: `não foi possível criar a barreira do worker (${error?.name || "erro"})`,
          lockPath,
          release: () => false,
        };
      }
      lastOwner = readLock(lockPath);
      if (lastOwner?.pid && lastOwner.pid !== process.pid) {
        try {
          process.kill(lastOwner.pid, 0);
        } catch (probeError) {
          if (probeError?.code !== "EPERM") {
            // Dono morto: não remover por conta própria. O Core fará a
            // limpeza segura quando o worker tentar adquirir novamente.
            await sleep(Math.min(retryMs, 250));
            continue;
          }
        }
      }
      await sleep(retryMs);
    }
  }

  return {
    ok: false,
    reason: lastOwner?.pid
      ? `worker ainda ativo (pid ${lastOwner.pid}); aguarde o job terminar`
      : "não foi possível adquirir a barreira do worker dentro do limite",
    lockPath,
    release: () => false,
  };
}

/** Escrita atômica do drain (tmp + link/rename), sem sobrescrever por padrão. */
function writeDrainAtomic(drainPath, payload, { overwrite = false } = {}) {
  const dir = path.dirname(drainPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.worker-drain.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { encoding: "utf-8", mode: 0o600 });
    if (overwrite) {
      fs.renameSync(tmp, drainPath);
    } else {
      try {
        // link() falha com EEXIST: nunca sobrescreve um drain preexistente.
        fs.linkSync(tmp, drainPath);
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new Error("já existe um worker-drain; recuperação manual necessária");
        }
        throw new Error(`não foi possível publicar o drain atomicamente (${error?.name || "erro"})`);
      }
      fs.rmSync(tmp, { force: true });
    }
    try {
      fs.chmodSync(drainPath, 0o600);
    } catch {
      /* Windows de laboratório */
    }
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best effort */
    }
  }
}

module.exports = {
  DEFAULT_LOCK_DIR,
  defaultWorkerLockPath,
  readLock,
  acquireWorkerBarrier,
  writeDrainAtomic,
};
