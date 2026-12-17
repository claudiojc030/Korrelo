/**
 * MANIFESTO DE BUILD EM ETAPAS PARA LOW MEMORY.
 *
 * O projeto opta por etapas cacheaveis (ex.: compile/generate/lint/typecheck)
 * declarando `.korrelo-build.json` na raiz do checkout. O Korrelo le o
 * manifesto no host (nunca dentro da imagem) e executa cada target do
 * Dockerfile em um buildx separado, com cache persistente no builder isolado.
 *
 * O cache do BuildKit e content-addressed: cada camada fica vinculada ao
 * conteudo do commit, dependencias, Dockerfile/.dockerignore e build args
 * efetivos. O manifesto apenas lista os targets e os nomes de etapa.
 */

export interface LowMemoryStagedBuildStage {
  name: string;
  target: string;
}

export interface LowMemoryStagedBuildConfig {
  version: 1;
  stages: LowMemoryStagedBuildStage[];
  finalTarget: string | null;
}

export const LOW_MEMORY_STAGED_MANIFEST_FILE = ".korrelo-build.json";
const MAX_STAGES = 12;
const STAGE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const DOCKER_TARGET_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function invalid(message: string): never {
  throw new Error(message);
}

/**
 * Valida o documento JSON do `.korrelo-build.json`.
 *
 * Retorna null quando o arquivo nao declara `lowMemory.staged=true` (o
 * projeto nao optou pelo build em etapas). Quando optou, qualquer campo
 * invalido falha fechado - nunca adivinha um target.
 */
export function parseLowMemoryStagedBuildManifest(raw: unknown): LowMemoryStagedBuildConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    invalid("manifesto precisa ser um objeto JSON");
  }
  const doc = raw as Record<string, unknown>;
  const lowMemory = doc.lowMemory;
  if (!lowMemory || typeof lowMemory !== "object" || Array.isArray(lowMemory)) return null;
  const section = lowMemory as Record<string, unknown>;
  if (section.staged !== true) return null;

  if (doc.version !== 1) invalid("version precisa ser 1");
  const rawStages = section.stages;
  if (!Array.isArray(rawStages) || rawStages.length === 0) {
    invalid("lowMemory.stages precisa ser uma lista nao vazia");
  }
  if (rawStages.length > MAX_STAGES) {
    invalid(`lowMemory.stages excede o maximo de ${MAX_STAGES} etapas`);
  }
  const stages: LowMemoryStagedBuildStage[] = [];
  const names = new Set<string>();
  const targets = new Set<string>();
  for (const item of rawStages) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      invalid("cada etapa precisa ser um objeto { name, target }");
    }
    const entry = item as Record<string, unknown>;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const target = typeof entry.target === "string" ? entry.target.trim() : "";
    if (!STAGE_NAME_RE.test(name)) invalid(`nome de etapa invalido: ${JSON.stringify(entry.name)}`);
    if (!DOCKER_TARGET_RE.test(target)) invalid(`target de etapa invalido: ${JSON.stringify(entry.target)}`);
    if (names.has(name)) invalid(`etapa duplicada: ${name}`);
    if (targets.has(target)) invalid(`target duplicado: ${target}`);
    names.add(name);
    targets.add(target);
    stages.push({ name, target });
  }

  let finalTarget: string | null = null;
  if (section.finalTarget !== undefined && section.finalTarget !== null) {
    if (typeof section.finalTarget !== "string" || !DOCKER_TARGET_RE.test(section.finalTarget.trim())) {
      invalid("lowMemory.finalTarget invalido");
    }
    finalTarget = section.finalTarget.trim();
  }
  return { version: 1, stages, finalTarget };
}

export interface LowMemoryBuildStageInvocation {
  name: string;
  target: string | null;
  phase: "cacheonly" | "final";
}
