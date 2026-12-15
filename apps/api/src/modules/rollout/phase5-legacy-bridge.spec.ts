/**
 * Fase 5: ponte para instalações legadas que acompanham origin/main.
 *
 * Prova que a ponte preserva repositório, banco, dados, autenticação,
 * containers/config legada e configuração local, e que o rollback só remove
 * o arquivo criado pela própria ponte quando ainda não foi editado.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const fs = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const os = require("node:os");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const path = require("node:path");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const crypto = require("node:crypto");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { spawnSync, execFileSync } = require("node:child_process");

export {};
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..", "..");
const BRIDGE = require(path.join(REPO_ROOT, "scripts", "ops", "legacy-bridge.cjs"));
const BRIDGE_CLI = path.join(REPO_ROOT, "scripts", "ops", "legacy-bridge.cjs");

function sha(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function legacyConfig(): Record<string, unknown> {
  return {
    projects: [{ name: "app-protegido-a" }, { name: "app-protegido-b" }],
    pm2Apps: ["korrelo-api", "korrelo-web"],
    apiHealthUrl: "http://127.0.0.1:3001/health",
    webHealthUrl: "http://127.0.0.1:3000/",
    publicHealthUrl: "https://public.example.test/ready",
  };
}

function createLegacyCheckout() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase5-bridge-"));
  const repo = path.join(tmp, "korrelo");
  const home = path.join(tmp, "home");
  const stateDir = path.join(home, ".korrelo");
  const configDir = path.join(repo, "apps", "api", "scripts", "rollout");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(repo, "apps", "api", "prisma"), { recursive: true });
  fs.mkdirSync(path.join(home, "korrelo-backups"), { recursive: true });

  const from = path.join(configDir, "rollout.config.json");
  fs.writeFileSync(from, JSON.stringify(legacyConfig(), null, 2));
  const db = path.join(repo, "apps", "api", "prisma", "dev.db");
  const envFile = path.join(repo, "apps", "api", ".env");
  const dataFile = path.join(home, "korrelo-backups", "core-backup.db");
  const authFile = path.join(repo, "apps", "api", "auth-state.json");
  fs.writeFileSync(db, "sqlite-core-data\n");
  fs.writeFileSync(envFile, "JWT_SECRET=segredo-nao-tocar\n");
  fs.writeFileSync(dataFile, "backup-data\n");
  fs.writeFileSync(authFile, '{"sessions":["nao-tocar"]}\n');

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Teste",
    GIT_AUTHOR_EMAIL: "teste@korrelo.local",
    GIT_COMMITTER_NAME: "Teste",
    GIT_COMMITTER_EMAIL: "teste@korrelo.local",
  };
  execFileSync("git", ["init", "-b", "main"], { cwd: repo, env: gitEnv, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Teste"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "teste@korrelo.local"], { cwd: repo });
  execFileSync("git", ["add", "."], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "legado"], { cwd: repo, env: gitEnv, stdio: "pipe" });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf-8" }).trim();
  const branch = execFileSync("git", ["branch", "--show-current"], {
    cwd: repo,
    encoding: "utf-8",
  }).trim();

  const env = { ...process.env, HOME: home, USERPROFILE: home, KORRELO_STATE_DIR: stateDir };
  const target = path.join(stateDir, "install-config.json");
  const files = { from, db, envFile, dataFile, authFile };

  return { tmp, repo, home, stateDir, from, target, files, env, head, branch };
}

function snapshotFiles(checkout: ReturnType<typeof createLegacyCheckout>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(checkout.files).map(([name, file]) => [name, sha(file)]),
  );
}

function cleanup(checkout: ReturnType<typeof createLegacyCheckout>): void {
  fs.rmSync(checkout.tmp, { recursive: true, force: true });
}

describe("fase 5 - ponte legada", () => {
  it("dry-run não escreve nada e preserva arquivos/banco/config/repositório", () => {
    const checkout = createLegacyCheckout();
    try {
      const before = snapshotFiles(checkout);
      const plan = BRIDGE.buildBridgePlan({
        repoRoot: checkout.repo,
        env: checkout.env,
        home: checkout.home,
      });
      expect(plan.action).toBe("create");
      expect(plan.targetPath).toBe(checkout.target);
      expect(plan.config.protectedContainers).toEqual([
        "app-protegido-a",
        "app-protegido-b",
      ]);
      expect(plan.config.healthChecks).toEqual([
        expect.objectContaining({
          id: "public",
          url: "https://public.example.test/ready",
          required: true,
          phases: ["before", "during", "after"],
        }),
      ]);
      expect(plan.git).toEqual({ branch: checkout.branch, head: checkout.head });
      expect(fs.existsSync(checkout.target)).toBe(false);
      expect(snapshotFiles(checkout)).toEqual(before);
    } finally {
      cleanup(checkout);
    }
  });

  it("apply cria config 0600 equivalente, é idempotente e rollback restaura sem tocar no resto", () => {
    const checkout = createLegacyCheckout();
    try {
      const before = snapshotFiles(checkout);
      const applied = BRIDGE.applyBridge({
        repoRoot: checkout.repo,
        env: checkout.env,
        home: checkout.home,
      });
      expect(applied.action).toBe("create");
      expect(applied.changed).toBe(true);
      expect(fs.existsSync(checkout.target)).toBe(true);
      const localConfig = JSON.parse(fs.readFileSync(checkout.target, "utf-8"));
      expect(localConfig.version).toBe(1);
      expect(localConfig.protectedContainers).toEqual(["app-protegido-a", "app-protegido-b"]);
      expect(localConfig.healthChecks).toHaveLength(1);
      expect(localConfig.healthChecks[0].id).toBe("public");
      if (process.platform !== "win32") {
        expect(fs.statSync(checkout.target).mode & 0o077).toBe(0);
      }
      expect(snapshotFiles(checkout)).toEqual(before);
      expect(fs.existsSync(path.join(checkout.stateDir, "legacy-bridge.json"))).toBe(true);
      expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: checkout.repo, encoding: "utf-8" }).trim()).toBe(
        checkout.head,
      );
      expect(execFileSync("git", ["branch", "--show-current"], { cwd: checkout.repo, encoding: "utf-8" }).trim()).toBe(
        checkout.branch,
      );

      const again = BRIDGE.applyBridge({
        repoRoot: checkout.repo,
        env: checkout.env,
        home: checkout.home,
      });
      expect(again.action).toBe("unchanged");
      expect(again.changed).toBe(false);

      const rolledBack = BRIDGE.rollbackBridge({
        env: checkout.env,
        home: checkout.home,
      });
      expect(rolledBack.action).toBe("removed");
      expect(rolledBack.changed).toBe(true);
      expect(fs.existsSync(checkout.target)).toBe(false);
      expect(fs.existsSync(path.join(checkout.stateDir, "legacy-bridge.json"))).toBe(false);
      expect(snapshotFiles(checkout)).toEqual(before);
    } finally {
      cleanup(checkout);
    }
  });

  it("nunca sobrescreve configuração local diferente e preserva config pré-existente no rollback", () => {
    const checkout = createLegacyCheckout();
    try {
      const existing = {
        version: 1,
        protectedContainers: ["outro-container"],
        healthChecks: [],
        pm2Apps: ["korrelo-api", "korrelo-web"],
        apiHealthUrl: "http://127.0.0.1:3001/health",
        webHealthUrl: "http://127.0.0.1:3000/",
      };
      fs.writeFileSync(checkout.target, `${JSON.stringify(existing, null, 2)}\n`);
      const before = fs.readFileSync(checkout.target, "utf-8");
      expect(() =>
        BRIDGE.applyBridge({
          repoRoot: checkout.repo,
          env: checkout.env,
          home: checkout.home,
        }),
      ).toThrow(/não sobrescreve/);
      expect(fs.readFileSync(checkout.target, "utf-8")).toBe(before);
      expect(fs.existsSync(path.join(checkout.stateDir, "legacy-bridge.json"))).toBe(false);
    } finally {
      cleanup(checkout);
    }

    const equalCheckout = createLegacyCheckout();
    try {
      const plan = BRIDGE.buildBridgePlan({
        repoRoot: equalCheckout.repo,
        env: equalCheckout.env,
        home: equalCheckout.home,
      });
      fs.writeFileSync(equalCheckout.target, `${JSON.stringify(plan.config, null, 2)}\n`);
      const before = fs.readFileSync(equalCheckout.target, "utf-8");
      const result = BRIDGE.applyBridge({
        repoRoot: equalCheckout.repo,
        env: equalCheckout.env,
        home: equalCheckout.home,
      });
      expect(result.action).toBe("unchanged");
      expect(result.changed).toBe(false);
      const rolledBack = BRIDGE.rollbackBridge({ env: equalCheckout.env, home: equalCheckout.home });
      expect(rolledBack.changed).toBe(false);
      expect(rolledBack.action).toBe("unchanged");
      expect(fs.readFileSync(equalCheckout.target, "utf-8")).toBe(before);
    } finally {
      cleanup(equalCheckout);
    }
  });

  it("rollback é recusado se a configuração criada foi alterada pelo operador", () => {
    const checkout = createLegacyCheckout();
    try {
      BRIDGE.applyBridge({
        repoRoot: checkout.repo,
        env: checkout.env,
        home: checkout.home,
      });
      const edited = JSON.parse(fs.readFileSync(checkout.target, "utf-8"));
      edited.update = { channel: "candidate", trustedTagSigners: [] };
      fs.writeFileSync(checkout.target, `${JSON.stringify(edited, null, 2)}\n`);
      const afterEdit = fs.readFileSync(checkout.target, "utf-8");
      expect(() => BRIDGE.rollbackBridge({ env: checkout.env, home: checkout.home })).toThrow(
        /alterada após a ponte/,
      );
      expect(fs.readFileSync(checkout.target, "utf-8")).toBe(afterEdit);
      expect(fs.existsSync(path.join(checkout.stateDir, "legacy-bridge.json"))).toBe(true);
    } finally {
      cleanup(checkout);
    }
  });

  it("CLI faz dry-run/apply/rollback com JSON e rejeita argumentos inválidos", () => {
    const checkout = createLegacyCheckout();
    try {
      const baseEnv = checkout.env;
      const dry = spawnSync(
        process.execPath,
        [BRIDGE_CLI, "--repo-root", checkout.repo],
        { encoding: "utf-8", env: baseEnv },
      );
      expect(dry.status).toBe(0);
      expect(JSON.parse(dry.stdout).mode).toBe("dry-run");
      expect(JSON.parse(dry.stdout).changed).toBe(false);
      expect(fs.existsSync(checkout.target)).toBe(false);

      const apply = spawnSync(
        process.execPath,
        [BRIDGE_CLI, "--repo-root", checkout.repo, "--apply"],
        { encoding: "utf-8", env: baseEnv },
      );
      expect(apply.status).toBe(0);
      expect(JSON.parse(apply.stdout).changed).toBe(true);
      expect(fs.existsSync(checkout.target)).toBe(true);

      const rollback = spawnSync(process.execPath, [BRIDGE_CLI, "--rollback"], {
        encoding: "utf-8",
        env: baseEnv,
      });
      expect(rollback.status).toBe(0);
      expect(JSON.parse(rollback.stdout).action).toBe("removed");
      expect(fs.existsSync(checkout.target)).toBe(false);

      expect(() => BRIDGE.parseArgs(["--apply", "--rollback"])).toThrow(
        /não podem ser usados juntos/,
      );
      expect(() => BRIDGE.parseArgs(["--desconhecido"])).toThrow(/argumento desconhecido/);
      expect(() => BRIDGE.parseArgs(["--repo-root"])).toThrow(/exige um valor/);
    } finally {
      cleanup(checkout);
    }
  });
});
