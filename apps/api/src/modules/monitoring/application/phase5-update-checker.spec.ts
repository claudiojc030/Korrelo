import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { GitUpdateChecker } from "../infrastructure/git-update-checker";

describe("fase 5 - GitUpdateChecker", () => {
  let tmp: string;
  let previousRepoDir: string | undefined;
  let previousConfig: string | undefined;
  let previousStateDir: string | undefined;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase5-checker-"));
    previousRepoDir = process.env.KORRELO_REPO_DIR;
    previousConfig = process.env.KORRELO_INSTALL_CONFIG;
    previousStateDir = process.env.KORRELO_STATE_DIR;
    process.env.KORRELO_REPO_DIR = tmp;
    process.env.KORRELO_STATE_DIR = path.join(tmp, "state");
  });

  afterEach(() => {
    if (previousRepoDir === undefined) delete process.env.KORRELO_REPO_DIR;
    else process.env.KORRELO_REPO_DIR = previousRepoDir;
    if (previousConfig === undefined) delete process.env.KORRELO_INSTALL_CONFIG;
    else process.env.KORRELO_INSTALL_CONFIG = previousConfig;
    if (previousStateDir === undefined) delete process.env.KORRELO_STATE_DIR;
    else process.env.KORRELO_STATE_DIR = previousStateDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("config local obrigatória ausente/inválida falha fechado com campos completos", async () => {
    process.env.KORRELO_INSTALL_CONFIG = path.join(tmp, "ausente.json");
    const checker = new GitUpdateChecker();
    const status = await checker.check();
    expect(status.checked).toBe(false);
    expect(status.updateAvailable).toBe(false);
    expect(status.remoteCommit).toBeNull();
    expect(status.channel).toBe("stable");
    expect(status.reason).toMatch(/ausente|obrigatório/);
  });

  it("canal inválido na configuração local bloqueia sem tentar rede", async () => {
    const configPath = path.join(tmp, "install-config.json");
    fs.writeFileSync(configPath, JSON.stringify({ version: 1, update: { channel: "beta" } }));
    // No POSIX a config local precisa de permissão restrita (0600) para que
    // a validação chegue ao canal inválido.
    if (process.platform !== "win32") fs.chmodSync(configPath, 0o600);
    process.env.KORRELO_INSTALL_CONFIG = configPath;
    const checker = new GitUpdateChecker();
    const status = await checker.check();
    expect(status.checked).toBe(false);
    expect(status.updateAvailable).toBe(false);
    expect(status.reason).toMatch(/stable ou candidate|canal/);
  });
});
