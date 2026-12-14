import * as path from "node:path";

function getWorkspaceDir(): string {
  return process.env.KORRELO_WORKSPACE_DIR ?? path.join(process.cwd(), "workspace");
}

export function getProjectWorkspacePath(projectId: string): string {
  return path.join(getWorkspaceDir(), projectId);
}

/**
 * Diretório do arquivo de ambiente do projeto - FORA do diretório do
 * projeto (e, portanto, fora do contexto de build).
 */
export function getProjectSecretsDir(projectId: string): string {
  return path.join(getWorkspaceDir(), `${projectId}-secrets`);
}

export function getProjectSecretsPath(projectId: string): string {
  return path.join(getProjectSecretsDir(projectId), ".env.korrelo");
}

export function getProjectStagingSecretsPath(projectId: string): string {
  return path.join(getProjectSecretsDir(projectId), ".env.korrelo.staging");
}
