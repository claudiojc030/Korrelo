import * as os from "node:os";
import * as path from "node:path";

/**
 * Resolução canônica dos caminhos do WorkerLock e do drain do Core.
 *
 * Regras:
 * - KORRELO_LOCK_DIR e KORRELO_DRAIN_FILE são INDEPENDENTES;
 * - caminhos relativos são resolvidos a partir do cwd efetivo do Core
 *   (apps/api), o mesmo cwd do processo PM2;
 * - o rollout usa o mesmo algoritmo em core-runtime.cjs.
 */
export interface WorkerRuntimePaths {
  lockDir: string;
  workerLockPath: string;
  drainPath: string;
}

export function resolveWorkerRuntimePaths(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
  coreCwd: string = process.cwd(),
): WorkerRuntimePaths {
  const lockDirValue =
    typeof env.KORRELO_LOCK_DIR === "string" && env.KORRELO_LOCK_DIR.trim()
      ? env.KORRELO_LOCK_DIR.trim()
      : path.join(home, ".korrelo");
  const drainValue =
    typeof env.KORRELO_DRAIN_FILE === "string" && env.KORRELO_DRAIN_FILE.trim()
      ? env.KORRELO_DRAIN_FILE.trim()
      : path.join(home, ".korrelo", "worker-drain");

  const lockDir = path.isAbsolute(lockDirValue)
    ? path.normalize(lockDirValue)
    : path.resolve(coreCwd, lockDirValue);
  const drainPath = path.isAbsolute(drainValue)
    ? path.normalize(drainValue)
    : path.resolve(coreCwd, drainValue);

  return {
    lockDir,
    workerLockPath: path.join(lockDir, "deploy-worker.lock"),
    drainPath,
  };
}
