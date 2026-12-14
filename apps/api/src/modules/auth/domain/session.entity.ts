export class Session {
  constructor(
    public readonly id: string,
    public readonly userId: string,
    public readonly userAgent: string | null,
    public readonly ipAddress: string | null,
    public readonly createdAt: Date,
    public readonly lastUsedAt: Date,
    public readonly expiresAt: Date,
    public readonly revokedAt: Date | null,
  ) {}

  static create(
    userId: string,
    userAgent: string | null,
    ipAddress: string | null,
    expiresAt: Date,
  ): Session {
    const now = new Date();
    return new Session(crypto.randomUUID(), userId, userAgent, ipAddress, now, now, expiresAt, null);
  }

  isActive(now = Date.now()): boolean {
    return this.revokedAt === null && this.expiresAt.getTime() > now;
  }

  revoke(now = new Date()): Session {
    return new Session(
      this.id,
      this.userId,
      this.userAgent,
      this.ipAddress,
      this.createdAt,
      this.lastUsedAt,
      this.expiresAt,
      this.revokedAt ?? now,
    );
  }
}
