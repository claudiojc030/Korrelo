import jwt from "jsonwebtoken";
import { JsonWebTokenService } from "./jsonwebtoken-token-service";
import { JWT_AUDIENCE, JWT_ISSUER, readAccessTokenTtlSeconds } from "./access-token-config";

describe("JsonWebTokenService - claims e validação", () => {
  const secret = "segredo-de-teste-forte-123";
  const previousSecret = process.env.JWT_SECRET;
  const previousTtl = process.env.JWT_EXPIRES_IN;

  beforeEach(() => {
    process.env.JWT_SECRET = secret;
    process.env.JWT_EXPIRES_IN = "15m";
  });

  afterAll(() => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
    if (previousTtl === undefined) delete process.env.JWT_EXPIRES_IN;
    else process.env.JWT_EXPIRES_IN = previousTtl;
  });

  it("emite HS256 com issuer, audience, exp de 15m, sid e jti", () => {
    const service = new JsonWebTokenService();
    const token = service.sign({ sub: "u1", username: "admin", sid: "s1" });
    const decoded = jwt.decode(token) as jwt.JwtPayload;

    expect(decoded.sub).toBe("u1");
    expect(decoded.sid).toBe("s1");
    expect(decoded.jti).toEqual(expect.any(String));
    expect(decoded.iss).toBe(JWT_ISSUER);
    expect(decoded.aud).toBe(JWT_AUDIENCE);
    expect(decoded.exp! - decoded.iat!).toBe(900);
    expect(service.verify(token)?.sid).toBe("s1");
  });

  it("rejeita alg outra, issuer/audience errados, expirado ou sem sid/jti", () => {
    const service = new JsonWebTokenService();
    const base = { sub: "u1", username: "admin", sid: "s1", jti: "j1" };
    const wrongIssuer = jwt.sign(base, secret, {
      algorithm: "HS256",
      expiresIn: "1m",
      issuer: "outro",
      audience: JWT_AUDIENCE,
    });
    const wrongAudience = jwt.sign(base, secret, {
      algorithm: "HS256",
      expiresIn: "1m",
      issuer: JWT_ISSUER,
      audience: "outro",
    });
    const expired = jwt.sign({ ...base, exp: Math.floor(Date.now() / 1000) - 10 }, secret, {
      algorithm: "HS256",
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });
    const wrongAlg = jwt.sign(base, secret, {
      algorithm: "HS384",
      expiresIn: "1m",
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });
    const noSid = jwt.sign({ sub: "u1", username: "admin", jti: "j1" }, secret, {
      algorithm: "HS256",
      expiresIn: "1m",
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });
    const noJti = jwt.sign({ sub: "u1", username: "admin", sid: "s1" }, secret, {
      algorithm: "HS256",
      expiresIn: "1m",
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });
    const noneAlg = jwt.sign(base, "", { algorithm: "none" });

    for (const token of [wrongIssuer, wrongAudience, expired, wrongAlg, noSid, noJti, noneAlg]) {
      expect(service.verify(token)).toBeNull();
    }
  });

  it("valida JWT_EXPIRES_IN: default 15m, aceita 60s..15m, rejeita inválido/longo", () => {
    expect(readAccessTokenTtlSeconds({})).toBe(900);
    expect(readAccessTokenTtlSeconds({ JWT_EXPIRES_IN: "15m" })).toBe(900);
    expect(readAccessTokenTtlSeconds({ JWT_EXPIRES_IN: "60s" })).toBe(60);
    expect(readAccessTokenTtlSeconds({ JWT_EXPIRES_IN: "900" })).toBe(900);
    for (const raw of ["0", "59s", "16m", "12h", "1d", "abc", "-5m"]) {
      expect(() => readAccessTokenTtlSeconds({ JWT_EXPIRES_IN: raw })).toThrow(/JWT_EXPIRES_IN/);
    }
  });
});
