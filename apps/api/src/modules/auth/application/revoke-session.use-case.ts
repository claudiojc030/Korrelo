import { ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { apiError } from "../../../infrastructure/api-error";
import { SESSION_REPOSITORY, type SessionRepository } from "../domain/session.repository";
import { SessionRevocationNotifier } from "./session-revocation.notifier";

@Injectable()
export class RevokeSessionUseCase {
  constructor(
    @Inject(SESSION_REPOSITORY) private readonly sessionRepository: SessionRepository,
    private readonly sessionRevocationNotifier: SessionRevocationNotifier,
  ) {}

  async execute(userId: string, sessionId: string): Promise<void> {
    const session = await this.sessionRepository.findById(sessionId);
    if (!session) {
      throw new NotFoundException(apiError("SESSION_NOT_FOUND", "Sessão não encontrada."));
    }
    if (session.userId !== userId) {
      throw new ForbiddenException(apiError("SESSION_NOT_OWNED", "Essa sessão não pertence a esta conta."));
    }

    if (session.revokedAt === null) {
      await this.sessionRepository.revoke(session.id);
    }
    this.sessionRevocationNotifier.notify(session.id);
  }
}
