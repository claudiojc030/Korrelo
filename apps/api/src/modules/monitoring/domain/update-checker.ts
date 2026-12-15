export const UPDATE_CHECKER = Symbol("UPDATE_CHECKER");

export type UpdateChannel = "stable" | "candidate";

export interface ReleaseMetadata {
  version: string;
  channel: UpdateChannel;
  description: string;
  changes: string[];
  minCompatibility: string | null;
  runtime: { node: string };
  requiresMigrations: boolean;
  securityUpdate: boolean;
  specialInstructions: string[];
  rollbackLimitations: string | null;
}

export interface ReleaseCompatibility {
  compatible: boolean;
  minFromVersion: string | null;
  node: string;
  reasons: string[];
}

export interface UpdateStatus {
  checked: boolean;
  currentCommit: string | null;
  remoteCommit: string | null;
  commitsBehind: number;
  updateAvailable: boolean;
  /** Versão/tag instalada derivada da tag Git que aponta para o HEAD. */
  installedVersion?: string | null;
  installedTag?: string | null;
  /** Versão/tag candidata resolvida e verificada a partir de tag assinada. */
  availableVersion?: string | null;
  availableTag?: string | null;
  /** Canal efetivo (stable por padrão; candidate exige opt-in local explícito). */
  channel?: UpdateChannel;
  summary?: string | null;
  securityUpdate?: boolean;
  requiresMigrations?: boolean;
  specialInstructions?: string[];
  rollbackLimitations?: string | null;
  compatibility?: ReleaseCompatibility | null;
  metadata?: ReleaseMetadata | null;
  trust?: { verified: boolean; signer: string } | null;
  /** Motivo de bloqueio/falha fechada (sem oferta de atualização). */
  reason?: string | null;
}

export interface UpdateChecker {
  check(): Promise<UpdateStatus>;
  /**
   * Commit LOCAL do checkout, sem rede (null se não der para ler).
   *
   * Serve para invalidar o cache da checagem: quando o self-update muda o
   * HEAD, o "quantos commits estou atrás" muda junto - e o valor em cache
   * viraria um "atualização disponível" FALSO.
   */
  localCommit?(): Promise<string | null>;
}
