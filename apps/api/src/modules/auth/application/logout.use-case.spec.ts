import { LogoutUseCase } from "./logout.use-case";
import { SessionRevocationNotifier } from "./session-revocation.notifier";
import type { RefreshTokenRepository } from "../domain/refresh-token.repository";
import type { SessionRepository } from "../domain/session.repository";
import type { TokenService } from "../domain/token-service";

describe("LogoutUseCase", () => {
  function setup() {
    const refreshRepo: RefreshTokenRepository = {
      findByTokenHash: jest.fn().mockResolvedValue({
        id: "rt1",
        sessionId: "s1",
        revokedAt: null,
        revoke: jest.fn(),
      }),
      findById: jest.fn(),
      save: jest.fn().mockResolvedValue(undefined),
      revokeIfActive: jest.fn(),
    } as unknown as RefreshTokenRepository;
    const sessionRepo: SessionRepository = {
      create: jest.fn(),
      findById: jest.fn(),
      findActiveByUserId: jest.fn(),
      isActive: jest.fn(),
      extendIfActive: jest.fn(),
      revoke: jest.fn().mockResolvedValue(true),
    };
    const tokenService: TokenService = {
      sign: jest.fn(),
      verify: jest.fn().mockReturnValue({ sub: "u1", username: "admin", sid: "s-access", jti: "j1" }),
    };
    const notifier = new SessionRevocationNotifier();
    const notified: string[] = [];
    notifier.onRevoke((sid) => notified.push(sid));
    const useCase = new LogoutUseCase(refreshRepo, sessionRepo, tokenService, notifier);
    return { useCase, refreshRepo, sessionRepo, tokenService, notified };
  }

  it("revoga a sessão inteira pelo refresh token e notifica terminais locais", async () => {
    const { useCase, sessionRepo, notified } = setup();
    await useCase.execute("raw-refresh-token");
    expect(sessionRepo.revoke).toHaveBeenCalledWith("s1");
    expect(notified).toEqual(["s1"]);
  });

  it("revoga a sessão pelo access token quando o refresh cookie não está presente", async () => {
    const { useCase, sessionRepo, tokenService, notified } = setup();
    await useCase.execute(undefined, "access-token");
    expect(tokenService.verify).toHaveBeenCalledWith("access-token");
    expect(sessionRepo.revoke).toHaveBeenCalledWith("s-access");
    expect(notified).toEqual(["s-access"]);
  });
});
