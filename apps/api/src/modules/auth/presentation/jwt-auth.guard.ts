import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { apiError } from "../../../infrastructure/api-error";
import { TOKEN_SERVICE, type TokenService } from "../domain/token-service";
import { SESSION_REPOSITORY, type SessionRepository } from "../domain/session.repository";
import { IS_PUBLIC_KEY } from "./public.decorator";
import { TOKEN_COOKIE } from "./token-cookie";

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(TOKEN_SERVICE) private readonly tokenService: TokenService,
    @Inject(SESSION_REPOSITORY) private readonly sessionRepository: SessionRepository,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest();
    const authHeader: string | undefined = request.headers.authorization;
    const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : null;
    // Chamadas do próprio navegador (fetch com credentials: "include") não mandam
    // Authorization: o token vai só no cookie httpOnly, inacessível a JS.
    const token = bearerToken ?? request.cookies?.[TOKEN_COOKIE] ?? null;

    if (!token) {
      throw new UnauthorizedException(apiError("ACCESS_TOKEN_MISSING", "Token de acesso ausente."));
    }

    const payload = this.tokenService.verify(token);
    if (!payload?.sid || !payload.sub) {
      throw new UnauthorizedException(apiError("ACCESS_TOKEN_INVALID", "Token de acesso inválido ou expirado."));
    }

    let active: boolean;
    try {
      active = await this.sessionRepository.isActive(payload.sid, payload.sub);
    } catch {
      // Fail-closed: sem conseguir confirmar o estado da sessão, não libera.
      throw new ServiceUnavailableException(
        apiError("SESSION_STATE_UNAVAILABLE", "Não foi possível validar a sessão agora."),
      );
    }
    if (!active) {
      throw new UnauthorizedException(apiError("SESSION_REVOKED", "Sessão expirada ou revogada."));
    }

    request.user = payload;
    return true;
  }
}
