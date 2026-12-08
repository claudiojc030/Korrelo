import { Injectable } from "@nestjs/common";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { getProjectSecretsDir } from "./workspace-paths";
import { STAGING_ENV_PREFIX } from "../domain/staging-config";

const MARKER_FILENAME = ".env-applied.json";

export interface EnvApplyMarker {
  fingerprint: string;
  jobId: string | null;
  appliedAt: string;
}

export interface EnvValue {
  key: string;
  value: string;
}

/**
 * Fingerprint canônico das variáveis de PRODUÇÃO (as de staging usam o
 * prefixo reservado e nunca entram no container comercial). Ordena por chave
 * para que a ordem de digitação no painel não mude o hash.
 */
export function computeEnvFingerprint(vars: EnvValue[]): string {
  const canonical = vars
    .filter((entry) => !entry.key.startsWith(STAGING_ENV_PREFIX))
    .slice()
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((entry) => `${entry.key}=${entry.value}`)
    .join("\n");
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Persistência mínima do que foi COMPROVADAMENTE aplicado ao container.
 *
 * O arquivo de segredos é escrito ANTES do build; por isso ele não serve como
 * prova de aplicação. O marcador só é gravado depois que a promoção e o health
 * check de produção passam. Guarda apenas o hash - nunca os valores.
 */
@Injectable()
export class EnvApplyStateStore {
  private markerPath(projectId: string): string {
    return path.join(getProjectSecretsDir(projectId), MARKER_FILENAME);
  }

  async read(projectId: string): Promise<EnvApplyMarker | null> {
    try {
      const raw = await fs.readFile(this.markerPath(projectId), "utf-8");
      const parsed = JSON.parse(raw) as Partial<EnvApplyMarker>;
      if (typeof parsed.fingerprint !== "string" || parsed.fingerprint.length === 0) {
        return null;
      }
      return {
        fingerprint: parsed.fingerprint,
        jobId: typeof parsed.jobId === "string" ? parsed.jobId : null,
        appliedAt: typeof parsed.appliedAt === "string" ? parsed.appliedAt : new Date(0).toISOString(),
      };
    } catch {
      return null;
    }
  }

  async write(projectId: string, marker: EnvApplyMarker): Promise<void> {
    const dir = getProjectSecretsDir(projectId);
    await fs.mkdir(dir, { recursive: true });
    const target = this.markerPath(projectId);
    await fs.writeFile(target, JSON.stringify(marker), { encoding: "utf-8", mode: 0o600 });
    try {
      await fs.chmod(target, 0o600);
    } catch {
      // best effort em plataformas sem chmod
    }
  }
}
