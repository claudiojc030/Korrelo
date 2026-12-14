import { Inject, Injectable } from "@nestjs/common";
import { REFRESH_TOKEN_REPOSITORY, type RefreshTokenRepository } from "../domain/refresh-token.repository";
import { SESSION_REPOSITORY, type SessionRepository } from "../domain/session.repository";
import { TOKEN_SERVICE, type TokenService } from "../domain/token-service";
import { hashRefreshToken } from "../infrastructure/refresh-token-crypto";
import { SessionRevocationNotifier } from "./session-revocation.notifier";

@Injectable()
export class LogoutUseCase {
  constructor(
    @Inject(REFRESH_TOKEN_REPOSITORY) private readonly refreshTokenRepository: RefreshTokenRepository,
    @Inject(SESSION_REPOSITORY) private readonly sessionRepository: SessionRepository,
    @Inject(TOKEN_SERVICE) private readonly tokenService: TokenService,
    private readonly sessionRevocationNotifier: SessionRevocationNotifier,
  ) {}

  async execute(rawRefreshToken: string | undefined, rawAccessToken?: string): Promise<void> {
    let sessionId: string | null = null;

    if (rawRefreshToken) {
      const stored = await this.refreshTokenRepository
        .findByTokenHash(hashRefreshToken(rawRefreshToken))
        .catch(() => null);
      if (stored) {
        sessionId = stored.sessionId;
        if (!sessionId && stored.revokedAt === null) {
          await this.refreshTokenRepository.save(stored.revoke()).catch(() => undefined);
        }
      }
    }

    if (!sessionId && rawAccessToken) {
      const payload = this.tokenService.verify(rawAccessToken);
      if (payload?.sid) sessionId = payload.sid;
    }

    if (sessionId) {
      await this.sessionRepository.revoke(sessionId).catch(() => false);
      this.sessionRevocationNotifier.notify(sessionId);
    }
  }
}
