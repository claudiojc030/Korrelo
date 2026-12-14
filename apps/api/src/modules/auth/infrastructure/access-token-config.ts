export const JWT_ISSUER = "korrelo";
export const JWT_AUDIENCE = "korrelo-core";
export const JWT_ALGORITHM = "HS256" as const;
export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const MIN_ACCESS_TOKEN_TTL_SECONDS = 60;
export const MAX_ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600 };

/**
 * Lê e valida JWT_EXPIRES_IN. Default seguro: 15m. Formatos aceitos:
 * segundos inteiros ou <n>s / <n>m / <n>h, entre 60s e 15m.
 * Configuração ausente usa 15m; valor inválido/longo demais falha fechado.
 */
export function readAccessTokenTtlSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.JWT_EXPIRES_IN ?? "").trim();
  if (!raw) return DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
  const match = /^([1-9]\d*)(s|m|h)?$/.exec(raw);
  if (!match) {
    throw new Error(
      "JWT_EXPIRES_IN inválido: use segundos ou <n>s/<n>m/<n>h entre 60s e 15m",
    );
  }
  const amount = Number.parseInt(match[1], 10);
  const unit = match[2] ?? "s";
  const seconds = amount * UNIT_SECONDS[unit];
  if (
    !Number.isSafeInteger(seconds) ||
    seconds < MIN_ACCESS_TOKEN_TTL_SECONDS ||
    seconds > MAX_ACCESS_TOKEN_TTL_SECONDS
  ) {
    throw new Error(
      `JWT_EXPIRES_IN fora do limite permitido (${MIN_ACCESS_TOKEN_TTL_SECONDS}s a ${MAX_ACCESS_TOKEN_TTL_SECONDS}s)`,
    );
  }
  return seconds;
}
