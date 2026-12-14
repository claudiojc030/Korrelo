import type { Session } from "./session.entity";

export const SESSION_REPOSITORY = Symbol("SESSION_REPOSITORY");

export interface SessionRepository {
  create(session: Session): Promise<Session>;
  findById(id: string): Promise<Session | null>;
  findActiveByUserId(userId: string): Promise<Session[]>;
  isActive(id: string, userId: string): Promise<boolean>;
  extendIfActive(id: string, userId: string, expiresAt: Date): Promise<boolean>;
  revoke(id: string): Promise<boolean>;
}
