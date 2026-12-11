import {
  BuildProfileNotAuthorizedError,
  resolveBuildProfile,
} from "./build-profile";

describe("perfis de build", () => {
  it("economia é o padrão: 1024 MB e 60% CPU", () => {
    expect(resolveBuildProfile({})).toMatchObject({
      name: "economy",
      memoryMb: 1024,
      cpuPercent: 60,
      extendedAuthorized: false,
    });
  });

  it("ampliado exige autorização explícita", () => {
    expect(() => resolveBuildProfile({ KORRELO_BUILD_PROFILE: "extended" })).toThrow(
      BuildProfileNotAuthorizedError,
    );
    expect(() =>
      resolveBuildProfile({
        KORRELO_BUILD_PROFILE: "extended",
        KORRELO_BUILD_EXTENDED_AUTHORIZED: "0",
      }),
    ).toThrow(/autorização explícita/i);
  });

  it("ampliado autorizado usa 1280 MB e 60% CPU", () => {
    expect(
      resolveBuildProfile({
        KORRELO_BUILD_PROFILE: "extended",
        KORRELO_BUILD_EXTENDED_AUTHORIZED: "1",
      }),
    ).toMatchObject({
      name: "extended",
      memoryMb: 1280,
      cpuPercent: 60,
      extendedAuthorized: true,
    });
  });

  it("perfil desconhecido falha fechado", () => {
    expect(() => resolveBuildProfile({ KORRELO_BUILD_PROFILE: "turbo" })).toThrow(
      /Perfil de build inválido/,
    );
  });

  it("preserva compatibilidade sem KORRELO_BUILD_PROFILE explícito", () => {
    expect(
      resolveBuildProfile({ KORRELO_BUILDKIT_MEMORY_MB: "1024" }),
    ).toMatchObject({ name: "economy", memoryMb: 1024, legacyOverride: true });
    expect(
      resolveBuildProfile({ KORRELO_BUILDKIT_MEMORY_MB: "1536" }),
    ).toMatchObject({ name: "economy", memoryMb: 1536, legacyOverride: true });
  });

  it("falha quando a memória explícita conflita com o perfil", () => {
    expect(() =>
      resolveBuildProfile({
        KORRELO_BUILD_PROFILE: "economy",
        KORRELO_BUILDKIT_MEMORY_MB: "1536",
      }),
    ).toThrow(/Economy exige 1024 MB/);

    expect(() =>
      resolveBuildProfile({
        KORRELO_BUILD_PROFILE: "extended",
        KORRELO_BUILD_EXTENDED_AUTHORIZED: "1",
        KORRELO_BUILDKIT_MEMORY_MB: "1024",
      }),
    ).toThrow(/Ampliado exige 1280 MB/);
  });

  it("aceita memória explícita coerente com o perfil", () => {
    expect(
      resolveBuildProfile({
        KORRELO_BUILD_PROFILE: "extended",
        KORRELO_BUILD_EXTENDED_AUTHORIZED: "1",
        KORRELO_BUILDKIT_MEMORY_MB: "1280",
      }),
    ).toMatchObject({ name: "extended", memoryMb: 1280 });
  });

  it("recusa memória explícita inválida", () => {
    expect(() =>
      resolveBuildProfile({ KORRELO_BUILDKIT_MEMORY_MB: "abc" }),
    ).toThrow(/KORRELO_BUILDKIT_MEMORY_MB inválido/);
  });
});
