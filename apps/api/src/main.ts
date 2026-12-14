import "dotenv/config";
import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import * as express from "express";
import { AppModule } from "./app.module";
import { ensureRequiredSecrets } from "./infrastructure/ensure-required-secrets";
import { rejectUnsupportedContentEncoding } from "./infrastructure/request-encoding";
import { createTrustProxySetting } from "./infrastructure/trusted-proxy";

ensureRequiredSecrets();

function getAllowedOrigins(): string[] {
  const configured = process.env.CORS_ORIGINS;
  if (configured) {
    return configured.split(",").map((origin) => origin.trim());
  }
  const webUrl = process.env.KORRELO_WEB_URL ?? "http://localhost:3000";
  return [webUrl];
}

async function bootstrap() {
  // bodyParser desligado aqui pra poder guardar o corpo bruto da requisição
  // (necessário pra verificar a assinatura HMAC dos webhooks do GitHub,
  // ver github-webhook.controller.ts).
  const app = await NestFactory.create(AppModule, { bodyParser: false });
  // Proxies confiáveis explícitos (TRUST_PROXY). Default: loopback (nginx local).
  // Acesso externo direto não consegue falsificar X-Forwarded-For/Proto.
  app.getHttpAdapter().getInstance().set("trust proxy", createTrustProxySetting(process.env.TRUST_PROXY));
  app.use(helmet());
  app.use(cookieParser());
  // ANTES dos parsers: corpo com Content-Encoding não suportado (inclui
  // `br`) é recusado sem ser descomprimido. Defesa adicional contra
  // CVE-2026-111497 no decoder Brotli do Node.js.
  app.use(rejectUnsupportedContentEncoding);
  app.use(
    express.json({
      verify: (req: express.Request & { rawBody?: Buffer }, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  app.use(express.urlencoded({ extended: true }));

  const allowedOrigins = getAllowedOrigins();
  app.enableCors({
    // Cookie httpOnly de autenticação exige origem explícita (não dá pra usar
    // "*" junto com credentials: true).
    origin: allowedOrigins,
    credentials: true,
  });

  const port = process.env.PORT ?? 3001;
  // Shutdown gracioso (Wave 2): com isto, o Nest roda os hooks de
  // onModuleDestroy/onApplicationShutdown no SIGTERM/SIGINT antes de sair.
  // É o que permite ao worker da fila de deploy drenar (parar de pegar jobs
  // novos) e ao job em andamento terminar em vez de ser morto no meio -
  // matar o processo no meio de um promote deixa o container de produção
  // recriado pela metade e o staging órfão.
  app.enableShutdownHooks();
  await app.listen(port);
  console.log(`[korrelo-api] listening on port ${port}`);
}

bootstrap();
