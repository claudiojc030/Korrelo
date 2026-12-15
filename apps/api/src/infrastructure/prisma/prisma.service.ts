import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";

/**
 * SQLite com Prisma: o query engine usa `BEGIN IMMEDIATE` nas transações
 * interativas. Com mais de uma conexão no pool do mesmo processo, uma segunda
 * transação bloqueia no lock de escrita do SQLite e impede o engine de
 * concluir/commitar a primeira, resultando em P1008 após o timeout. Limitar o
 * pool SQLite a uma conexão por processo serializa as transações locais; entre
 * processos o próprio lock do SQLite continua sendo a barreira atômica.
 */
export function normalizeSqliteDatabaseUrl(rawUrl: string | undefined): string | undefined {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) return rawUrl;
  const value = rawUrl.trim();
  if (!/^file:/i.test(value)) return rawUrl;
  const [base, ...queryParts] = value.split("?");
  const query = queryParts.join("?");
  const params = query
    .split("&")
    .filter((part) => part.length > 0 && !/^connection_limit=/i.test(part));
  params.push("connection_limit=1");
  return `${base}?${params.join("&")}`;
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    const rawUrl = process.env.DATABASE_URL;
    const normalizedUrl = normalizeSqliteDatabaseUrl(rawUrl);
    super(
      normalizedUrl && normalizedUrl !== rawUrl
        ? { datasources: { db: { url: normalizedUrl } } }
        : undefined,
    );
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
