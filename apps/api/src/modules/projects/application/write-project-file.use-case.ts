import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { constants as fsConstants } from "node:fs";
import { apiError } from "../../../infrastructure/api-error";
import { PROJECT_REPOSITORY, type ProjectRepository } from "../domain/project.repository";
import { getProjectWorkspacePath } from "../infrastructure/workspace-paths";
import { openRegularFileNoFollow, resolveSafeProjectEntry } from "../infrastructure/project-file-path";

const MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024;

@Injectable()
export class WriteProjectFileUseCase {
  constructor(@Inject(PROJECT_REPOSITORY) private readonly projectRepository: ProjectRepository) {}

  async execute(projectId: string, relativePath: string, content: string): Promise<void> {
    const project = await this.projectRepository.findById(projectId);
    if (!project) {
      throw new NotFoundException(apiError("PROJECT_NOT_FOUND", `Projeto ${projectId} não encontrado`));
    }
    if (Buffer.byteLength(content, "utf-8") > MAX_FILE_SIZE_BYTES) {
      throw new BadRequestException(apiError("CONTENT_TOO_LARGE", "Conteúdo grande demais pra salvar aqui (limite 2MB)."));
    }

    const workspaceRoot = getProjectWorkspacePath(projectId);
    const entry = await resolveSafeProjectEntry(workspaceRoot, relativePath, "file");

    // Sobrescreve apenas arquivo regular existente; abre sem O_TRUNC e sem
    // seguir symlink no componente final (O_NOFOLLOW quando suportado).
    const handle = await openRegularFileNoFollow(entry.path, fsConstants.O_WRONLY);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new BadRequestException(apiError("FILE_NOT_FOUND", "Arquivo não encontrado."));
      }
      await handle.truncate(0);
      await handle.writeFile(content, "utf-8");
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
}
