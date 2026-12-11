import {
  computeBuildHeapMb,
  readBuildMemoryRequirementMb,
} from "./isolated-buildkit-builder";

describe("orçamento do build", () => {
  it("deriva o heap do limite real do builder, não do staging", () => {
    expect(computeBuildHeapMb(1024, {})).toBe(768);
    expect(computeBuildHeapMb(1536, {})).toBe(1152);
    expect(computeBuildHeapMb(512, {})).toBe(512);
  });

  it("respeita o ratio configurável dentro de limites seguros", () => {
    expect(computeBuildHeapMb(1024, { KORRELO_BUILD_HEAP_RATIO: "0.5" })).toBe(512);
    expect(computeBuildHeapMb(1024, { KORRELO_BUILD_HEAP_RATIO: "0.95" })).toBe(921);
    expect(computeBuildHeapMb(1024, { KORRELO_BUILD_HEAP_RATIO: "invalido" })).toBe(768);
  });

  it("soma recursos auxiliares ao requisito do preflight", () => {
    expect(
      readBuildMemoryRequirementMb({
        KORRELO_BUILDKIT_MEMORY_MB: "1024",
        KORRELO_BUILD_AUX_MEMORY_MB: "256",
      }),
    ).toBe(1280);
    expect(
      readBuildMemoryRequirementMb({
        KORRELO_BUILDKIT_MEMORY_MB: "1024",
        KORRELO_BUILD_AUX_MEMORY_MB: "384",
      }),
    ).toBe(1408);
  });

  it("perfil ampliado exige autorização e eleva o requisito para 1536 MB", () => {
    expect(() =>
      readBuildMemoryRequirementMb({ KORRELO_BUILD_PROFILE: "extended" }),
    ).toThrow(/autorização explícita/i);

    expect(
      readBuildMemoryRequirementMb({
        KORRELO_BUILD_PROFILE: "extended",
        KORRELO_BUILD_EXTENDED_AUTHORIZED: "1",
      }),
    ).toBe(1536);
  });

  it("respeita um requisito explícito maior sem encolher o do builder", () => {
    expect(
      readBuildMemoryRequirementMb({
        KORRELO_BUILDKIT_MEMORY_MB: "1024",
        KORRELO_BUILD_MEMORY_REQUIREMENT_MB: "2048",
      }),
    ).toBe(2048);
    expect(
      readBuildMemoryRequirementMb({
        KORRELO_BUILDKIT_MEMORY_MB: "1024",
        KORRELO_BUILD_MEMORY_REQUIREMENT_MB: "512",
      }),
    ).toBe(1280);
  });
});
