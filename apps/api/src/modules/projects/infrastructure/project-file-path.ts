import { BadRequestException, NotFoundException } from "@nestjs/common";
import { promises as fs, constants as fsConstants } from "node:fs";
import * as path from "node:path";
import { apiError } from "../../../infrastructure/api-error";

// Arquivos que o Korrelo gera e que guardam segredo ou configuração interna.
// Nunca ficam navegáveis/editáveis por aqui, mesmo que o usuário peça o
// caminho exato. Bloqueio por segmento, case-insensitive.
const BLOCKED_SEGMENTS = new Set([".git", ".env", ".env.korrelo", "docker-compose.korrelo.yml"]);
const BLOCKED_PREFIXES = ["docker-compose.korrelo."];

export type ProjectEntryKind = "any" | "file" | "directory";

export interface SafeProjectEntry {
  root: string;
  path: string;
  stat: Awaited<ReturnType<typeof fs.lstat>>;
}

function invalidPath(): BadRequestException {
  return new BadRequestException(apiError("INVALID_PATH", "Caminho inválido."));
}

function blockedPath(): BadRequestException {
  return new BadRequestException(apiError("FILE_PATH_BLOCKED", "Esse arquivo não pode ser acessado por aqui."));
}

function parseRelativePath(relativePath: string): string[] {
  if (typeof relativePath !== "string" || relativePath.includes("\u0000")) {
    throw invalidPath();
  }
  // Trata \ como separador em todas as plataformas para pegar traversal
  // Windows/Linux de forma uniforme.
  const raw = relativePath.replace(/\\/g, "/");
  if (
    raw.startsWith("/") ||
    raw.startsWith("//") ||
    /^[A-Za-z]:/.test(raw) ||
    path.posix.isAbsolute(raw) ||
    path.win32.isAbsolute(relativePath)
  ) {
    throw invalidPath();
  }
  const segments: string[] = [];
  for (const segment of raw.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") throw invalidPath();
    const lower = segment.toLowerCase();
    if (
      BLOCKED_SEGMENTS.has(lower) ||
      lower.startsWith(".env.") ||
      BLOCKED_PREFIXES.some((prefix) => lower.startsWith(prefix))
    ) {
      throw blockedPath();
    }
    segments.push(segment);
  }
  return segments;
}

// Resolve lexicalmente um caminho relativo seguro (sem tocar no filesystem).
// A contenção real (links/junctions/realpath) é feita em resolveSafeProjectEntry.
export function resolveSafeProjectPath(workspaceRoot: string, relativePath: string): string {
  const segments = parseRelativePath(relativePath);
  const resolved = path.resolve(workspaceRoot, ...segments);
  const rootResolved = path.resolve(workspaceRoot);
  const relative = path.relative(rootResolved, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw invalidPath();
  return resolved;
}

function isInsideRoot(realRoot: string, candidate: string): boolean {
  const relative = path.relative(realRoot, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Valida e resolve um caminho do editor usando lstat por componente,
 * rejeitando qualquer symlink/junction (inclusive pendente ou intermediário),
 * e confirma via realpath que o alvo está dentro da raiz autorizada.
 */
export async function resolveSafeProjectEntry(
  workspaceRoot: string,
  relativePath: string,
  kind: ProjectEntryKind = "any",
): Promise<SafeProjectEntry> {
  const segments = parseRelativePath(relativePath);
  const rootResolved = path.resolve(workspaceRoot);
  let realRoot: string;
  try {
    realRoot = await fs.realpath(rootResolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new NotFoundException(apiError("PROJECT_WORKSPACE_NOT_FOUND", "Workspace do projeto não encontrado."));
    }
    throw error;
  }
  const rootStat = await fs.stat(realRoot).catch(() => null);
  if (!rootStat || !rootStat.isDirectory()) {
    throw new NotFoundException(apiError("PROJECT_WORKSPACE_NOT_FOUND", "Workspace do projeto não encontrado."));
  }

  let current = realRoot;
  let currentStat = rootStat;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new NotFoundException(apiError("FILE_NOT_FOUND", "Arquivo não encontrado."));
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw blockedPath();
    }
    currentStat = stat;
  }

  let realTarget: string;
  try {
    realTarget = await fs.realpath(current);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") throw blockedPath();
    throw error;
  }
  if (!isInsideRoot(realRoot, realTarget)) throw blockedPath();

  if (kind === "file") {
    if (currentStat.isDirectory()) {
      throw new BadRequestException(apiError("PATH_IS_DIRECTORY", "Esse caminho é uma pasta, não um arquivo."));
    }
    if (!currentStat.isFile()) {
      throw blockedPath();
    }
  } else if (kind === "directory") {
    if (!currentStat.isDirectory()) {
      throw new BadRequestException(apiError("PATH_IS_NOT_DIRECTORY", "Esse caminho não é uma pasta."));
    }
  }

  return { root: realRoot, path: realTarget, stat: currentStat };
}

export function noFollowFlag(): number {
  return fsConstants.O_NOFOLLOW ?? 0;
}

export async function openRegularFileNoFollow(
  filePath: string,
  flags: number,
): Promise<Awaited<ReturnType<typeof fs.open>>> {
  const handle = await fs.open(filePath, flags | noFollowFlag());
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      await handle.close().catch(() => undefined);
      throw blockedPath();
    }
    return handle;
  } catch (error) {
    if (error instanceof BadRequestException) throw error;
    await handle.close().catch(() => undefined);
    throw error;
  }
}
