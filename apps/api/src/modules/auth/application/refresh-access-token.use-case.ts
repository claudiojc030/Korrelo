import { Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import { apiError } from "../../../infrastructure/api-error";
import { USER_REPOSITORY, type UserRepository } from "../domain/user.repository";
import { REFRESH_TOKEN_REPOSITORY, type RefreshTokenRepository } from "../domain/refresh-token.repository";
import { SESSION_REPOSITORY, type SessionRepository } from "../domain/session.repository";
import { TOKEN_SERVICE, type TokenService } from "../domain/token-service";
import { RefreshToken } from "../domain/refresh-token.entity";
import { generateRefreshToken, hashRefreshToken, REFRESH_TOKEN_TTL_DAYS } from "../infrastructure/refresh-token-crypto";

export interface RefreshResult {
  accessToken: string;
  // null quando essa chamada só ganhou um access token novo dentro da janela
  // de graça de reuso (ver RefreshToken.wasJustReplacedWithinGrace) - nesse
  // caso não existe refresh token novo pra setar cookie nenhum, o cookie que
  // já está no navegador (setado pela requisição que venceu a corrida) continua valendo.
  refreshToken: string | null;
  username: string;
}

@Injectable()
export class RefreshAccessTokenUseCase {
  constructor(
    @Inject(USER_REPOSITORY) private readonly userRepository: UserRepository,
    @Inject(REFRESH_TOKEN_REPOSITORY) private readonly refreshTokenRepository: RefreshTokenRepository,
    @Inject(SESSION_REPOSITORY) private readonly sessionRepository: SessionRepository,
    @Inject(TOKEN_SERVICE) private readonly tokenService: TokenService,
  ) {}

  async execute(
    rawToken: string,
    userAgent: string | null = null,
    ipAddress: string | null = null,
  ): Promise<RefreshResult> {
    const stored = await this.refreshTokenRepository.findByTokenHash(hashRefreshToken(rawToken));
    if (!stored) {
      throw new UnauthorizedException(apiError("SESSION_EXPIRED", "Sessão expirada. Faça login novamente."));
    }

    if (!stored.isValid()) {
      // Corrida entre requisições concorrentes: se esse token específico
      // acabou de ser rotacionado por OUTRA requisição (dentro da janela de
      // graça), só emite um access token novo da mesma sessão, sem mexer no
      // refresh token vencedor.
      if (stored.wasJustReplacedWithinGrace() && stored.replacedByTokenHash) {
        const replacement = await this.refreshTokenRepository.findByTokenHash(stored.replacedByTokenHash);
        if (replacement?.isValid() && replacement.sessionId) {
          const active = await this.isSessionActive(replacement.sessionId, replacement.userId);
          if (active) {
            const user = await this.userRepository.findById(replacement.userId);
            if (user) {
              const accessToken = this.tokenService.sign({
                sub: user.id,
                username: user.username,
                sid: replacement.sessionId,
              });
              return { accessToken, refreshToken: null, username: user.username };
            }
          }
        }
      }
      throw new UnauthorizedException(apiError("SESSION_EXPIRED", "Sessão expirada. Faça login novamente."));
    }

    if (!stored.sessionId) {
      throw new UnauthorizedException(apiError("SESSION_EXPIRED", "Sessão expirada. Faça login novamente."));
    }
    const active = await this.isSessionActive(stored.sessionId, stored.userId);
    if (!active) {
      throw new UnauthorizedException(apiError("SESSION_EXPIRED", "Sessão expirada. Faça login novamente."));
    }

    const user = await this.userRepository.findById(stored.userId);
    if (!user) {
      throw new UnauthorizedException(apiError("SESSION_EXPIRED", "Sessão expirada. Faça login novamente."));
    }

    const refreshToken = generateRefreshToken();
    const refreshTokenHash = hashRefreshToken(refreshToken);

    // Revogação atômica (WHERE revokedAt IS NULL) ANTES de persistir o token
    // novo: impede refresh tokens órfãos em corrida de sub-requisições.
    const won = await this.refreshTokenRepository.revokeIfActive(stored.id, refreshTokenHash);
    if (!won) {
      const winner = await this.refreshTokenRepository.findById(stored.id);
      const actual = winner?.replacedByTokenHash
        ? await this.refreshTokenRepository.findByTokenHash(winner.replacedByTokenHash)
        : null;
      if (actual?.isValid() && actual.sessionId) {
        if (!(await this.isSessionActive(actual.sessionId, actual.userId))) {
          throw new UnauthorizedException(apiError("SESSION_EXPIRED", "Sessão expirada. Faça login novamente."));
        }
        const accessToken = this.tokenService.sign({
          sub: user.id,
          username: user.username,
          sid: actual.sessionId,
        });
        return { accessToken, refreshToken: null, username: user.username };
      }
      throw new UnauthorizedException(apiError("SESSION_EXPIRED", "Sessão expirada. Faça login novamente."));
    }

    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);
    // Mantém a MESMA sessão; se ela foi revogada nesse meio-tempo, falha
    // fechado e não cria refresh token novo.
    const extended = await this.sessionRepository
      .extendIfActive(stored.sessionId, stored.userId, expiresAt)
      .catch(() => false);
    if (!extended) {
      throw new UnauthorizedException(apiError("SESSION_EXPIRED", "Sessão expirada. Faça login novamente."));
    }

    try {
      await this.refreshTokenRepository.save(
        RefreshToken.create(
          user.id,
          refreshTokenHash,
          expiresAt,
          userAgent ?? stored.userAgent,
          ipAddress ?? stored.ipAddress,
          stored.sessionId,
        ),
      );
    } catch (error) {
      await this.sessionRepository.revoke(stored.sessionId).catch(() => false);
      throw error;
    }
    const accessToken = this.tokenService.sign({
      sub: user.id,
      username: user.username,
      sid: stored.sessionId,
    });

    return { accessToken, refreshToken, username: user.username };
  }

  private async isSessionActive(sessionId: string, userId: string): Promise<boolean> {
    try {
      return await this.sessionRepository.isActive(sessionId, userId);
    } catch {
      return false;
    }
  }
}
