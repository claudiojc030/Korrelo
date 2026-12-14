import { Injectable, InternalServerErrorException } from "@nestjs/common";
import jwt from "jsonwebtoken";
import { apiError } from "../../../infrastructure/api-error";
import type { AuthTokenPayload, TokenService } from "../domain/token-service";
import {
  JWT_ALGORITHM,
  JWT_AUDIENCE,
  JWT_ISSUER,
  readAccessTokenTtlSeconds,
} from "./access-token-config";

@Injectable()
export class JsonWebTokenService implements TokenService {
  private get secret(): string {
    const value = process.env.JWT_SECRET;
    if (!value) throw new InternalServerErrorException(apiError("JWT_SECRET_MISSING", "JWT_SECRET não configurado"));
    return value;
  }

  private get expiresInSeconds(): number {
    try {
      return readAccessTokenTtlSeconds(process.env);
    } catch (error) {
      throw new InternalServerErrorException(
        apiError("JWT_EXPIRES_IN_INVALID", (error as Error).message),
      );
    }
  }

  sign(payload: AuthTokenPayload): string {
    if (!payload?.sub || !payload?.username || !payload?.sid) {
      throw new InternalServerErrorException(
        apiError("JWT_PAYLOAD_INVALID", "Token de acesso sem identidade de sessão."),
      );
    }
    const options: jwt.SignOptions = {
      algorithm: JWT_ALGORITHM,
      expiresIn: this.expiresInSeconds,
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    };
    return jwt.sign(
      {
        sub: payload.sub,
        username: payload.username,
        sid: payload.sid,
        jti: payload.jti ?? crypto.randomUUID(),
      },
      this.secret,
      options,
    );
  }

  verify(token: string): AuthTokenPayload | null {
    try {
      const decoded = jwt.verify(token, this.secret, {
        algorithms: [JWT_ALGORITHM],
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      });
      if (!decoded || typeof decoded !== "object") return null;
      const value = decoded as jwt.JwtPayload;
      if (
        typeof value.sub !== "string" ||
        !value.sub ||
        typeof value.username !== "string" ||
        !value.username ||
        typeof value.sid !== "string" ||
        !value.sid ||
        typeof value.jti !== "string" ||
        !value.jti ||
        typeof value.exp !== "number"
      ) {
        return null;
      }
      return {
        sub: value.sub,
        username: value.username,
        sid: value.sid,
        jti: value.jti,
        iat: typeof value.iat === "number" ? value.iat : undefined,
        exp: value.exp,
      };
    } catch {
      return null;
    }
  }
}
