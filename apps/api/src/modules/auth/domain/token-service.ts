export const TOKEN_SERVICE = Symbol("TOKEN_SERVICE");

export interface AuthTokenPayload {
  sub: string;
  username: string;
  /** Identidade estável da sessão (permanece igual na rotação do refresh). */
  sid: string;
  /** Identificador individual deste access token. */
  jti?: string;
  iat?: number;
  exp?: number;
}

export interface TokenService {
  sign(payload: AuthTokenPayload): string;
  verify(token: string): AuthTokenPayload | null;
}
