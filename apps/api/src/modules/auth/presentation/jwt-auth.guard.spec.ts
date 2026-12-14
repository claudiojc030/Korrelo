import { ServiceUnavailableException, UnauthorizedException, type ExecutionContext } from "@nestjs/common";
import type { Reflector } from "@nestjs/core";
import { JwtAuthGuard } from "./jwt-auth.guard";
import type { TokenService } from "../domain/token-service";
import type { SessionRepository } from "../domain/session.repository";

function buildContext(headers: Record<string, string>): ExecutionContext {
  const request: { headers: Record<string, string>; user?: unknown } = { headers };
  return {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => jest.fn(),
    getClass: () => jest.fn(),
  } as unknown as ExecutionContext;
}

function fakeSessions(active = true): SessionRepository {
  return {
    create: jest.fn(),
    findById: jest.fn(),
    findActiveByUserId: jest.fn(),
    isActive: jest.fn().mockResolvedValue(active),
    extendIfActive: jest.fn(),
    revoke: jest.fn(),
  };
}

describe("JwtAuthGuard", () => {
  it("libera acesso direto quando a rota é marcada @Public()", async () => {
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue(true) } as unknown as Reflector;
    const tokenService: TokenService = { sign: jest.fn(), verify: jest.fn() };
    const guard = new JwtAuthGuard(reflector, tokenService, fakeSessions());

    await expect(guard.canActivate(buildContext({}))).resolves.toBe(true);
    expect(tokenService.verify).not.toHaveBeenCalled();
  });

  it("rejeita quando não há header Authorization", async () => {
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue(false) } as unknown as Reflector;
    const tokenService: TokenService = { sign: jest.fn(), verify: jest.fn() };
    const guard = new JwtAuthGuard(reflector, tokenService, fakeSessions());

    await expect(guard.canActivate(buildContext({}))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("rejeita quando o token é inválido ou expirado", async () => {
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue(false) } as unknown as Reflector;
    const tokenService: TokenService = { sign: jest.fn(), verify: jest.fn().mockReturnValue(null) };
    const guard = new JwtAuthGuard(reflector, tokenService, fakeSessions());

    await expect(
      guard.canActivate(buildContext({ authorization: "Bearer token-invalido" })),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("rejeita token sem sid (formato antigo)", async () => {
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue(false) } as unknown as Reflector;
    const tokenService: TokenService = {
      sign: jest.fn(),
      verify: jest.fn().mockReturnValue({ sub: "user-1", username: "admin" }),
    };
    const guard = new JwtAuthGuard(reflector, tokenService, fakeSessions());

    await expect(
      guard.canActivate(buildContext({ authorization: "Bearer token-antigo" })),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("rejeita access token cuja sessão foi revogada", async () => {
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue(false) } as unknown as Reflector;
    const payload = { sub: "user-1", username: "admin", sid: "session-1" };
    const tokenService: TokenService = { sign: jest.fn(), verify: jest.fn().mockReturnValue(payload) };
    const sessions = fakeSessions(false);
    const guard = new JwtAuthGuard(reflector, tokenService, sessions);

    await expect(
      guard.canActivate(buildContext({ authorization: "Bearer token-valido" })),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(sessions.isActive).toHaveBeenCalledWith("session-1", "user-1");
  });

  it("falha fechado com 503 quando não consegue consultar a sessão", async () => {
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue(false) } as unknown as Reflector;
    const payload = { sub: "user-1", username: "admin", sid: "session-1" };
    const tokenService: TokenService = { sign: jest.fn(), verify: jest.fn().mockReturnValue(payload) };
    const sessions = fakeSessions();
    (sessions.isActive as jest.Mock).mockRejectedValue(new Error("sqlite indisponível"));
    const guard = new JwtAuthGuard(reflector, tokenService, sessions);

    await expect(
      guard.canActivate(buildContext({ authorization: "Bearer token-valido" })),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("libera acesso e anexa a sessão na request quando token e sessão são válidos", async () => {
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue(false) } as unknown as Reflector;
    const payload = { sub: "user-1", username: "admin", sid: "session-1", jti: "token-1" };
    const tokenService: TokenService = { sign: jest.fn(), verify: jest.fn().mockReturnValue(payload) };
    const guard = new JwtAuthGuard(reflector, tokenService, fakeSessions(true));

    const context = buildContext({ authorization: "Bearer token-valido" });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(context.switchToHttp().getRequest().user).toEqual(payload);
  });
});
