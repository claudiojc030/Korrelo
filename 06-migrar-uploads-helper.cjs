"use strict";

/**
 * Helper executado DENTRO do container de produção do Mesatta (como root via
 * `docker exec -u 0 ... node -`). Não usa rede, não acessa banco e não
 * reinicia o container.
 *
 * Migra a árvore de uploads do layer antigo (`/app/public/uploads`) para o
 * volume persistente já montado em `/app/uploads`:
 *  - copia primeiro uma base sem sobrescrever nada;
 *  - pausa brevemente os processos do app (SIGSTOP) enquanto confere os
 *    arquivos, substitui `/app/public/uploads` por symlink -> `/app/uploads`
 *    e retoma (SIGCONT), evitando perda de uploads em andamento;
 *  - nunca sobrescreve arquivo existente com conteúdo diferente;
 *  - watchdog interno retoma os processos se o helper morrer.
 *
 * Modos: status | apply <stamp>
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const cp = require("node:child_process");

const MODE = process.argv[2] || "status";
const STAMP = String(process.argv[3] || `${Date.now()}`).replace(/[^A-Za-z0-9._-]/g, "_");
const PUBLIC_ROOT = "/app/public";
const PUBLIC_UPLOADS = path.join(PUBLIC_ROOT, "uploads");
const VOLUME_ROOT = "/app/uploads";
const MAX_PAUSE_ATTEMPTS = 25;
const OPEN_FD_WAIT_MS = 150;

function statSafe(p) {
  try { return fs.lstatSync(p); } catch (error) { if (error && error.code === "ENOENT") return null; throw error; }
}

function exists(p) { return statSafe(p) !== null; }

function realpathSafe(p) {
  try { return fs.realpathSync(p); } catch { return null; }
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readdirSafe(p) {
  try {
    return fs.readdirSync(p, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    if (error && error.code === "ENOENT") return [];
    throw error;
  }
}

function publicState() {
  const st = statSafe(PUBLIC_UPLOADS);
  if (!st) return { kind: "missing" };
  if (st.isSymbolicLink()) {
    let link = null;
    try { link = fs.readlinkSync(PUBLIC_UPLOADS); } catch {}
    return { kind: "symlink", link, target: realpathSafe(PUBLIC_UPLOADS) };
  }
  if (st.isDirectory()) return { kind: "directory" };
  return { kind: "other" };
}

function isSameInode(a, b) {
  const sa = statSafe(a);
  const sb = statSafe(b);
  return Boolean(sa && sb && sa.dev === sb.dev && sa.ino === sb.ino);
}

function fileMeta(st) {
  return {
    size: st.size,
    mtimeMs: Number(st.mtimeMs),
    ctimeMs: Number(st.ctimeMs),
    atimeMs: Number(st.atimeMs),
    mode: st.mode & 0o7777,
    uid: st.uid,
    gid: st.gid,
  };
}

function metaString(meta) {
  return `${meta.size}|${Math.trunc(meta.mtimeMs)}|${Math.trunc(meta.ctimeMs)}|${meta.mode}|${meta.uid}|${meta.gid}`;
}

function collectTree(root) {
  const dirs = [];
  const files = [];
  function walk(absDir, relDir) {
    for (const entry of readdirSafe(absDir)) {
      const rel = relDir ? path.join(relDir, entry.name) : entry.name;
      const abs = path.join(absDir, entry.name);
      const st = statSafe(abs);
      if (!st) continue;
      if (st.isDirectory()) {
        dirs.push({ rel, mode: st.mode & 0o7777 });
        walk(abs, rel);
      } else if (st.isFile()) {
        files.push({ rel, abs, ...fileMeta(st) });
      } else {
        throw new Error(`tipo não suportado em uploads: ${abs}`);
      }
    }
  }
  if (statSafe(root) && statSafe(root).isDirectory()) walk(root, "");
  dirs.sort((a, b) => a.rel.localeCompare(b.rel));
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { dirs, files };
}

function ensureDestDirs(root, dirs) {
  if (!statSafe(root) || !statSafe(root).isDirectory()) fs.mkdirSync(root, { recursive: true });
  const rootStat = statSafe(root);
  const uid = rootStat ? rootStat.uid : 1000;
  const gid = rootStat ? rootStat.gid : 1000;
  for (const dir of dirs) {
    const dest = path.join(root, dir.rel);
    const st = statSafe(dest);
    if (!st) {
      fs.mkdirSync(dest, { recursive: true, mode: dir.mode || 0o755 });
      try { fs.chmodSync(dest, dir.mode || 0o755); } catch {}
      try { fs.chownSync(dest, uid, gid); } catch {}
    } else if (!st.isDirectory()) {
      throw new Error(`destino existe e não é diretório: ${dest}`);
    }
  }
  return { uid, gid };
}

function sha256File(file) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let bytes = 0;
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
      bytes += read;
    }
    return { hash: hash.digest("hex"), bytes };
  } finally {
    fs.closeSync(fd);
  }
}

function copyNoClobber(sourceFile, destFile, meta, defaultUid, defaultGid) {
  const destDir = path.dirname(destFile);
  if (!exists(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
    try { fs.chownSync(destDir, defaultUid, defaultGid); } catch {}
  }
  if (exists(destFile)) return { created: false };
  const tmp = path.join(destDir, `.korrelo-uploads-tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  let linked = false;
  try {
    const before = statSafe(sourceFile);
    if (!before || !before.isFile()) return { created: false, unstable: true };
    const beforeMeta = fileMeta(before);
    fs.copyFileSync(sourceFile, tmp, fs.constants.COPYFILE_EXCL);
    const after = statSafe(sourceFile);
    if (!after || !after.isFile()) return { created: false, unstable: true };
    if (metaString(fileMeta(after)) !== metaString(beforeMeta) || metaString(beforeMeta) !== metaString(meta)) {
      return { created: false, unstable: true };
    }
    try { fs.chmodSync(tmp, meta.mode); } catch {}
    try { fs.chownSync(tmp, meta.uid, meta.gid); } catch {}
    try { fs.utimesSync(tmp, new Date(before.atimeMs), new Date(before.mtimeMs)); } catch {}
    try {
      fs.linkSync(tmp, destFile);
      linked = true;
    } catch (error) {
      if (!error || error.code !== "EEXIST") throw error;
    }
    return { created: linked };
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function verifyVolumeMatches() {
  const tree = collectTree(PUBLIC_UPLOADS);
  const ensured = ensureDestDirs(VOLUME_ROOT, tree.dirs);
  const conflicts = [];
  const verified = [];
  for (const file of tree.files) {
    const dest = path.join(VOLUME_ROOT, file.rel);
    if (!exists(dest)) {
      const res = copyNoClobber(file.abs, dest, file, ensured.uid, ensured.gid);
      if (res.unstable) {
        conflicts.push({ rel: file.rel, reason: "origem instável durante cópia com app pausado" });
        continue;
      }
    }
    if (!exists(dest)) {
      conflicts.push({ rel: file.rel, reason: "ausente no volume" });
      continue;
    }
    const dstStat = statSafe(dest);
    if (!dstStat || !dstStat.isFile()) {
      conflicts.push({ rel: file.rel, reason: "destino não é arquivo regular" });
      continue;
    }
    const srcHash = sha256File(file.abs).hash;
    const dstHash = sha256File(dest).hash;
    if (srcHash !== dstHash) {
      conflicts.push({ rel: file.rel, reason: "conteúdo divergente; volume preservado sem sobrescrita" });
      continue;
    }
    verified.push({ rel: file.rel, size: file.size });
  }
  return {
    dirs: tree.dirs,
    files: tree.files.length,
    bytes: tree.files.reduce((sum, f) => sum + f.size, 0),
    verified: verified.length,
    conflicts,
  };
}

function seedVolume() {
  const tree = collectTree(PUBLIC_UPLOADS);
  const ensured = ensureDestDirs(VOLUME_ROOT, tree.dirs);
  const conflicts = [];
  let created = 0;
  let unstable = 0;
  for (const file of tree.files) {
    const dest = path.join(VOLUME_ROOT, file.rel);
    if (exists(dest)) {
      const dstStat = statSafe(dest);
      if (!dstStat || !dstStat.isFile()) {
        conflicts.push({ rel: file.rel, reason: "destino não é arquivo regular" });
        continue;
      }
      const srcHash = sha256File(file.abs).hash;
      const dstHash = sha256File(dest).hash;
      if (srcHash !== dstHash) {
        conflicts.push({ rel: file.rel, reason: "arquivo diferente já existe no volume" });
      }
      continue;
    }
    const res = copyNoClobber(file.abs, dest, file, ensured.uid, ensured.gid);
    if (res.unstable) unstable += 1;
    else if (res.created) created += 1;
  }
  return { created, unstable, conflicts, files: tree.files.length };
}

function parseStat(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = raw.lastIndexOf(")");
    if (close < 0) return null;
    const fields = raw.slice(close + 2).split(" ");
    return { state: fields[0], ppid: Number(fields[1]) || 0 };
  } catch {
    return null;
  }
}

function listOtherProcessPids() {
  const self = process.pid;
  const ancestors = new Set([self]);
  let cursor = self;
  for (let i = 0; i < 64; i += 1) {
    const info = parseStat(cursor);
    if (!info || !info.ppid || ancestors.has(info.ppid)) break;
    ancestors.add(info.ppid);
    cursor = info.ppid;
  }
  const pids = [];
  for (const name of fs.readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(name)) continue;
    const pid = Number(name);
    if (ancestors.has(pid)) continue;
    const info = parseStat(pid);
    if (!info || info.state === "Z" || info.state === "X") continue;
    try {
      if (!fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, "").trim()) continue;
    } catch {
      continue;
    }
    pids.push(pid);
  }
  return pids;
}

function stopProcesses(pids) {
  const stopped = [];
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGSTOP");
      stopped.push(pid);
    } catch (error) {
      if (!error || error.code !== "ESRCH") {
        // Continua tentando os demais; se nada parar, o caller aborta.
      }
    }
  }
  return stopped;
}

function waitAllStopped(pids, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const stopped = [];
    const pending = [];
    for (const pid of pids) {
      const st = parseStat(pid);
      if (!st) continue;
      if (st.state === "T" || st.state === "t") stopped.push(pid);
      else pending.push(pid);
    }
    if (pending.length === 0 || Date.now() > deadline) return { stopped, pending };
    sleepMs(30);
  }
}

function cmdlineOf(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
  } catch {
    return "";
  }
}

function resumeProcesses(pids) {
  const errors = [];
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGCONT");
    } catch (error) {
      if (error && error.code !== "ESRCH") errors.push(`${pid}:${error.code || error.message}`);
    }
  }
  return errors;
}

function openUploadFds(pids) {
  const open = [];
  for (const pid of pids) {
    let fds = [];
    try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      let target = "";
      try { target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
      const normalized = target.replace(/ \(deleted\)$/, "");
      if (normalized === PUBLIC_UPLOADS || normalized.startsWith(`${PUBLIC_UPLOADS}${path.sep}`)) {
        open.push({ pid, fd, target });
      }
    }
    try {
      const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
      if (cwd === PUBLIC_UPLOADS || cwd.startsWith(`${PUBLIC_UPLOADS}${path.sep}`)) {
        open.push({ pid, fd: "cwd", target: cwd });
      }
    } catch {}
  }
  return open;
}

function spawnWatchdog(pids) {
  if (pids.length === 0) return null;
  const helperPid = process.pid;
  const script =
    `helper=${helperPid}; i=0; while [ "$i" -lt 900 ]; do ` +
    `if [ ! -d /proc/$helper ]; then break; fi; ` +
    `sleep 1; i=$((i+1)); done; ` +
    `if [ ! -e /app/public/uploads ] && [ ! -L /app/public/uploads ]; then ` +
    `ln -s /app/uploads /app/public/uploads 2>/dev/null || true; fi; ` +
    `for p in ${pids.join(" ")}; do kill -CONT "$p" 2>/dev/null || true; done`;
  try {
    const child = cp.spawn("/bin/sh", ["-c", script], { detached: true, stdio: "ignore" });
    child.unref();
    return child.pid || null;
  } catch {
    return null;
  }
}

function killWatchdog(pid) {
  if (!pid) return;
  try { process.kill(pid, "SIGKILL"); } catch {}
}

function removeTempLink(tempLink) {
  try {
    const st = statSafe(tempLink);
    if (st && st.isSymbolicLink()) fs.unlinkSync(tempLink);
  } catch {}
}

function apply() {
  const startedAt = Date.now();
  const stateBefore = publicState();
  const sameInode = isSameInode(PUBLIC_UPLOADS, VOLUME_ROOT);
  if (!exists(VOLUME_ROOT) || !statSafe(VOLUME_ROOT).isDirectory()) {
    throw new Error("volume /app/uploads não existe ou não é diretório dentro do container");
  }
  if (!exists(PUBLIC_ROOT)) fs.mkdirSync(PUBLIC_ROOT, { recursive: true });

  if (stateBefore.kind === "directory" && sameInode) {
    return {
      ok: true,
      mode: "apply",
      swapped: false,
      already: true,
      directVolumeMount: true,
      stateBefore,
      stateAfter: publicState(),
      filesTotal: 0,
      filesVerified: 0,
      bytesTotal: 0,
      pauseAttempts: 0,
      pauseDurationMs: 0,
      conflicts: [],
      conflictsTotal: 0,
      durationMs: Date.now() - startedAt,
    };
  }
  if (stateBefore.kind === "symlink") {
    if (stateBefore.target !== realpathSafe(VOLUME_ROOT)) {
      throw new Error(`/app/public/uploads é symlink para destino inesperado (${stateBefore.target || stateBefore.link}); abortando`);
    }
    return {
      ok: true,
      mode: "apply",
      swapped: false,
      already: true,
      directVolumeMount: false,
      stateBefore,
      stateAfter: stateBefore,
      filesTotal: 0,
      filesVerified: 0,
      bytesTotal: 0,
      pauseAttempts: 0,
      pauseDurationMs: 0,
      conflicts: [],
      conflictsTotal: 0,
      durationMs: Date.now() - startedAt,
    };
  }
  if (stateBefore.kind === "other") {
    throw new Error("/app/public/uploads existe mas não é diretório nem symlink para /app/uploads");
  }
  if (stateBefore.kind === "missing") {
    // Caminho ausente: cria symlink para o volume (sem arquivos antigos para migrar).
    const tempLink = path.join(PUBLIC_ROOT, `.korrelo-uploads-link-${process.pid}-${STAMP}`);
    removeTempLink(tempLink);
    fs.symlinkSync(VOLUME_ROOT, tempLink, "dir");
    fs.renameSync(tempLink, PUBLIC_UPLOADS);
    return {
      ok: true,
      mode: "apply",
      swapped: true,
      already: false,
      directVolumeMount: false,
      stateBefore,
      stateAfter: publicState(),
      filesTotal: 0,
      filesVerified: 0,
      bytesTotal: 0,
      pauseAttempts: 0,
      pauseDurationMs: 0,
      conflicts: [],
      conflictsTotal: 0,
      durationMs: Date.now() - startedAt,
    };
  }

  // stateBefore.kind === "directory" (caso normal)
  const tempLink = path.join(PUBLIC_ROOT, `.korrelo-uploads-link-${process.pid}-${STAMP}`);
  removeTempLink(tempLink);
  fs.symlinkSync(VOLUME_ROOT, tempLink, "dir");

  // 1) Base antes da pausa: reduz o delta a copiar com o app congelado.
  let seed = { created: 0, unstable: 0, conflicts: [], files: 0 };
  try {
    seed = seedVolume();
  } catch (error) {
    removeTempLink(tempLink);
    throw error;
  }
  if (seed.conflicts.length > 0) {
    removeTempLink(tempLink);
    return {
      ok: false,
      mode: "apply",
      stage: "pre-swap-conflict",
      swapped: false,
      already: false,
      stateBefore,
      conflicts: seed.conflicts.slice(0, 200),
      conflictsTotal: seed.conflicts.length,
      seedCreated: seed.created,
      seedUnstable: seed.unstable,
      durationMs: Date.now() - startedAt,
    };
  }

  // 2) Pausa curta dos processos do app + conferência final + troca do caminho.
  let lastOpenFds = [];
  for (let attempt = 1; attempt <= MAX_PAUSE_ATTEMPTS; attempt += 1) {
    const pids = listOtherProcessPids();
    let paused = [];
    let watchdog = null;
    let pausedAt = 0;
    let resumed = false;
    try {
      paused = stopProcesses(pids);
      if (paused.length === 0) throw new Error("nenhum processo do app encontrado para pausa segura");
      const stopState = waitAllStopped(paused);
      const pendingNonInit = stopState.pending.filter((pid) => pid !== 1);
      if (pendingNonInit.length > 0) {
        throw new Error(`processos do app não entraram em estado parado (SIGSTOP) a tempo: ${pendingNonInit.join(",")}`);
      }
      if (stopState.stopped.length === 0) {
        throw new Error("nenhum processo do app pôde ser pausado com SIGSTOP");
      }
      if (stopState.pending.includes(1)) {
        // PID 1 em namespace ignorou SIGSTOP (init). Só é seguro prosseguir se
        // ele não for o servidor HTTP (ex.: npm/shell pai); o servidor que
        // atende requests/upload está parado nos demais PIDs.
        const initCmd = cmdlineOf(1);
        if (/server\.ts|tsx|next-server|next\s+start|next\s+dev/i.test(initCmd)) {
          throw new Error(`PID 1 é o servidor da aplicação e não pode ser pausado com segurança: ${initCmd}`);
        }
      }
      pausedAt = Date.now();
      watchdog = spawnWatchdog(paused);
      const open = openUploadFds(paused);
      if (open.length > 0) {
        lastOpenFds = open;
        // Upload em andamento: retoma e tenta de novo após o descritor fechar.
        resumeProcesses(paused);
        resumed = true;
        killWatchdog(watchdog);
        watchdog = null;
        sleepMs(OPEN_FD_WAIT_MS);
        continue;
      }
      const checked = verifyVolumeMatches();
      if (checked.conflicts.length > 0) {
        removeTempLink(tempLink);
        const result = {
          ok: false,
          mode: "apply",
          stage: "pre-swap-conflict",
          swapped: false,
          already: false,
          stateBefore,
          conflicts: checked.conflicts.slice(0, 200),
          conflictsTotal: checked.conflicts.length,
          pauseAttempts: attempt,
          durationMs: Date.now() - startedAt,
        };
        resumeProcesses(paused);
        resumed = true;
        killWatchdog(watchdog);
        watchdog = null;
        result.stateAfter = publicState();
        return result;
      }
      // Troca do caminho com o app pausado: remove a árvore antiga (já
      // copiada e conferida por sha256 no volume) e instala o symlink.
      let swapError = null;
      try {
        fs.rmSync(PUBLIC_UPLOADS, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        fs.renameSync(tempLink, PUBLIC_UPLOADS);
      } catch (error) {
        swapError = error;
        // Como o volume já contém todos os arquivos verificados, garante o
        // symlink mesmo numa falha parcial de remoção, evitando serviço sem path.
        try {
          fs.rmSync(PUBLIC_UPLOADS, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
          if (statSafe(tempLink)) fs.renameSync(tempLink, PUBLIC_UPLOADS);
        } catch {}
      }
      const resumedErrors = resumeProcesses(paused);
      resumed = true;
      killWatchdog(watchdog);
      watchdog = null;
      const pauseDurationMs = pausedAt ? Date.now() - pausedAt : 0;
      if (swapError) throw swapError;
      const stateAfter = publicState();
      if (stateAfter.kind !== "symlink" || stateAfter.target !== realpathSafe(VOLUME_ROOT)) {
        throw new Error(`troca não resultou em symlink para /app/uploads (kind=${stateAfter.kind}, target=${stateAfter.target || "?"})`);
      }
      if (resumedErrors.length > 0) throw new Error(`falha ao retomar processos: ${resumedErrors.join(", ")}`);
      return {
        ok: true,
        mode: "apply",
        swapped: true,
        already: false,
        directVolumeMount: false,
        stateBefore,
        stateAfter,
        filesTotal: checked.files,
        filesVerified: checked.verified,
        bytesTotal: checked.bytes,
        seedCreated: seed.created,
        seedUnstable: seed.unstable,
        pauseAttempts: attempt,
        pauseDurationMs,
        lastOpenFdsAtRetry: lastOpenFds.slice(0, 10),
        conflicts: [],
        conflictsTotal: 0,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      if (!resumed) {
        resumeProcesses(paused);
      }
      killWatchdog(watchdog);
    }
  }
  removeTempLink(tempLink);
  throw new Error(
    `não foi possível pausar com segurança após ${MAX_PAUSE_ATTEMPTS} tentativas (descritores de upload ainda abertos: ${JSON.stringify(lastOpenFds.slice(0, 5))}); nenhum arquivo foi removido`,
  );
}

function status() {
  const state = publicState();
  const directVolumeMount = state.kind === "directory" && isSameInode(PUBLIC_UPLOADS, VOLUME_ROOT);
  try {
    let publicFiles = 0;
    let publicBytes = 0;
    let volumeFiles = 0;
    let volumeBytes = 0;
    if (state.kind === "directory" && !directVolumeMount) {
      const tree = collectTree(PUBLIC_UPLOADS);
      publicFiles = tree.files.length;
      publicBytes = tree.files.reduce((sum, f) => sum + f.size, 0);
    }
    if (statSafe(VOLUME_ROOT) && statSafe(VOLUME_ROOT).isDirectory()) {
      const tree = collectTree(VOLUME_ROOT);
      volumeFiles = tree.files.length;
      volumeBytes = tree.files.reduce((sum, f) => sum + f.size, 0);
    }
    return {
      ok: true,
      mode: "status",
      publicState: state,
      directVolumeMount,
      volumeExists: Boolean(statSafe(VOLUME_ROOT)),
      volumeIsDirectory: Boolean(statSafe(VOLUME_ROOT) && statSafe(VOLUME_ROOT).isDirectory()),
      publicFiles,
      publicBytes,
      volumeFiles,
      volumeBytes,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

try {
  if (MODE === "status") {
    process.stdout.write(`${JSON.stringify(status())}\n`);
  } else if (MODE === "apply") {
    process.stdout.write(`${JSON.stringify(apply())}\n`);
  } else {
    process.stdout.write(`${JSON.stringify({ ok: false, error: `modo inválido: ${MODE}` })}\n`);
    process.exitCode = 2;
  }
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`);
  process.exitCode = 1;
}
