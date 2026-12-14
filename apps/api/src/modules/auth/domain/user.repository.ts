import type { User } from "./user.entity";

export const USER_REPOSITORY = Symbol("USER_REPOSITORY");

export interface UserRepository {
  count(): Promise<number>;
  findByUsername(username: string): Promise<User | null>;
  findFirst(): Promise<User | null>;
  findById(id: string): Promise<User | null>;
  save(user: User): Promise<User>;
  /**
   * Insere o usuário somente se ainda não existir NENHUM usuário.
   * Deve ser atômico no banco (entre conexões/processos), não apenas
   * verificado antes com count().
   */
  createFirstIfNone(user: User): Promise<boolean>;
  update(user: User): Promise<User>;
}
