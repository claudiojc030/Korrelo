import { ConflictException, Inject, Injectable } from "@nestjs/common";
import { apiError } from "../../../infrastructure/api-error";
import { User } from "../domain/user.entity";
import { USER_REPOSITORY, type UserRepository } from "../domain/user.repository";
import { PASSWORD_HASHER, type PasswordHasher } from "../domain/password-hasher";
import { TokenPairIssuer } from "./token-pair-issuer";

export interface RegisterFirstUserInput {
  username: string;
  password: string;
  userAgent?: string | null;
  ipAddress?: string | null;
}

export interface AuthResult {
  accessToken: string;
  refreshToken: string;
  username: string;
}

@Injectable()
export class RegisterFirstUserUseCase {
  constructor(
    @Inject(USER_REPOSITORY) private readonly repository: UserRepository,
    @Inject(PASSWORD_HASHER) private readonly passwordHasher: PasswordHasher,
    private readonly tokenPairIssuer: TokenPairIssuer,
  ) {}

  async execute(input: RegisterFirstUserInput): Promise<AuthResult> {
    const existingCount = await this.repository.count();
    if (existingCount > 0) {
      throw new ConflictException(
        apiError("ACCOUNT_ALREADY_EXISTS", "Já existe uma conta configurada neste Korrelo. Use /auth/login."),
      );
    }

    const passwordHash = await this.passwordHasher.hash(input.password);
    const user = User.create(input.username, passwordHash);
    const created = await this.repository.createFirstIfNone(user);
    if (!created) {
      throw new ConflictException(
        apiError("ACCOUNT_ALREADY_EXISTS", "Já existe uma conta configurada neste Korrelo. Use /auth/login."),
      );
    }

    const { accessToken, refreshToken } = await this.tokenPairIssuer.issue(
      user.id,
      user.username,
      input.userAgent ?? null,
      input.ipAddress ?? null,
    );
    return { accessToken, refreshToken, username: user.username };
  }
}
