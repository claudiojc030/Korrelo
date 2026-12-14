import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../../infrastructure/prisma/prisma.service";
import { User } from "../domain/user.entity";
import type { UserRepository } from "../domain/user.repository";

@Injectable()
export class PrismaUserRepository implements UserRepository {
  constructor(private readonly prisma: PrismaService) {}

  async count(): Promise<number> {
    return this.prisma.user.count();
  }

  async findByUsername(username: string): Promise<User | null> {
    const row = await this.prisma.user.findUnique({ where: { username } });
    return row ? this.toDomain(row) : null;
  }

  async findFirst(): Promise<User | null> {
    const row = await this.prisma.user.findFirst({ orderBy: { createdAt: "asc" } });
    return row ? this.toDomain(row) : null;
  }

  async findById(id: string): Promise<User | null> {
    const row = await this.prisma.user.findUnique({ where: { id } });
    return row ? this.toDomain(row) : null;
  }

  async save(user: User): Promise<User> {
    const row = await this.prisma.user.create({
      data: {
        id: user.id,
        username: user.username,
        passwordHash: user.passwordHash,
        createdAt: user.createdAt,
      },
    });
    return this.toDomain(row);
  }

  async createFirstIfNone(user: User): Promise<boolean> {
    // Única instrução SQL atômica no SQLite: o write lock do banco serializa
    // processos concorrentes; o segundo INSERT ... WHERE NOT EXISTS afeta 0
    // linhas. Não depende de mutex em memória nem de migration.
    const affected = await this.prisma.$executeRaw`
      INSERT INTO "User" ("id", "username", "passwordHash", "twoFactorEnabled", "createdAt")
      SELECT ${user.id}, ${user.username}, ${user.passwordHash}, 0, ${user.createdAt}
      WHERE NOT EXISTS (SELECT 1 FROM "User")
    `;
    return affected === 1;
  }

  async update(user: User): Promise<User> {
    const row = await this.prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: user.passwordHash,
        twoFactorSecret: user.twoFactorSecret,
        twoFactorEnabled: user.twoFactorEnabled,
        twoFactorBackupCodes: JSON.stringify(user.twoFactorBackupCodes),
      },
    });
    return this.toDomain(row);
  }

  private toDomain(row: {
    id: string;
    username: string;
    passwordHash: string;
    twoFactorSecret: string | null;
    twoFactorEnabled: boolean;
    twoFactorBackupCodes: string | null;
    createdAt: Date;
  }): User {
    let backupCodes: string[] = [];
    if (row.twoFactorBackupCodes) {
      try {
        backupCodes = JSON.parse(row.twoFactorBackupCodes);
      } catch {
        backupCodes = [];
      }
    }
    return new User(row.id, row.username, row.passwordHash, row.twoFactorSecret, row.twoFactorEnabled, backupCodes, row.createdAt);
  }
}
