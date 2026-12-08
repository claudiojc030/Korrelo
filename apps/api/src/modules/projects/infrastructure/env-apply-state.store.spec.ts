import { computeEnvFingerprint } from "./env-apply-state.store";

describe("computeEnvFingerprint", () => {
  it("ignora ordem de digitação", () => {
    const a = computeEnvFingerprint([
      { key: "B", value: "2" },
      { key: "A", value: "1" },
    ]);
    const b = computeEnvFingerprint([
      { key: "A", value: "1" },
      { key: "B", value: "2" },
    ]);
    expect(a).toBe(b);
  });

  it("detecta alteração, inclusão e remoção", () => {
    const base = computeEnvFingerprint([{ key: "A", value: "1" }]);
    expect(computeEnvFingerprint([{ key: "A", value: "2" }])).not.toBe(base);
    expect(computeEnvFingerprint([{ key: "A", value: "1" }, { key: "B", value: "2" }])).not.toBe(base);
    expect(computeEnvFingerprint([])).not.toBe(base);
  });

  it("não inclui variáveis de staging no hash de produção", () => {
    const base = computeEnvFingerprint([{ key: "A", value: "1" }]);
    const withStaging = computeEnvFingerprint([
      { key: "A", value: "1" },
      { key: "KORRELO_STAGING_ONLY", value: "x" },
    ]);
    expect(withStaging).toBe(base);
  });
});
