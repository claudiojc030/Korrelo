import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../../infrastructure/prisma/prisma.service";
import { Session } from "../domain/session.entity";
import type { SessionRepository } from "../domain/session.repository";

@Injectable()
export class PrismaSessionRepository implements SessionRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(session: Session): Promise<Session> {
    const row = await this.prisma.session.create({
      data: {
        id: session.id,
        userId: session.userId,
        userAgent: session.userAgent,
        ipAddress: session.ipAddress,
        createdAt: session.createdAt,
        lastUsedAt: session.lastUsedAt,
        expiresAt: session.expiresAt,
        revokedAt: session.revokedAt,
      },
    });
    return this.toDomain(row);
  }

  async findById(id: string): Promise<Session | null> {
    const row = await this.prisma.session.findUnique({ where: { id } });
    return row ? this.toDomain(row) : null;
  }

  async findActiveByUserId(userId: string): Promise<Session[]> {
    const rows = await this.prisma.session.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { lastUsedAt: "desc" },
    });
    return rows.map((row) => this.toDomain(row));
  }

  async isActive(id: string, userId: string): Promise<boolean> {
    if (!id || !userId) return false;
    const count = await this.prisma.session.count({
      where: { id, userId, revokedAt: null, expiresAt: { gt: new Date() } },
    });
    return count > 0;
  }

  async extendIfActive(id: string, userId: string, expiresAt: Date): Promise<boolean> {
    const now = new Date();
    const result = await this.prisma.session.updateMany({
      where: { id, userId, revokedAt: null, expiresAt: { gt: now } },
      data: { lastUsedAt: now, expiresAt },
    });
    return result.count > 0;
  }

  async revoke(id: string): Promise<boolean> {
    const now = new Date();
    const [sessionUpdate] = await this.prisma.$transaction([
      this.prisma.session.updateMany({
        where: { id, revokedAt: null },
        data: { revokedAt: now },
      }),
      this.prisma.refreshToken.updateMany({
        where: { sessionId: id, revokedAt: null },
        data: { revokedAt: now },
      }),
    ]);
    return sessionUpdate.count > 0;
  }

  private toDomain(row: {
    id: string;
    userId: string;
    userAgent: string | null;
    ipAddress: string | null;
    createdAt: Date;
    lastUsedAt: Date;
    expiresAt: Date;
    revokedAt: Date | null;
  }): Session {
    return new Session(
      row.id,
      row.userId,
      row.userAgent,
      row.ipAddress,
      row.createdAt,
      row.lastUsedAt,
      row.expiresAt,
      row.revokedAt,
    );
  }
}
