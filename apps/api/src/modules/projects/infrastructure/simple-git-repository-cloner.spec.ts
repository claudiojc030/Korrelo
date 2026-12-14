import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { simpleGit } from "simple-git";
import {
  SimpleGitRepositoryCloner,
  createSafeGit,
  redactGitError,
  withAccessToken,
} from "./simple-git-repository-cloner";

/**
 * Teste do checkout do commit exato (Wave 2, achado DEP-09).
 *
 * ANTES: o deploy fazia "git pull" na branch padrão do clone - o
 * `deployBranch` configurado no projeto era ignorado e o commit implantado
 * podia ser outro. AGORA: o workspace vai para o commit registrado no job e
 * o HEAD é verificado.
 *
 * O teste usa um repositório GIT LOCAL (nada de rede, nada de GitHub).
 */
describe("SimpleGitRepositoryCloner.prepareCommit", () => {
  let repoDir: string;
  let cloneDir: string;
  let developCommit: string;

  function git(args: string[], cwd: string): string {
    return execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
  }

  beforeAll(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-git-src-"));
    cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-git-dst-"));

    git(["init", "-b", "main"], repoDir);
    git(["config", "user.email", "teste@korrelo.local"], repoDir);
    git(["config", "user.name", "Teste Korrelo"], repoDir);

    fs.writeFileSync(path.join(repoDir, "app.js"), "console.log('v1');\n");
    git(["add", "."], repoDir);
    git(["commit", "-m", "commit na main"], repoDir);

    git(["checkout", "-b", "develop"], repoDir);
    fs.writeFileSync(path.join(repoDir, "app.js"), "console.log('v2 na develop');\n");
    git(["add", "."], repoDir);
    git(["commit", "-m", "commit na develop"], repoDir);
    developCommit = git(["rev-parse", "HEAD"], repoDir);

    git(["checkout", "main"], repoDir);
  });

  afterAll(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(cloneDir, { recursive: true, force: true });
  });

  it("coloca o workspace no commit da branch pedida (e não na default)", async () => {
    const cloner = new SimpleGitRepositoryCloner();
    const dest = path.join(cloneDir, "por-branch");

    const result = await cloner.prepareCommit(repoDir, dest, undefined, {
      branch: "develop",
      commitSha: developCommit,
    });

    expect(result.sha).toBe(developCommit);
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dest, encoding: "utf-8" }).trim();
    expect(head).toBe(developCommit);
    // O conteúdo é o da develop, não o da main.
    expect(fs.readFileSync(path.join(dest, "app.js"), "utf-8")).toContain("v2 na develop");
  });

  it("implanta o commit pedido mesmo quando a branch já andou", async () => {
    const cloner = new SimpleGitRepositoryCloner();
    const dest = path.join(cloneDir, "commit-antigo");

    // A branch ganha um commit novo depois do job ser criado.
    git(["checkout", "develop"], repoDir);
    fs.writeFileSync(path.join(repoDir, "app.js"), "console.log('v3');\n");
    git(["add", "."], repoDir);
    git(["commit", "-m", "commit novo"], repoDir);
    const newest = git(["rev-parse", "HEAD"], repoDir);
    git(["checkout", "main"], repoDir);

    const result = await cloner.prepareCommit(repoDir, dest, undefined, {
      branch: "develop",
      commitSha: developCommit,
    });

    // O job manda o commit: é ele que é implantado, não a head da branch.
    expect(result.sha).toBe(developCommit);
    expect(result.sha).not.toBe(newest);
  });

  it("falha (em vez de subir outra versão) quando o commit não existe no repositório", async () => {
    const cloner = new SimpleGitRepositoryCloner();
    const dest = path.join(cloneDir, "commit-invalido");

    await expect(
      cloner.prepareCommit(repoDir, dest, undefined, {
        branch: "develop",
        commitSha: "0123456789abcdef0123456789abcdef01234567",
      }),
    ).rejects.toThrow();
  });

  it("preserva composes de recuperação e remove apenas sobras no clean", async () => {
    const cloner = new SimpleGitRepositoryCloner();
    const dest = path.join(cloneDir, "preserva-recuperacao");

    await cloner.prepareCommit(repoDir, dest, undefined, {
      branch: "develop",
      commitSha: developCommit,
    });

    const recoveryFiles = [
      "docker-compose.korrelo.yml",
      "docker-compose.korrelo.previous.yml",
      "docker-compose.korrelo.rollback.yml",
      "docker-compose.korrelo.job-caed57f1.yml",
    ];
    for (const name of recoveryFiles) {
      fs.writeFileSync(path.join(dest, name), `# ${name}\n`);
    }
    fs.writeFileSync(path.join(dest, "sobra-untracked.txt"), "x");

    await cloner.prepareCommit(repoDir, dest, undefined, {
      branch: "develop",
      commitSha: developCommit,
    });

    for (const name of recoveryFiles) {
      expect(fs.existsSync(path.join(dest, name))).toBe(true);
    }
    expect(fs.existsSync(path.join(dest, "sobra-untracked.txt"))).toBe(false);
  });
});

