/**
 * Fase 5: distribuição/versionamento seguro com tags Git assinadas + SemVer.
 *
 * Todos os testes usam repositórios Git locais descartáveis e uma chave
 * OpenPGP temporária dentro de GNUPGHOME descartável. Nenhuma chave do
 * proprietário, tag remota, VPS ou serviço externo é tocada.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const fs = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const os = require("node:os");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const path = require("node:path");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { execFileSync } = require("node:child_process");

const LIBS = path.resolve(__dirname, "..", "..", "..", "scripts", "rollout", "lib");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const releaseChannel = require(path.join(LIBS, "release-channel.cjs"));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const installConfig = require(path.join(LIBS, "install-config.cjs"));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { run: realRun } = require(path.join(LIBS, "command-runner.cjs"));

jest.setTimeout(120_000);
export {};

const GNUPG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase5-gpg-"));
const SIGNER_ONE = {
  name: "Korrelo Signer One",
  email: "signer-one@korrelo.test",
};
const SIGNER_TWO = {
  name: "Korrelo Signer Two",
  email: "signer-two@korrelo.test",
};
let FPR_ONE = "";
let FPR_TWO = "";

function gpgEnvPath(dir: string): string {
  if (process.platform !== "win32") return dir;
  const normalized = dir.replace(/\\/g, "/");
  return `/${normalized[0].toLowerCase()}${normalized.slice(2)}`;
}

function baseGitEnv(): Record<string, string> {
  return {
    ...process.env,
    GNUPGHOME: gpgEnvPath(GNUPG_HOME),
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_SYSTEM: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_AUTHOR_NAME: SIGNER_ONE.name,
    GIT_AUTHOR_EMAIL: SIGNER_ONE.email,
    GIT_COMMITTER_NAME: SIGNER_ONE.name,
    GIT_COMMITTER_EMAIL: SIGNER_ONE.email,
  };
}

function createGpgKey(identity: { name: string; email: string }): string {
  execFileSync(
    "gpg",
    [
      "--batch",
      "--pinentry-mode",
      "loopback",
      "--passphrase",
      "",
      "--quick-gen-key",
      `${identity.name} <${identity.email}>`,
      "ed25519",
      "sign",
      "never",
    ],
    { env: baseGitEnv(), stdio: "pipe" },
  );
  const listing = execFileSync(
    "gpg",
    ["--batch", "--with-colons", "--list-keys", identity.email],
    { env: baseGitEnv(), encoding: "utf-8" },
  );
  const line = listing.split(/\r?\n/).find((item) => item.startsWith("fpr:"));
  if (!line) throw new Error(`fingerprint não encontrado para ${identity.email}`);
  return line.split(":")[9];
}

function git(
  args: string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): string {
  return String(
    execFileSync("git", args, {
      cwd,
      encoding: "utf-8",
      env: { ...baseGitEnv(), ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    }),
  ).trim();
}

interface Fixture {
  tmp: string;
  origin: string;
  publisher: string;
  local: string;
  stateDir: string;
}

function createFixture(): Fixture {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-phase5-"));
  const origin = path.join(tmp, "origin.git");
  const publisher = path.join(tmp, "publisher");
  const local = path.join(tmp, "local");
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(publisher, { recursive: true });

  git(["init", "--bare", origin], tmp);
  git(["symbolic-ref", "HEAD", "refs/heads/main"], origin);
  git(["init", "-b", "main"], publisher);
  git(["config", "user.name", SIGNER_ONE.name], publisher);
  git(["config", "user.email", SIGNER_ONE.email], publisher);
  git(["config", "user.signingkey", FPR_ONE], publisher);
  fs.writeFileSync(path.join(publisher, "base.txt"), "base\n");
  git(["add", "."], publisher);
  git(["commit", "-m", "base"], publisher);
  git(["remote", "add", "origin", origin], publisher);
  git(["push", "origin", "main"], publisher);

  git(["clone", origin, local], tmp);
  git(["config", "user.name", SIGNER_ONE.name], local);
  git(["config", "user.email", SIGNER_ONE.email], local);
  return { tmp, origin, publisher, local, stateDir };
}

function cleanupFixture(fixture: Fixture): void {
  fs.rmSync(fixture.tmp, { recursive: true, force: true });
}

function metadataFor(
  tagInfo: { version: string; channel: string },
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    version: tagInfo.version,
    channel: tagInfo.channel,
    description: `Resumo ${tagInfo.version}`,
    changes: ["Mudança relevante"],
    minCompatibility: null,
    runtime: { node: ">=0.0.0" },
    requiresMigrations: false,
    securityUpdate: false,
    specialInstructions: [],
    rollbackLimitations: null,
    ...overrides,
  };
}

function publishRelease(
  fixture: Fixture,
  tag: string,
  options: {
    metadata?: Record<string, unknown> | null;
    tagMode?: "signed" | "annotated" | "lightweight";
    signer?: "one" | "two";
    signerTwo?: boolean;
  } = {},
): { commit: string; tagObject: string } {
  const parsed = releaseChannel.parseSemverTag(tag);
  if (!parsed) throw new Error(`tag inválida no teste: ${tag}`);
  const metadata =
    options.metadata === undefined
      ? metadataFor(parsed)
      : options.metadata === null
        ? null
        : options.metadata;
  if (metadata === null) {
    if (fs.existsSync(path.join(fixture.publisher, "release-metadata.json"))) {
      fs.rmSync(path.join(fixture.publisher, "release-metadata.json"));
    }
  } else {
    fs.writeFileSync(
      path.join(fixture.publisher, "release-metadata.json"),
      `${JSON.stringify(metadata, null, 2)}\n`,
    );
  }
  git(["add", "-A"], fixture.publisher);
  git(["commit", "--allow-empty", "-m", `release ${tag}`], fixture.publisher);

  const mode = options.tagMode ?? "signed";
  try {
    git(["rev-parse", "-q", "--verify", `refs/tags/${tag}`], fixture.publisher);
    git(["tag", "-d", tag], fixture.publisher);
  } catch {
    /* tag ainda não existe no publisher */
  }
  if (mode === "signed") {
    if (options.signer === "two") {
      git(["config", "user.name", SIGNER_TWO.name], fixture.publisher);
      git(["config", "user.email", SIGNER_TWO.email], fixture.publisher);
      git(["config", "user.signingkey", FPR_TWO], fixture.publisher);
    } else {
      git(["config", "user.name", SIGNER_ONE.name], fixture.publisher);
      git(["config", "user.email", SIGNER_ONE.email], fixture.publisher);
      git(["config", "user.signingkey", FPR_ONE], fixture.publisher);
    }
    git(["tag", "-s", tag, "-m", `release ${tag}`], fixture.publisher);
  } else if (mode === "annotated") {
    git(["tag", "-a", tag, "-m", `release ${tag}`], fixture.publisher);
  } else {
    git(["tag", tag], fixture.publisher);
  }
  git(["push", "--force", "origin", `refs/tags/${tag}`], fixture.publisher);
  const commit = git(["rev-parse", `${tag}^{commit}`], fixture.publisher);
  const tagObject = git(["rev-parse", `refs/tags/${tag}`], fixture.publisher);
  return { commit, tagObject };
}

