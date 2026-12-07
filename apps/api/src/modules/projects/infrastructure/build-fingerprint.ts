import { createHash } from "node:crypto";
import type { DetectedStack } from "@korrelo/shared-types";

/**
 * Fingerprint dos inputs de build de um deploy.
 *
 * Não é assinatura nem prova de origem: é uma identidade LOCAL para decidir
 * se uma imagem já existente foi construída exatamente com o mesmo commit,
 * Dockerfile, .dockerignore e configuração de stack. Se qualquer input mudar,
 * o fingerprint muda e a imagem antiga NÃO pode ser reutilizada.
 *
 * O conteúdo do repositório já é coberto pelo commit SHA. O que o SHA não
 * cobre: Dockerfile gerado/customizado, .dockerignore e a configuração que o
 * Korrelo injeta no build.
 */
export interface BuildFingerprintInput {
  commitSha: string;
  dockerfile: string;
  dockerignore: string;
  stack: DetectedStack;
  /** Versão do contrato de fingerprint. Mudou o algoritmo? Incrementa. */
  version?: number;
}

export function computeBuildFingerprint(input: BuildFingerprintInput): string {
  const payload = {
    v: input.version ?? 1,
    commitSha: input.commitSha,
    dockerfile: input.dockerfile,
    dockerignore: input.dockerignore,
    stack: {
      language: input.stack.language,
      framework: input.stack.framework,
      packageManager: input.stack.packageManager,
      recommendedPort: input.stack.recommendedPort,
      startCommand: input.stack.startCommand,
      buildCommand: input.stack.buildCommand,
      entryPoint: input.stack.entryPoint,
    },
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}