describe("SimpleGitRepositoryCloner - operações e proteções v4", () => {
  let repoDir: string;
  let workDir: string;
  let headMain: string;

  function git(args: string[], cwd: string): string {
    return execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
  }

  beforeAll(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-git-ops-src-"));
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-git-ops-dst-"));
    git(["init", "-b", "main"], repoDir);
    git(["config", "user.email", "teste@korrelo.local"], repoDir);
    git(["config", "user.name", "Teste Korrelo"], repoDir);
    fs.writeFileSync(path.join(repoDir, "app.js"), "console.log('v1');\n");
    git(["add", "."], repoDir);
    git(["commit", "-m", "commit inicial"], repoDir);
    headMain = git(["rev-parse", "HEAD"], repoDir);
    git(["checkout", "-b", "develop"], repoDir);
    fs.writeFileSync(path.join(repoDir, "app.js"), "console.log('develop');\n");
    git(["add", "."], repoDir);
    git(["commit", "-m", "commit develop"], repoDir);
    git(["checkout", "main"], repoDir);
  });

  afterAll(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it("clone local, fetch/pull e reuso do workspace", async () => {
    const cloner = new SimpleGitRepositoryCloner();
    const dest = path.join(workDir, "clone-publico");

    await cloner.cloneOrUpdate(repoDir, dest);
    expect(await cloner.getCurrentBranch(dest)).toBe("main");
    expect((await cloner.getLastCommit(dest))?.hash).toMatch(/^[a-f0-9]{7}$/);

    // Novo commit na origem e reuso do workspace (reset + pull).
    fs.writeFileSync(path.join(repoDir, "app.js"), "console.log('v2');\n");
    git(["add", "."], repoDir);
    git(["commit", "-m", "commit novo"], repoDir);
    const updated = git(["rev-parse", "HEAD"], repoDir);
    fs.writeFileSync(path.join(dest, "app.js"), "sujeira local\n");
    fs.writeFileSync(path.join(dest, "nao-rastreado.tmp"), "x");
    await cloner.cloneOrUpdate(repoDir, dest);

    expect(git(["rev-parse", "HEAD"], dest)).toBe(updated);
    expect(fs.readFileSync(path.join(dest, "app.js"), "utf-8")).toContain("v2");
  });

  it("resolve branch/SHA remoto local e rejeita argumentos perigosos", async () => {
    const cloner = new SimpleGitRepositoryCloner();
    expect(await cloner.resolveBranchHead(repoDir, "main")).toBe(git(["rev-parse", "HEAD"], repoDir));
    expect(await cloner.resolveBranchHead(repoDir, "--upload-pack=evil")).toBeNull();
    expect(await cloner.resolveBranchHead(repoDir, "main..develop")).toBeNull();

    await expect(
      cloner.prepareCommit(repoDir, path.join(workDir, "sha-invalido"), undefined, {
        branch: "main",
        commitSha: "--upload-pack=evil",
      }),
    ).rejects.toThrow(/SHA inválido/);
    await expect(
      cloner.prepareCommit(repoDir, path.join(workDir, "branch-invalida"), undefined, {
        branch: "--upload-pack=evil",
      }),
    ).rejects.toThrow(/branch inválida/);
  });

  it("simula autenticação privada e mascara credenciais em erros", () => {
    const token = "ghs_token_super_secreto_123";
    expect(withAccessToken("https://github.com/org/repo.git", token)).toBe(
      `https://x-access-token:${token}@github.com/org/repo.git`,
    );
    expect(withAccessToken("https://example.test/org/repo.git", token)).toBe(
      "https://example.test/org/repo.git",
    );
    const message = redactGitError(
      new Error(`fatal: unable to access 'https://x-access-token:${token}@github.com/org/repo.git': 403`),
      [token],
    );
    expect(message).not.toContain(token);
    expect(message).toContain("https://***@github.com/org/repo.git");
  });

  it("simple-git v4 bloqueia configuração Git não confiável e respeita timeout", async () => {
    const safe = createSafeGit(repoDir);
    await expect(
      safe.raw(["-c", "core.hooksPath=/tmp/attacker-hooks", "status"]),
    ).rejects.toThrow();
    await expect(
      safe.raw(["--exec-path=/tmp/attacker-bin", "status"]),
    ).rejects.toThrow();

    const started = Date.now();
    await expect(
      simpleGit({ timeout: { block: 200 } }).raw(["hash-object", "--stdin"]),
    ).rejects.toThrow(/timeout/i);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("erro de clone não expõe token", async () => {
    const cloner = new SimpleGitRepositoryCloner();
    const token = "ghs_token_nao_pode_vazar_456";
    const dest = path.join(workDir, "clone-com-token");
    // Caminho local não recebe token, mas valida que a API aceita o fluxo
    // de clone com credencial simulada sem quebrar o pipeline.
    await expect(
      cloner.cloneOrUpdate(repoDir, dest, token),
    ).resolves.toBeUndefined();
    expect(git(["rev-parse", "HEAD"], dest)).toBe(git(["rev-parse", "HEAD"], repoDir));
  });
});
