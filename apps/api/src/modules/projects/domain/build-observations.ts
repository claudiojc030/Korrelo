/**
 * Extrai observações reais de build dos logs de DeployRecord.
 *
 * O runner sequencial já persiste a linha `[build] telemetria: {...}` em cada
 * DeployRecord. Ler essa telemetria existente evita criar outro armazenamento:
 * builds antigos (inclusive tentativas que falharam em 1024/1280 MB) passam a
 * alimentar o dimensionamento automático assim que o Core atualiza.
 *
 * Puro e tolerante: linha ausente/truncada/JSON inválido é ignorada; nunca
 * inventa medição.
 */
import type { BuildObservation } from "./build-resource-plan";

const TELEMETRY_MARKER = "[build] telemetria:";

interface RawTelemetry {
  outcome?: unknown;
  cancelReason?: unknown;
  diagnosis?: unknown;
  durationMs?: unknown;
  samples?: unknown;
  startedAt?: unknown;
  build?: {
    memoryMb?: unknown;
    profile?: unknown;
  };
  builder?: {
    available?: unknown;
    peakMemoryMb?: unknown;
    cgroupPeakMemoryMb?: unknown;
    anonPeakMb?: unknown;
    maxMemoryMb?: unknown;
  };
}

function finitePositive(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

function finiteNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value;
}

export function extractBuildObservationsFromLogs(
  logs: Array<{ log?: string | null; errorMessage?: string | null; commitHash?: string | null; startedAt?: Date | string | null }>,
): BuildObservation[] {
  const observations: BuildObservation[] = [];
  const seen = new Set<string>();
  for (const record of logs) {
    // Falha do build sequencial pode guardar a telemetria só no errorMessage
    // (o runner lança o erro antes de o DeployRecord anexar o log de build).
    const rawLog = `${String(record.log ?? "")}\n${String(record.errorMessage ?? "")}`;
    if (!rawLog.includes(TELEMETRY_MARKER)) continue;
    const lines = rawLog.split(/\r?\n/);
    for (const line of lines) {
      if (!line.includes(TELEMETRY_MARKER)) continue;
      let from = 0;
      while (true) {
        const index = line.indexOf(TELEMETRY_MARKER, from);
        if (index < 0) break;
        from = index + TELEMETRY_MARKER.length;
        const rest = line.slice(from).trimStart();
        if (!rest.startsWith("{")) continue;
        const candidate = rest.trim();
        let parsed: RawTelemetry;
        try {
          parsed = JSON.parse(candidate) as RawTelemetry;
        } catch {
          const lastBrace = candidate.lastIndexOf("}");
          if (lastBrace <= 0) continue;
          try {
            parsed = JSON.parse(candidate.slice(0, lastBrace + 1)) as RawTelemetry;
          } catch {
            continue;
          }
        }
        const build = parsed.build ?? {};
        const builder = parsed.builder ?? {};
        const memoryLimitMb =
          finitePositive(build.memoryMb) ??
          finitePositive(builder.maxMemoryMb) ??
          0;
        if (memoryLimitMb <= 0) continue;
        const peakMb =
          finitePositive(builder.peakMemoryMb) ??
          finitePositive(builder.cgroupPeakMemoryMb) ??
          null;
        const anonPeakMb = finitePositive(builder.anonPeakMb);
        const outcomeRaw = String(parsed.outcome ?? "");
        const outcome: BuildObservation["outcome"] =
          outcomeRaw === "completed" || outcomeRaw === "failed" || outcomeRaw === "cancelled"
            ? outcomeRaw
            : "failed";
        const rawDiagnosis =
          typeof parsed.diagnosis === "string" ? parsed.diagnosis.trim() : "";
        const diagnosis =
          rawDiagnosis && rawDiagnosis !== "none" && rawDiagnosis !== "unknown"
            ? rawDiagnosis
            : null;
        const startedAt =
          typeof parsed.startedAt === "string"
            ? parsed.startedAt
            : record.startedAt instanceof Date
              ? record.startedAt.toISOString()
              : typeof record.startedAt === "string"
                ? record.startedAt
                : null;
        const key = `${startedAt ?? "?"}|${memoryLimitMb}|${peakMb ?? "?"}|${outcome}|${diagnosis ?? ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const samples = finiteNumber(parsed.samples);
        observations.push({
          source: "deploy-telemetry",
          at: startedAt,
          commitSha: record.commitHash ? String(record.commitHash) : null,
          memoryLimitMb,
          peakMb,
          anonPeakMb,
          outcome,
          diagnosis,
          durationMs: finiteNumber(parsed.durationMs),
          samples: samples !== null ? Math.max(0, Math.round(samples)) : undefined,
          confidence:
            outcome === "completed" && diagnosis === null
              ? peakMb !== null && (samples ?? 0) >= 2
                ? "medium"
                : "low"
              : "low",
        });
      }
    }
  }
  return observations;
}
