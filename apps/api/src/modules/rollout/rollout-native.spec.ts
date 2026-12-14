/**
 * Testes do caminho de rollback rápido por artefatos.
 *
 * A restauração rápida só pode ser usada quando:
 * - o HEAD atual é exatamente o commit candidato;
 * - o working tree não tem alteração rastreada;
 * - o snapshot contém API + shared-types e os artefatos existem;
 * - web/dependências/Prisma não mudaram entre os commits.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const fs = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const os = require("node:os");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const path = require("node:path");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const LIBS = path.resolve(__dirname, "..", "..", "..", "scripts", "rollout", "lib");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { canFastArtifactRollback } = require(path.join(LIBS, "rollout.cjs"));

const PREVIOUS = "1".repeat(40);
const CANDIDATE = "2".repeat(40);

function makeSnapshot(dir: string) {
  const root = path.join(dir, "snapshot");
  const api = path.join(root, "api-dist");
  const shared = path.join(root, "shared-types-dist");
  fs.mkdirSync(api, { recursive: true });
  fs.mkdirSync(shared, { recursive: true });
  return {
    root,
    captured: [
      { name: "api-dist", rel: path.join("apps", "api", "dist"), to: api },
      { name: "shared-types-dist", rel: path.join("packages", "shared-types", "dist"), to: shared },
    ],
  };
}

function runner(options: {
  head?: string;
  status?: string;
  changed?: string;
  ancestorCode?: number;
} = {}) {
  return async (command: string, args: string[] = []) => {
    if (command !== "git") return { code: 0, stdout: "", stderr: "" };
    const gitArgs = args[0] === "-C" ? args.slice(2) : args;
    if (gitArgs[0] === "rev-parse" && gitArgs[1] === "HEAD") {
      return { code: 0, stdout: `${options.head ?? CANDIDATE}\n`, stderr: "" };
    }
    if (gitArgs[0] === "status") {
      return { code: 0, stdout: `${options.status ?? ""}`, stderr: "" };
    }
    if (gitArgs[0] === "merge-base") {
      return { code: options.ancestorCode ?? 0, stdout: "", stderr: "" };
    }
    if (gitArgs[0] === "diff") {
      return { code: 0, stdout: `${options.changed ?? ""}`, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
}

describe("rollback rápido por artefatos", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-fast-rollback-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("aceita quando HEAD, working tree e snapshot provam a identidade", async () => {
    const result = await canFastArtifactRollback({
      targetRepoRoot: dir,
      previousCommit: PREVIOUS,
      candidateCommit: CANDIDATE,
      artifactSnapshot: makeSnapshot(dir),
      run: runner(),
    });
    expect(result.ok).toBe(true);
  });

  it("recusa se web, shared, lockfile ou Prisma mudaram", async () => {
    for (const changed of [
      "apps/web/app/page.tsx",
      "packages/shared-types/src/x.ts",
      "package-lock.json",
      "apps/api/prisma/schema.prisma",
    ]) {
      const result = await canFastArtifactRollback({
        targetRepoRoot: dir,
        previousCommit: PREVIOUS,
        candidateCommit: CANDIDATE,
        artifactSnapshot: makeSnapshot(dir),
        run: runner({ changed: `${changed}\n` }),
      });
      expect(result.ok).toBe(false);
    }
  });

  it("recusa snapshot incompleto ou artefato ausente", async () => {
    const snapshot = makeSnapshot(dir);
    const incomplete = {
      ...snapshot,
      captured: snapshot.captured.filter((item: { name: string }) => item.name === "api-dist"),
    };
    const result = await canFastArtifactRollback({
      targetRepoRoot: dir,
      previousCommit: PREVIOUS,
      candidateCommit: CANDIDATE,
      artifactSnapshot: incomplete,
      run: runner(),
    });
    expect(result.ok).toBe(false);
  });

  it("recusa quando o HEAD não é o candidato", async () => {
    const result = await canFastArtifactRollback({
      targetRepoRoot: dir,
      previousCommit: PREVIOUS,
      candidateCommit: CANDIDATE,
      artifactSnapshot: makeSnapshot(dir),
      run: runner({ head: "3".repeat(40) }),
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("HEAD");
  });

  it("recusa quando há alteração rastreada", async () => {
    const result = await canFastArtifactRollback({
      targetRepoRoot: dir,
      previousCommit: PREVIOUS,
      candidateCommit: CANDIDATE,
      artifactSnapshot: makeSnapshot(dir),
      run: runner({ status: " M package-lock.json\n" }),
    });
    expect(result.ok).toBe(false);
  });

  it("recusa quando o commit anterior não é ancestral", async () => {
    const result = await canFastArtifactRollback({
      targetRepoRoot: dir,
      previousCommit: PREVIOUS,
      candidateCommit: CANDIDATE,
      artifactSnapshot: makeSnapshot(dir),
      run: runner({ ancestorCode: 1 }),
    });
    expect(result.ok).toBe(false);
  });
});

export {};
