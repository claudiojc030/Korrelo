import express from "express";
import request from "supertest";
import { createTrustProxySetting } from "./trusted-proxy";

describe("trust proxy explícito", () => {
  it("default/loopback confia somente em loopback, IPv4 e IPv6", () => {
    for (const raw of [undefined, "", "loopback", "LOOPBACK"]) {
      const trust = createTrustProxySetting(raw);
      expect(typeof trust).toBe("function");
      if (typeof trust === "function") {
        expect(trust("127.0.0.1", 0)).toBe(true);
        expect(trust("127.8.9.10", 1)).toBe(true);
        expect(trust("::1", 0)).toBe(true);
        expect(trust("::ffff:127.0.0.1", 0)).toBe(true);
        expect(trust("203.0.113.10", 0)).toBe(false);
        expect(trust("::ffff:203.0.113.10", 0)).toBe(false);
      }
    }
  });

  it("false/off/none/0 desligam completamente o trust proxy", () => {
    for (const raw of ["false", "off", "none", "0", " FALSE "]) {
      expect(createTrustProxySetting(raw)).toBe(false);
    }
  });

  it("aceita somente IPs/CIDRs explicitamente configurados", () => {
    const trust = createTrustProxySetting("10.0.0.5, 192.168.1.0/24, 2001:db8::/32");
    expect(typeof trust).toBe("function");
    if (typeof trust === "function") {
      expect(trust("10.0.0.5", 0)).toBe(true);
      expect(trust("10.0.0.6", 0)).toBe(false);
      expect(trust("192.168.1.200", 0)).toBe(true);
      expect(trust("192.168.2.1", 0)).toBe(false);
      expect(trust("2001:db8::1", 0)).toBe(true);
      expect(trust("2001:db9::1", 0)).toBe(false);
      expect(trust("127.0.0.1", 0)).toBe(false);
    }
  });

  it("rejeita configuração inválida em vez de confiar em todos", () => {
    for (const raw of [
      "true",
      "*",
      "1",
      "10.0.0.1,",
      "999.1.1.1",
      "10.0.0.1/33",
      "2001:db8::/129",
      "10.0.0.1/abc",
      "not-an-ip",
    ]) {
      expect(() => createTrustProxySetting(raw)).toThrow(/TRUST_PROXY/);
    }
  });

  it("atrás de proxy confiável usa IP/proto encaminhados; origem não confiável ignora cabeçalhos falsificados", async () => {
    const app = express();
    app.set("trust proxy", createTrustProxySetting("loopback"));
    app.get("/ip", (req, res) => res.json({ ip: req.ip, secure: req.secure }));
    // Supertest conecta de loopback, como o nginx local.
    const trusted = await request(app)
      .get("/ip")
      .set("X-Forwarded-For", "203.0.113.7")
      .set("X-Forwarded-Proto", "https");
    expect(trusted.body).toEqual({ ip: "203.0.113.7", secure: true });
  });

  it("origem fora da lista de proxies confiáveis não consegue falsificar X-Forwarded-*", async () => {
    const app = express();
    // Loopback não está na lista; portanto o salto local não é confiável.
    app.set("trust proxy", createTrustProxySetting("10.0.0.5"));
    app.get("/ip", (req, res) => res.json({ ip: req.ip, secure: req.secure }));
    const spoofed = await request(app)
      .get("/ip")
      .set("X-Forwarded-For", "203.0.113.7")
      .set("X-Forwarded-Proto", "https");
    expect(spoofed.body.secure).toBe(false);
    expect(spoofed.body.ip).toMatch(/127\.0\.0\.1|::1|::ffff:127\.0\.0\.1/);
    expect(spoofed.body.ip).not.toBe("203.0.113.7");
  });

  it("acesso direto com trust proxy=false ignora cabeçalhos encaminhados falsificados", async () => {
    const app = express();
    app.set("trust proxy", createTrustProxySetting("false"));
    app.get("/ip", (req, res) => res.json({ ip: req.ip, secure: req.secure }));
    const spoofed = await request(app)
      .get("/ip")
      .set("X-Forwarded-For", "203.0.113.9")
      .set("X-Forwarded-Proto", "https");
    expect(spoofed.body.secure).toBe(false);
    expect(spoofed.body.ip).not.toBe("203.0.113.9");
  });
});
