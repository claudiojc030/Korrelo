/**
 * Testes do caminho de rollback rápido por artefatos.
 *
 * A restauração rápida só pode ser usada quando API e shared-types foram
 * capturados e web/dependências/Prisma não mudaram entre os commits.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const path = require("node:path");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const LIBS = path.resolve(__dirname, "..", "..", "..", "scripts", "rollout", "lib");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { canFastArtifactRollback } = require(path.join(LIBS, "rollout.cjs"));

const snapshot = {
  captured: [
    { name: "api-dist", rel: "apps/api/dist" },
    { name: "shared-types-dist", rel: "packages/shared-types/dist" },
  ],
};

function runner(stdout = "") {
  return async () => ({ code: 0, stdout, stderr: "" });
}

describe("rollback rápido por artefatos", () => {
  it("aceita quando API/shared estão no snapshot e nada mais mudou", async () => {
    const result = await canFastArtifactRollback({
      targetRepoRoot: "/tmp/repo",
      previousCommit: "1".repeat(40),
      candidateCommit: "2".repeat(40),
      artifactSnapshot: snapshot,
      run: runner(""),
    });
    expect(result.ok).toBe(true);
  });

  it("recusa se web, shared, lockfile ou Prisma mudaram", async () => {
    for (const changed of ["apps/web/app/page.tsx", "packages/shared-types/src/x.ts", "package-lock.json", "apps/api/prisma/schema.prisma"]) {
      const result = await canFastArtifactRollback({
        targetRepoRoot: "/tmp/repo",
        previousCommit: "1".repeat(40),
        candidateCommit: "2".repeat(40),
        artifactSnapshot: snapshot,
        run: runner(`${changed}\n`),
      });
      expect(result.ok).toBe(false);
    }
  });

  it("recusa snapshot incompleto", async () => {
    const result = await canFastArtifactRollback({
      targetRepoRoot: "/tmp/repo",
      previousCommit: "1".repeat(40),
      candidateCommit: "2".repeat(40),
      artifactSnapshot: { captured: [{ name: "api-dist" }] },
      run: runner(""),
    });
    expect(result.ok).toBe(false);
  });
});

export {};