function pinLocalAt(fixture: Fixture, ref: string): string {
  git(["fetch", "--tags", "--force", "origin"], fixture.local);
  git(["reset", "--hard", ref], fixture.local);
  return git(["rev-parse", "HEAD"], fixture.local);
}

function runWithGpg() {
  return (command: string, args: string[] = [], options: Record<string, unknown> = {}) =>
    realRun(command, args, {
      ...options,
      env: { ...baseGitEnv(), ...(options.env as Record<string, string> | undefined) },
    });
}

async function check(fixture: Fixture, update?: Record<string, unknown>) {
  const config: Record<string, unknown> = {
    version: 1,
    protectedContainers: [],
    healthChecks: [],
    pm2Apps: ["korrelo-api", "korrelo-web"],
    apiHealthUrl: "http://127.0.0.1:3001/health",
    webHealthUrl: "http://127.0.0.1:3000/",
  };
  if (update !== undefined) config.update = update;
  return releaseChannel.checkRelease({
    repoRoot: fixture.local,
    config,
    stateDir: fixture.stateDir,
    run: runWithGpg(),
  });
}

beforeAll(() => {
  FPR_ONE = createGpgKey(SIGNER_ONE);
  FPR_TWO = createGpgKey(SIGNER_TWO);
});

afterAll(() => {
  fs.rmSync(GNUPG_HOME, { recursive: true, force: true });
});

