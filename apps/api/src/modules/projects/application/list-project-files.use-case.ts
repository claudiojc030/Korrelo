import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { promises as fs } from "node:fs";
import { apiError } from "../../../infrastructure/api-error";
import { PROJECT_REPOSITORY, type ProjectRepository } from "../domain/project.repository";
import { getProjectWorkspacePath } from "../infrastructure/workspace-paths";
import { resolveSafeProjectEntry } from "../infrastructure/project-file-path";

export interface ProjectFileEntry {
  name: string;
  isDirectory: boolean;
}

const HIDDEN_TOP_LEVEL = new Set([".git", "node_modules"]);

@Injectable()
export class ListProjectFilesUseCase {
  constructor(@Inject(PROJECT_REPOSITORY) private readonly projectRepository: ProjectRepository) {}

  async execute(projectId: string, relativePath: string): Promise<ProjectFileEntry[]> {
    const project = await this.projectRepository.findById(projectId);
    if (!project) {
      throw new NotFoundException(apiError("PROJECT_NOT_FOUND", `Projeto ${projectId} não encontrado`));
    }

    const workspaceRoot = getProjectWorkspacePath(projectId);
    const entry = await resolveSafeProjectEntry(workspaceRoot, relativePath, "directory");

    const entries = await fs.readdir(entry.path, { withFileTypes: true });
    return entries
      .filter((item) => !item.isSymbolicLink())
      .filter((item) => !HIDDEN_TOP_LEVEL.has(item.name) && !item.name.startsWith(".env"))
      .map((item) => ({ name: item.name, isDirectory: item.isDirectory() }))
      .sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }
}
