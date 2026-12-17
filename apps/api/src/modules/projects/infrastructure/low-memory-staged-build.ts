import { promises as fs } from "node:fs";
import * as path from "node:path";
import {
  LOW_MEMORY_STAGED_MANIFEST_FILE,
  parseLowMemoryStagedBuildManifest,
  type LowMemoryStagedBuildConfig,
} from "../domain/low-memory-staged-build";

/**
 * Leitura somente-leitura do manifesto de build em etapas no checkout do
 * projeto. Arquivo ausente = projeto nao optou (retorna null). Arquivo
 * presente e invalido = erro explicito para o chamador bloquear o deploy antes
 * de qualquer build/container.
 */
export async function readLowMemoryStagedBuildConfig(
  projectPath: string,
): Promise<LowMemoryStagedBuildConfig | null> {
  const filePath = path.join(projectPath, LOW_MEMORY_STAGED_MANIFEST_FILE);
  let rawText: string;
  try {
    rawText = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw new Error(
      `nao foi possivel ler ${LOW_MEMORY_STAGED_MANIFEST_FILE}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(
      `${LOW_MEMORY_STAGED_MANIFEST_FILE} nao e JSON valido: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return parseLowMemoryStagedBuildManifest(parsed);
}