describe("fase 5 - semver e canais", () => {
  it("ordena SemVer corretamente (RC < estável; RC.N ordenado)", () => {
    const parse = releaseChannel.parseSemverTag;
    const compare = releaseChannel.compareParsedVersions;
    const ordered = [
      "v1.0.0-rc.1",
      "v1.0.0-rc.2",
      "v1.0.0",
      "v1.1.0-rc.1",
      "v1.1.0",
      "v2.0.0",
    ].map((tag) => parse(tag));
    for (let i = 0; i < ordered.length - 1; i += 1) {
      expect(compare(ordered[i], ordered[i + 1])).toBeLessThan(0);
    }
    expect(parse("v01.0.0")).toBeNull();
    expect(parse("v1.0")).toBeNull();
    expect(parse("release-1.0.0")).toBeNull();
  });

  it("canal stable ignora RC; candidate só é ativado explicitamente", async () => {
    const fixture = createFixture();
    try {
      publishRelease(fixture, "v1.0.0");
      pinLocalAt(fixture, "v1.0.0");
      publishRelease(fixture, "v1.1.0-rc.1");

      const stable = await check(fixture, { channel: "stable", trustedTagSigners: [FPR_ONE] });
      expect(stable.channel).toBe("stable");
      expect(stable.updateAvailable).toBe(false);
      expect(stable.installedVersion).toBe("1.0.0");

      const candidate = await check(fixture, {
        channel: "candidate",
        trustedTagSigners: [FPR_ONE],
      });
      expect(candidate.channel).toBe("candidate");
      expect(candidate.updateAvailable).toBe(true);
      expect(candidate.availableVersion).toBe("1.1.0-rc.1");
      expect(candidate.availableTag).toBe("v1.1.0-rc.1");

      const defaultConfig = releaseChannel.readUpdateConfig({ version: 1 });
      expect(defaultConfig.channel).toBe("stable");
      expect(defaultConfig.trustedTagSigners).toEqual([]);
    } finally {
      cleanupFixture(fixture);
    }
  });

  it("config local inválida/campo desconhecido/canal inválido/fingerprint inválido bloqueiam", () => {
    const base = {
      version: 1,
      protectedContainers: [],
      healthChecks: [],
      pm2Apps: ["korrelo-api", "korrelo-web"],
      apiHealthUrl: "http://127.0.0.1:3001/health",
      webHealthUrl: "http://127.0.0.1:3000/",
    };
    expect(() => installConfig.validateConfig({ ...base, update: { channel: "beta" } })).toThrow(
      /stable ou candidate/,
    );
    expect(() =>
      installConfig.validateConfig({ ...base, update: { channel: "stable", extra: true } }),
    ).toThrow(/campo desconhecido/);
    expect(() =>
      installConfig.validateConfig({
        ...base,
        update: { channel: "stable", trustedTagSigners: ["nome ou email"] },
      }),
    ).toThrow(/fingerprints/);
    expect(() => releaseChannel.readUpdateConfig({ update: { channel: "nightly" } })).toThrow(
      /canal de atualização inválido/,
    );
    expect(() =>
      releaseChannel.readUpdateConfig({ update: { trustedTagSigners: [FPR_ONE] } }).channel,
    ).not.toThrow();
  });
});

