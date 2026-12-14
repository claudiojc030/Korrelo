import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import cookieParser from "cookie-parser";
import request from "supertest";
import { AuthModule } from "../auth.module";
import { PrismaService } from "../../../infrastructure/prisma/prisma.service";

jest.setTimeout(60_000);

const PRISMA_DIR = path.join(__dirname, "../../../../prisma");
const dbFileName = `.e2e-register-${crypto.randomUUID()}.db`;
const dbPath = path.join(PRISMA_DIR, dbFileName);
const databaseUrl = `file:./${dbFileName}`;

describe("Registro concorrente do primeiro administrador", () => {
  let app: INestApplication;

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.JWT_SECRET = "e2e-test-secret-register-concurrency";
    process.env.JWT_EXPIRES_IN = "15m";
    const prismaCli = require.resolve("prisma/build/index.js");
    execFileSync(process.execPath, [prismaCli, "db", "push", "--skip-generate"], {
      cwd: path.join(__dirname, "../../../.."),
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: "pipe",
    });
    const moduleFixture = await Test.createTestingModule({ imports: [AuthModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(`${dbPath}-journal`, { force: true });
  });

  it("duas requisições simultâneas criam somente um administrador", async () => {
    const attempts = await Promise.all([
      request(app.getHttpServer())
        .post("/auth/register")
        .send({ username: "admin-a@e2e.local", password: "senha-forte-a-123" }),
      request(app.getHttpServer())
        .post("/auth/register")
        .send({ username: "admin-b@e2e.local", password: "senha-forte-b-123" }),
    ]);

    const statuses = attempts.map((res) => res.status).sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const prisma = new PrismaService();
    await prisma.$connect();
    try {
      expect(await prisma.user.count()).toBe(1);
    } finally {
      await prisma.$disconnect();
    }

    // Mesmo depois da corrida, novo registro continua recusado.
    const late = await request(app.getHttpServer())
      .post("/auth/register")
      .send({ username: "admin-c@e2e.local", password: "senha-forte-c-123" });
    expect(late.status).toBe(409);
  });
});
