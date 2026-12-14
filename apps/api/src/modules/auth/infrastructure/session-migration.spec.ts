import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { DatabaseSync } = require("node:sqlite");

const MIGRATIONS_DIR = path.resolve(__dirname, "../../../../prisma/migrations");
const PRISMA_DIR = path.resolve(__dirname, "../../../../prisma");

describe("migração de sessões (SQLite)", () => {
  it("preserva refresh tokens existentes e faz backfill da sessão estável", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-session-migration-"));
    const dbPath = path.join(dir, "legacy.db");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE "User" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "username" TEXT NOT NULL UNIQUE,
          "passwordHash" TEXT NOT NULL,
          "twoFactorSecret" TEXT,
          "twoFactorEnabled" BOOLEAN NOT NULL DEFAULT false,
          "twoFactorBackupCodes" TEXT,
          "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE "RefreshToken" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "userId" TEXT NOT NULL,
          "tokenHash" TEXT NOT NULL UNIQUE,
          "userAgent" TEXT,
          "ipAddress" TEXT,
          "expiresAt" DATETIME NOT NULL,
          "revokedAt" DATETIME,
          "replacedByTokenHash" TEXT,
          "lastUsedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
        );
        INSERT INTO "User" ("id", "username", "passwordHash") VALUES ('u1', 'admin', 'hash');
        INSERT INTO "RefreshToken" ("id", "userId", "tokenHash", "expiresAt")
        VALUES ('rt1', 'u1', 'token-hash-1', '2099-01-01T00:00:00.000Z');
      `);

      const migration = fs.readFileSync(
        path.join(MIGRATIONS_DIR, "20261214120000_add_sessions", "migration.sql"),
        "utf-8",
      );
      db.exec(migration);

      const session = db.prepare('SELECT "id", "userId", "revokedAt" FROM "Session"').all();
      expect(session).toEqual([{ id: "rt1", userId: "u1", revokedAt: null }]);
      const token = db.prepare('SELECT "id", "sessionId" FROM "RefreshToken"').get() as {
        id: string;
        sessionId: string;
      };
      expect(token).toEqual({ id: "rt1", sessionId: "rt1" });
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prisma migrate deploy aplica todas as migrations em banco novo", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-session-newdb-"));
    try {
      const dbPath = path.join(dir, "new.db");
      const prismaCli = require.resolve("prisma/build/index.js");
      execFileSync(
        process.execPath,
        [prismaCli, "migrate", "deploy"],
        {
          cwd: path.resolve(PRISMA_DIR, ".."),
          env: { ...process.env, DATABASE_URL: `file:${dbPath.replace(/\\/g, "/")}` },
          stdio: "pipe",
        },
      );
      const db = new DatabaseSync(dbPath);
      try {
        const tables = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('Session','RefreshToken')")
          .all() as Array<{ name: string }>;
        expect(tables.map((row) => row.name).sort()).toEqual(["RefreshToken", "Session"]);
        const columns = db.prepare('PRAGMA table_info("RefreshToken")').all() as Array<{ name: string }>;
        expect(columns.map((row) => row.name)).toContain("sessionId");
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
