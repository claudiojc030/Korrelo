import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { apiError } from "../../../infrastructure/api-error";
import { ENV_VAR_REPOSITORY, type EnvVarInput, type EnvVarRepository } from "../domain/env-var.repository";
import { PROJECT_REPOSITORY, type ProjectRepository } from "../domain/project.repository";
import type { EnvVar } from "../domain/env-var.entity";

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface SetEnvVarsResult {
  vars: EnvVar[];
  changed: boolean;
}

function sameVars(current: EnvVar[], next: EnvVarInput[]): boolean {
  if (current.length !== next.length) return false;
  const byKey = new Map(current.map((entry) => [entry.key, entry.value]));
  return next.every((entry) => byKey.get(entry.key) === entry.value);
}

@Injectable()
export class SetEnvVarsUseCase {
  constructor(
    @Inject(ENV_VAR_REPOSITORY) private readonly repository: EnvVarRepository,
    @Inject(PROJECT_REPOSITORY) private readonly projectRepository: ProjectRepository,
  ) {}

  async execute(projectId: string, vars: EnvVarInput[]): Promise<SetEnvVarsResult> {
    const project = await this.projectRepository.findById(projectId);
    if (!project) {
      throw new NotFoundException(apiError("PROJECT_NOT_FOUND", `Projeto ${projectId} não encontrado`));
    }

    const seenKeys = new Set<string>();
    for (const v of vars) {
      if (!KEY_PATTERN.test(v.key)) {
        throw new BadRequestException(
          apiError(
            "ENV_VAR_KEY_INVALID",
            `Nome de variável inválido: "${v.key}". Use apenas letras, números e _ (sem começar com número).`,
          ),
        );
      }
      if (seenKeys.has(v.key)) {
        throw new BadRequestException(apiError("ENV_VAR_DUPLICATE", `Variável duplicada: "${v.key}".`));
      }
      seenKeys.add(v.key);
    }

    const current = await this.repository.findByProjectId(projectId);
    if (sameVars(current, vars)) {
      return { vars: current, changed: false };
    }

    const stored = await this.repository.replaceAll(projectId, vars);
    return { vars: stored, changed: true };
  }
}