describe("fase 5 - identidade, confiança e fail-closed", () => {
  it("resolve tag assinada para SHA completo e lê metadados; SHA não vem do metadata", async () => {
    const fixture = createFixture();
    try {
      publishRelease(fixture, "v1.0.0");
      pinLocalAt(fixture, "v1.0.0");
      const release = publishRelease(fixture, "v1.2.0", {
        metadata: {
          ...metadataFor({ version: "1.2.0", channel: "stable" }),
          description: "Resumo da 1.2.0",
          changes: ["Correção A"],
          securityUpdate: true,
          requiresMigrations: true,
          specialInstructions: ["Faça backup manual"],
          rollbackLimitations: "Migration é irreversível sem backup",
        },
      });

      const result = await check(fixture, { channel: "stable", trustedTagSigners: [FPR_ONE] });
      expect(result.checked).toBe(true);
      expect(result.updateAvailable).toBe(true);
      expect(result.remoteCommit).toBe(release.commit);
      expect(result.availableVersion).toBe("1.2.0");
      expect(result.trust).toEqual({ verified: true, signer: FPR_ONE });
      expect(result.summary).toBe("Resumo da 1.2.0");
      expect(result.securityUpdate).toBe(true);
      expect(result.requiresMigrations).toBe(true);
      expect(result.specialInstructions).toEqual(["Faça backup manual"]);
      expect(result.rollbackLimitations).toBe("Migration é irreversível sem backup");
      expect(result.compatibility?.compatible).toBe(true);
    } finally {
      cleanupFixture(fixture);
    }
  });

  it("sem signer confiável, tag leve, tag anotada sem assinatura ou signer errado bloqueiam", async () => {
    const fixture = createFixture();
    try {
      publishRelease(fixture, "v1.0.0");
      pinLocalAt(fixture, "v1.0.0");

      publishRelease(fixture, "v1.1.0");
      const noSigner = await check(fixture, { channel: "stable", trustedTagSigners: [] });
      expect(noSigner.updateAvailable).toBe(false);
      expect(noSigner.reason).toMatch(/nenhum signer/);

      const wrongSigner = await check(fixture, {
        channel: "stable",
        trustedTagSigners: [FPR_TWO],
      });
      expect(wrongSigner.updateAvailable).toBe(false);
      expect(wrongSigner.reason).toMatch(/signer não confiável/);
    } finally {
      cleanupFixture(fixture);
    }

    for (const mode of ["annotated", "lightweight"] as const) {
      const second = createFixture();
      try {
        publishRelease(second, "v1.0.0");
        pinLocalAt(second, "v1.0.0");
        publishRelease(second, "v1.1.0", { tagMode: mode });
        const result = await check(second, {
          channel: "stable",
          trustedTagSigners: [FPR_ONE],
        });
        expect(result.updateAvailable).toBe(false);
        expect(result.reason).toMatch(mode === "lightweight" ? /tag anotada assinada/ : /assinatura/);
      } finally {
        cleanupFixture(second);
      }
    }

    const wrongKey = createFixture();
    try {
      publishRelease(wrongKey, "v1.0.0");
      pinLocalAt(wrongKey, "v1.0.0");
      publishRelease(wrongKey, "v1.1.0", { signer: "two" });
      const result = await check(wrongKey, {
        channel: "stable",
        trustedTagSigners: [FPR_ONE],
      });
      expect(result.updateAvailable).toBe(false);
      expect(result.reason).toMatch(/signer não confiável/);
    } finally {
      cleanupFixture(wrongKey);
    }
  });

  it("metadados ausentes, inválidos, com campo desconhecido ou divergentes bloqueiam", async () => {
    const fixture = createFixture();
    try {
      publishRelease(fixture, "v1.0.0");
      pinLocalAt(fixture, "v1.0.0");
      publishRelease(fixture, "v1.1.0", {
        metadata: metadataFor(
          { version: "1.1.0", channel: "stable" },
          { version: "9.9.9" },
        ),
      });
      const mismatch = await check(fixture, { channel: "stable", trustedTagSigners: [FPR_ONE] });
      expect(mismatch.updateAvailable).toBe(false);
      expect(mismatch.reason).toMatch(/diverge da tag/);

      publishRelease(fixture, "v1.2.0", {
        metadata: metadataFor(
          { version: "1.2.0", channel: "stable" },
          { sha: "a".repeat(40) },
        ),
      });
      const withSha = await check(fixture, { channel: "stable", trustedTagSigners: [FPR_ONE] });
      expect(withSha.updateAvailable).toBe(false);
      expect(withSha.reason).toMatch(/campo desconhecido: sha/);

      publishRelease(fixture, "v1.3.0", { metadata: null });
      const missing = await check(fixture, { channel: "stable", trustedTagSigners: [FPR_ONE] });
      expect(missing.updateAvailable).toBe(false);
      expect(missing.reason).toMatch(/metadados de release ausentes/);
    } finally {
      cleanupFixture(fixture);
    }

    expect(() =>
      releaseChannel.validateReleaseMetadata(
        metadataFor({ version: "1.0.0", channel: "stable" }, { requiresMigrations: "sim" }),
        releaseChannel.parseSemverTag("v1.0.0"),
      ),
    ).toThrow(/booleano/);
    expect(() =>
      releaseChannel.validateReleaseMetadata(
        metadataFor({ version: "1.0.0", channel: "stable" }, { runtime: { node: ">=22", other: true } }),
        releaseChannel.parseSemverTag("v1.0.0"),
      ),
    ).toThrow(/campo desconhecido/);
    expect(() =>
      releaseChannel.validateReleaseMetadata(
        metadataFor({ version: "1.0.0", channel: "stable" }, { version: "1.0.0-rc.1" }),
        releaseChannel.parseSemverTag("v1.0.0"),
      ),
    ).toThrow(/diverge da tag/);
  });

  it("detecta mutação/divergência de tag já conhecida", async () => {
    const fixture = createFixture();
    try {
      publishRelease(fixture, "v1.0.0");
      pinLocalAt(fixture, "v1.0.0");
      publishRelease(fixture, "v1.1.0");
      const first = await check(fixture, { channel: "stable", trustedTagSigners: [FPR_ONE] });
      expect(first.updateAvailable).toBe(true);
      const stateFile = releaseChannel.stateFilePath(fixture.stateDir);
      expect(fs.existsSync(stateFile)).toBe(true);

      // Move a tag para outro commit no remoto (simula mutação/divergência).
      fs.writeFileSync(path.join(fixture.publisher, "extra.txt"), "mutado\n");
      git(["add", "."], fixture.publisher);
      git(["commit", "-m", "outro commit"], fixture.publisher);
      git(["tag", "-f", "-s", "v1.1.0", "-m", "tag mutada"], fixture.publisher);
      git(["push", "--force", "origin", "refs/tags/v1.1.0"], fixture.publisher);

      const mutated = await check(fixture, { channel: "stable", trustedTagSigners: [FPR_ONE] });
      expect(mutated.updateAvailable).toBe(false);
      expect(mutated.reason).toMatch(/modificada|diverge/i);
    } finally {
      cleanupFixture(fixture);
    }
  });

  it("bloqueia downgrade, mesma versão em commit diferente e não fast-forward", async () => {
    const downgradeFixture = createFixture();
    try {
      publishRelease(downgradeFixture, "v1.0.0");
      pinLocalAt(downgradeFixture, "v1.0.0");
      // Tag local instalada mais nova que qualquer tag remota.
      git(["tag", "-a", "v2.0.0", "-m", "instalada local"], downgradeFixture.local);
      const result = await check(downgradeFixture, {
        channel: "stable",
        trustedTagSigners: [FPR_ONE],
      });
      expect(result.updateAvailable).toBe(false);
      expect(result.reason).toMatch(/downgrade não autorizado/);
    } finally {
      cleanupFixture(downgradeFixture);
    }

    const nonFF = createFixture();
    try {
      publishRelease(nonFF, "v1.0.0");
      pinLocalAt(nonFF, "v1.0.0");
      // HEAD local divergente (não é ancestral da release remota).
      fs.writeFileSync(path.join(nonFF.local, "local-only.txt"), "local\n");
      git(["add", "."], nonFF.local);
      git(["commit", "-m", "commit local divergente"], nonFF.local);
      publishRelease(nonFF, "v1.1.0");
      const result = await check(nonFF, { channel: "stable", trustedTagSigners: [FPR_ONE] });
      expect(result.updateAvailable).toBe(false);
      expect(result.reason).toMatch(/fast-forward/);
    } finally {
      cleanupFixture(nonFF);
    }

    const sameVersion = createFixture();
    try {
      publishRelease(sameVersion, "v1.0.0");
      pinLocalAt(sameVersion, "v1.0.0");
      // Remove a tag do origin e publica a mesma versão apontando para outro commit.
      // O estado ainda não conhece a tag; a divergência é pela identidade local x remota.
      git(["tag", "-d", "v1.0.0"], sameVersion.local);
      publishRelease(sameVersion, "v1.0.0", {
        metadata: metadataFor({ version: "1.0.0", channel: "stable" }, { description: "outro commit" }),
      });
      // Recria tag local no commit antigo para representar a versão instalada.
      git(["tag", "-a", "v1.0.0", "-m", "instalada"], sameVersion.local);
      const result = await check(sameVersion, {
        channel: "stable",
        trustedTagSigners: [FPR_ONE],
      });
      expect(result.updateAvailable).toBe(false);
      expect(result.reason).toMatch(/mesma versão|diverge|conhecid/i);
    } finally {
      cleanupFixture(sameVersion);
    }
  });

  it("bloqueia incompatibilidade de versão mínima e de runtime Node", async () => {
    const fixture = createFixture();
    try {
      publishRelease(fixture, "v1.0.0");
      pinLocalAt(fixture, "v1.0.0");
      publishRelease(fixture, "v1.1.0", {
        metadata: metadataFor(
          { version: "1.1.0", channel: "stable" },
          { minCompatibility: "1.5.0" },
        ),
      });
      const minBlocked = await check(fixture, {
        channel: "stable",
        trustedTagSigners: [FPR_ONE],
      });
      expect(minBlocked.updateAvailable).toBe(false);
      expect(minBlocked.reason).toMatch(/incompatível/);
      expect(minBlocked.compatibility?.compatible).toBe(false);

      publishRelease(fixture, "v1.2.0", {
        metadata: metadataFor(
          { version: "1.2.0", channel: "stable" },
          { runtime: { node: ">=999.0.0" } },
        ),
      });
      const nodeBlocked = await check(fixture, {
        channel: "stable",
        trustedTagSigners: [FPR_ONE],
      });
      expect(nodeBlocked.updateAvailable).toBe(false);
      expect(nodeBlocked.reason).toMatch(/Node/);

      expect(
        releaseChannel.evaluateNodeRequirement(
          ">=22.23.4 <23 || >=24.22.1 <25 || >=26.12.1 <27",
          "22.23.4",
        ).ok,
      ).toBe(true);
      expect(
        releaseChannel.evaluateNodeRequirement(
          ">=22.23.4 <23 || >=24.22.1 <25 || >=26.12.1 <27",
          "22.23.3",
        ).ok,
      ).toBe(false);
      expect(
        releaseChannel.evaluateNodeRequirement(">=22.23.4 <23", "23.0.0").ok,
      ).toBe(false);
      expect(releaseChannel.evaluateNodeRequirement(">=tomate", "22.23.4").ok).toBe(false);
    } finally {
      cleanupFixture(fixture);
    }
  });

  it("retorna checked=false em falha de rede/remote sem oferecer atualização", async () => {
    const fixture = createFixture();
    try {
      git(["remote", "set-url", "origin", path.join(fixture.tmp, "remote-ausente.git")], fixture.local);
      const result = await check(fixture, {
        channel: "stable",
        trustedTagSigners: [FPR_ONE],
      });
      expect(result.checked).toBe(false);
      expect(result.updateAvailable).toBe(false);
      expect(result.reason).toMatch(/falha de rede/);
    } finally {
      cleanupFixture(fixture);
    }
  });
});
