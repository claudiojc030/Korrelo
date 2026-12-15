"use strict";

/**
 * Barreira de sincronização com o WorkerLock do Core e drain do rollout.
 *
 * O Core usa `deploy-worker.lock` com criação O_EXCL. O updater adquire ESSE
 * MESMO arquivo antes de criar/adotar o drain:
 *
 *   1. se um worker está rodando, ele mantém o lock e a aquisição falha;
 *   2. quando o updater possui o lock, nenhum worker consegue iniciar;
 *   3. o drain é escrito atomicamente DEPOIS da aquisição;
 *   4. o lock é mantido até o Core novo subir; depois o drain continua
 *      bloqueando até a validação final.
 *
 * Processo VIVO nunca perde o lock por idade do mtime. Lock ilegível, PID
 * inválido/desconhecido ou propriedade ambígua é fail-closed: não removemos.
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

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** missing | live | dead | invalid */
function inspectLock(lockPath) {
  if (!fs.existsSync(lockPath)) return { state: "missing", pid: null };
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, "utf-8"));
    const pid = Number(raw?.pid);
    if (!Number.isSafeInteger(pid) || pid <= 0) return { state: "invalid", pid: null };
    return { state: isProcessAlive(pid) ? "live" : "dead", pid };
  } catch {
    return { state: "invalid", pid: null };
  }
}

/**
 * Remove um lock comprovadamente morto por rename + reverificação.
 * Se o dono reaparecer/ficar ambíguo, restaura e não destrói.
 */
function removeDeadLock(lockPath) {
  const before = inspectLock(lockPath);
  if (before.state !== "dead") return false;

  const quarantine = `${lockPath}.stale-${process.pid}-${Date.now()}`;
  try {
    fs.renameSync(lockPath, quarantine);
  } catch {
    return false;
  }

  const moved = inspectLock(quarantine);
  if (moved.state === "dead") {
    try {
      fs.rmSync(quarantine, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  // O conteúdo mudou entre a leitura e o rename: não destruir. Tenta
  // devolver ao caminho original; se outro lock já foi criado, preserva o
  // arquivo em quarentena e falha fechado.
  try {
    if (!fs.existsSync(lockPath)) fs.linkSync(quarantine, lockPath);
    fs.rmSync(quarantine, { force: true });
  } catch {
    /* fica em quarentena para inspeção manual */
  }
  return false;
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

      const owner = inspectLock(lockPath);
      lastOwner = owner;
      if (owner.state === "dead") {
        // Dono comprovadamente morto: limpeza segura, sem tocar em lock vivo.
        removeDeadLock(lockPath);
        continue;
      }
      if (owner.state === "invalid") {
        // Não remover: propriedade/PID desconhecidos. Aguarda até o limite e
        // falha fechado; recuperação é manual.
        await sleep(retryMs);
        continue;
      }
      await sleep(retryMs);
    }
  }

  return {
    ok: false,
    reason:
      lastOwner?.state === "live" && lastOwner.pid
        ? `worker ainda ativo (pid ${lastOwner.pid}); aguarde o job terminar`
        : lastOwner?.state === "invalid"
          ? "lock do worker ilegível/propriedade ambígua; recuperação manual necessária"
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

function readDrain(drainPath) {
  try {
    if (!fs.existsSync(drainPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(drainPath, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function ownerPidOf(record) {
  if (record && typeof record.pidFile === "string" && record.pidFile) {
    try {
      const pid = Number(JSON.parse(fs.readFileSync(record.pidFile, "utf-8")).pid);
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    } catch {
      /* usa pid direto */
    }
  }
  const pid = Number(record?.pid);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function inspectDrain(drainPath) {
  if (!fs.existsSync(drainPath)) return { state: "missing", record: null };
  const record = readDrain(drainPath);
  if (!record) return { state: "invalid", record: null };
  const ownerPid = ownerPidOf(record);
  if (ownerPid && isProcessAlive(ownerPid)) {
    return { state: "live", record, ownerPid };
  }
  if (record.expiresAt && Number(record.expiresAt) < Date.now()) {
    return { state: "expired", record, ownerPid };
  }
  return { state: "unknown", record, ownerPid };
}

/**
 * Cria o drain do rollout ou ADOTA o drain já criado pelo self-update da
 * MESMA operação. Drain de outra operação, inválido ou com dono ambíguo não
 * é sobrescrito nem removido.
 */
function acquireRolloutDrain({ drainPath, at = new Date().toISOString() } = {}) {
  const before = inspectDrain(drainPath);
  if (before.state === "missing") {
    writeDrainAtomic(drainPath, {
      at,
      reason: "rollout",
      owner: "rollout",
      pid: process.pid,
    });
    return { ok: true, adopted: false, reason: null };
  }

  if (
    before.state === "live" &&
    before.record?.owner === "self-update" &&
    before.ownerPid &&
    isProcessAlive(before.ownerPid) &&
    (!before.record.expiresAt || Number(before.record.expiresAt) >= Date.now())
  ) {
    return { ok: true, adopted: true, reason: "drain do self-update adotado" };
  }

  return {
    ok: false,
    adopted: false,
    reason:
      before.state === "invalid"
        ? "worker-drain ilegível; recuperação manual necessária"
        : "já existe um worker-drain de outra operação; não será sobrescrito",
  };
}

/** Marca o drain do rollout como persistente após recuperação NÃO confirmada. */
function markDrainRecoveryRequired({ drainPath, reason = "" } = {}) {
  const current = readDrain(drainPath);
  if (!current || current.owner !== "rollout") return false;
  try {
    writeDrainAtomic(
      drainPath,
      {
        ...current,
        persistent: true,
        recoveryRequired: true,
        recoveryReason: String(reason ?? "").slice(0, 300),
        markedAt: new Date().toISOString(),
      },
      { overwrite: true },
    );
    return true;
  } catch {
    return false;
  }
}

/** Remove somente drain do próprio rollout ou o do self-update adotado. */
function releaseRolloutDrain({ drainPath, adopted = false } = {}) {
  const current = inspectDrain(drainPath);
  if (current.state === "missing") return true;
  if (current.state === "invalid") return false;
  const own =
    current.record?.owner === "rollout" && Number(current.record?.pid) === process.pid;
  const adoptedSelfUpdate = adopted && current.record?.owner === "self-update";
  if (!own && !adoptedSelfUpdate) return false;
  try {
    fs.rmSync(drainPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  DEFAULT_LOCK_DIR,
  defaultWorkerLockPath,
  readLock,
  inspectLock,
  removeDeadLock,
  acquireWorkerBarrier,
  writeDrainAtomic,
  readDrain,
  inspectDrain,
  acquireRolloutDrain,
  markDrainRecoveryRequired,
  releaseRolloutDrain,
};
