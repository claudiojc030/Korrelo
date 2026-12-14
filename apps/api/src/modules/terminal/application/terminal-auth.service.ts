import { Inject, Injectable } from "@nestjs/common";
import cookie from "cookie";
import { TOKEN_SERVICE, type TokenService } from "../../auth/domain/token-service";
import { SESSION_REPOSITORY, type SessionRepository } from "../../auth/domain/session.repository";
import { TOKEN_COOKIE } from "../../auth/presentation/token-cookie";

export interface TerminalAuthIdentity {
  sessionId: string;
  userId: string;
}

export const DEFAULT_TERMINAL_SESSION_CHECK_MS = 5_000;
export const MIN_TERMINAL_SESSION_CHECK_MS = 50;
export const MAX_TERMINAL_SESSION_CHECK_MS = 60_000;

export function readTerminalSessionCheckMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.KORRELO_TERMINAL_SESSION_CHECK_MS ?? "").trim();
  if (!raw) return DEFAULT_TERMINAL_SESSION_CHECK_MS;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) return DEFAULT_TERMINAL_SESSION_CHECK_MS;
  return Math.min(MAX_TERMINAL_SESSION_CHECK_MS, Math.max(MIN_TERMINAL_SESSION_CHECK_MS, value));
}

@Injectable()
export class TerminalAuthService {
  constructor(
    @Inject(TOKEN_SERVICE) private readonly tokenService: TokenService,
    @Inject(SESSION_REPOSITORY) private readonly sessionRepository: SessionRepository,
  ) {}

  extractToken(cookieHeader: string | undefined): string | null {
    if (!cookieHeader) return null;
    try {
      return cookie.parse(cookieHeader)[TOKEN_COOKIE] ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Valida assinatura/claims e confirma que a sessão continua ativa no
   * SQLite. Qualquer erro de banco/parse falha fechado (null).
   */
  async authenticateAccessToken(token: string | null | undefined): Promise<TerminalAuthIdentity | null> {
    if (!token) return null;
    const payload = this.tokenService.verify(token);
    if (!payload?.sid || !payload.sub) return null;
    const active = await this.isSessionActive(payload.sid, payload.sub);
    if (!active) return null;
    return { sessionId: payload.sid, userId: payload.sub };
  }

  async isSessionActive(sessionId: string, userId: string): Promise<boolean> {
    if (!sessionId || !userId) return false;
    try {
      return await this.sessionRepository.isActive(sessionId, userId);
    } catch {
      return false;
    }
  }
}
