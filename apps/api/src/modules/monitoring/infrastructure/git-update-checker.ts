import { Injectable, Logger } from "@nestjs/common";
import { execFile as execFileCallback } from "node:child_process";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { UpdateChecker, UpdateStatus } from "../domain/update-checker";

const execFile = promisify(execFileCallback);
const GIT_TIMEOUT_MS = 15_000;

const RELEASE_LIB_DIR = path.resolve(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "scripts",
  "rollout",
  "lib",
);

const loadRolloutLib = createRequire(__filename);
const releaseChannel = loadRolloutLib(path.join(RELEASE_LIB_DIR, "release-channel.cjs"));
const installConfigLib = loadRolloutLib(path.join(RELEASE_LIB_DIR, "install-config.cjs"));

const NOT_CHECKED: UpdateStatus = {
  checked: false,
  currentCommit: null,
  remoteCommit: null,
  commitsBehind: 0,
  updateAvailable: false,
  installedVersion: null,
  installedTag: null,
  availableVersion: null,
  availableTag: null,
  channel: "stable",
  summary: null,
  securityUpdate: false,
  requiresMigrations: false,
  specialInstructions: [],
  rollbackLimitations: null,
  compatibility: null,
  metadata: null,
  trust: null,
  reason: null,
};

interface GitRunOptions {
  timeoutMs?: number;
  cwd?: string;
}

interface GitRunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

// Resolve o candidato de atualização a partir de tags Git + SemVer, sem
// chamar a API do GitHub ou qualquer serviço externo de build.
// - canal stable (default): só tags vX.Y.Z;
// - canal candidate: exige opt-in local explícito em install-config.json;
// - tag precisa ser anotada, assinada e verificada por um fingerprint em
//   update.trustedTagSigners;
// - qualquer dúvida (rede, assinatura, metadados, ancestralidade,
//   compatibilidade, downgrade, divergência de tag) falha fechado.
@Injectable()
export class GitUpdateChecker implements UpdateChecker {
  private readonly logger = new Logger(GitUpdateChecker.name);

  private get repoDir(): string {
    return process.env.KORRELO_REPO_DIR
      ? path.resolve(process.env.KORRELO_REPO_DIR)
      : path.resolve(process.cwd(), "..", "..");
  }

  private get stateDir(): string {
    return process.env.KORRELO_STATE_DIR ?? path.join(os.homedir(), ".korrelo");
  }

  /**
   * Commit local do checkout (sem rede - só leitura do repositório).
   *
   * O `GetUpdateStatusUseCase` usa isso para invalidar o cache quando o
   * self-update muda o HEAD: sem isso, o dashboard continuaria mostrando
   * "atualização disponível" por até 10 minutos depois do update terminar.
   */
  async localCommit(): Promise<string | null> {
    try {
      const { stdout } = await execFile("git", ["rev-parse", "HEAD"], {
        cwd: this.repoDir,
        timeout: GIT_TIMEOUT_MS,
      });
      const commit = stdout.trim();
      return commit.length > 0 ? commit : null;
    } catch {
      return null;
    }
  }

  private async runGit(command: string, args: string[], options: GitRunOptions = {}): Promise<GitRunResult> {
    try {
      const { stdout, stderr } = await execFile(command, args, {
        cwd: options.cwd ?? this.repoDir,
        timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
      });
      return { code: 0, stdout: String(stdout), stderr: String(stderr), timedOut: false };
    } catch (error) {
      const failure = error as {
        code?: number | string;
        stdout?: string;
        stderr?: string;
        killed?: boolean;
        signal?: string;
      };
      return {
        code: typeof failure.code === "number" ? failure.code : 1,
        stdout: String(failure.stdout ?? ""),
        stderr: String(failure.stderr ?? ""),
        timedOut: failure.killed === true || failure.signal === "SIGTERM",
      };
    }
  }

  async check(): Promise<UpdateStatus> {
    const repoRoot = this.repoDir;
    let installConfig: Record<string, unknown>;
    try {
      const loaded = installConfigLib.loadInstallConfig({
        coreRoot: repoRoot,
        env: process.env,
        home: os.homedir(),
      });
      installConfig = loaded.config;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`[update] configuração local inválida; atualização bloqueada: ${reason}`);
      return { ...NOT_CHECKED, reason };
    }

    const run = (command: string, args: string[], options?: GitRunOptions) =>
      this.runGit(command, args, options);

    try {
      const result = await releaseChannel.checkRelease({
        repoRoot,
        config: installConfig,
        stateDir: this.stateDir,
        run,
      });
      if (!result.checked && result.reason) {
        this.logger.warn(`[update] verificação falhou fechada: ${result.reason}`);
      }
      return { ...NOT_CHECKED, ...result };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`[update] não foi possível verificar atualização: ${reason}`);
      return { ...NOT_CHECKED, reason };
    }
  }
}
