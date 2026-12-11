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
});
