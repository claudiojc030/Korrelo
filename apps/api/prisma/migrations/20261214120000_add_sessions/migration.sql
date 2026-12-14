-- Fase 4: sessão estável e revogável.
-- Aditivo e compatível com instalações existentes: cria Session e vincula
-- cada RefreshToken existente à sua própria sessão inicial (id preservado).
-- Access tokens antigos sem `sid` passam a exigir novo login; refresh tokens
-- existentes continuam válidos após a migração e passam a emitir tokens com sid.

CREATE TABLE "Session" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "userAgent" TEXT,
    "ipAddress" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" DATETIME NOT NULL,
    "revokedAt" DATETIME,
    CONSTRAINT "Session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "Session_userId_revokedAt_expiresAt_idx" ON "Session"("userId", "revokedAt", "expiresAt");

INSERT INTO "Session" ("id", "userId", "userAgent", "ipAddress", "createdAt", "lastUsedAt", "expiresAt", "revokedAt")
SELECT "id", "userId", "userAgent", "ipAddress", "createdAt", "lastUsedAt", "expiresAt", "revokedAt"
FROM "RefreshToken";

ALTER TABLE "RefreshToken" ADD COLUMN "sessionId" TEXT REFERENCES "Session"("id") ON DELETE CASCADE ON UPDATE CASCADE;

UPDATE "RefreshToken" SET "sessionId" = "id" WHERE "sessionId" IS NULL;

CREATE INDEX "RefreshToken_sessionId_idx" ON "RefreshToken"("sessionId");
