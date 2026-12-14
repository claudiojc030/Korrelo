import { Inject, Injectable } from "@nestjs/common";
import { TOKEN_SERVICE, type TokenService } from "../domain/token-service";
import { REFRESH_TOKEN_REPOSITORY, type RefreshTokenRepository } from "../domain/refresh-token.repository";
import { SESSION_REPOSITORY, type SessionRepository } from "../domain/session.repository";
import { Session } from "../domain/session.entity";
import { RefreshToken } from "../domain/refresh-token.entity";
import { generateRefreshToken, hashRefreshToken, REFRESH_TOKEN_TTL_DAYS } from "../infrastructure/refresh-token-crypto";

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

// Emite o par access+refresh para uma NOVA sessão. A rotação mantém o mesmo
// Session.id (ver RefreshAccessTokenUseCase); o id do RefreshToken é apenas
// a identidade daquele refresh individual.
@Injectable()
export class TokenPairIssuer {
  constructor(
    @Inject(TOKEN_SERVICE) private readonly tokenService: TokenService,
    @Inject(REFRESH_TOKEN_REPOSITORY) private readonly refreshTokenRepository: RefreshTokenRepository,
    @Inject(SESSION_REPOSITORY) private readonly sessionRepository: SessionRepository,
  ) {}

  async issue(
    userId: string,
    username: string,
    userAgent: string | null = null,
    ipAddress: string | null = null,
  ): Promise<TokenPair> {
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);
    const session = await this.sessionRepository.create(
      Session.create(userId, userAgent, ipAddress, expiresAt),
    );

    const accessToken = this.tokenService.sign({ sub: userId, username, sid: session.id });
    const refreshToken = generateRefreshToken();
    await this.refreshTokenRepository.save(
      RefreshToken.create(
        userId,
        hashRefreshToken(refreshToken),
        expiresAt,
        userAgent,
        ipAddress,
        session.id,
      ),
    );

    return { accessToken, refreshToken };
  }
}
