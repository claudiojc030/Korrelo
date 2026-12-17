import { parseLowMemoryStagedBuildManifest } from "./low-memory-staged-build";

describe("parseLowMemoryStagedBuildManifest", () => {
  const valid = {
    version: 1,
    lowMemory: {
      staged: true,
      stages: [
        { name: "compile", target: "lowmem-compile" },
        { name: "typecheck", target: "lowmem-typecheck" },
      ],
      finalTarget: "runner",
    },
  };

  it("aceita manifesto valido com etapas e target final", () => {
    expect(parseLowMemoryStagedBuildManifest(valid)).toEqual({
      version: 1,
      stages: [
        { name: "compile", target: "lowmem-compile" },
        { name: "typecheck", target: "lowmem-typecheck" },
      ],
      finalTarget: "runner",
    });
  });

  it("retorna null quando o projeto nao optou por staged", () => {
    expect(parseLowMemoryStagedBuildManifest({ version: 1 })).toBeNull();
    expect(parseLowMemoryStagedBuildManifest({ version: 1, lowMemory: { staged: false } })).toBeNull();
  });

  it("falha fechado em manifesto staged invalido", () => {
    expect(() => parseLowMemoryStagedBuildManifest({ ...valid, version: 2 })).toThrow(/version/);
    expect(() => parseLowMemoryStagedBuildManifest({ ...valid, lowMemory: { staged: true, stages: [] } })).toThrow(/nao vazia/);
    expect(() =>
      parseLowMemoryStagedBuildManifest({
        ...valid,
        lowMemory: { staged: true, stages: [{ name: "a", target: "s1" }, { name: "a", target: "s2" }] },
      }),
    ).toThrow(/duplicada/);
    expect(() =>
      parseLowMemoryStagedBuildManifest({
        ...valid,
        lowMemory: { staged: true, stages: [{ name: "a", target: "s1" }, { name: "b", target: "s1" }] },
      }),
    ).toThrow(/target duplicado/);
    expect(() =>
      parseLowMemoryStagedBuildManifest({
        ...valid,
        lowMemory: { staged: true, stages: [{ name: "../x", target: "s1" }] },
      }),
    ).toThrow(/etapa invalido/);
    expect(() =>
      parseLowMemoryStagedBuildManifest({
        ...valid,
        lowMemory: { staged: true, stages: [{ name: "a", target: "s1" }], finalTarget: "bad target" },
      }),
    ).toThrow(/finalTarget/);
  });
});
