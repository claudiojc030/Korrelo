import { extractBuildObservationsFromLogs } from "./build-observations";

describe("observações de build a partir da telemetria persistida", () => {
  it("extrai build concluído e falha por saturação do builder", () => {
    const completed = {
      outcome: "completed",
      diagnosis: "none",
      samples: 4,
      durationMs: 1200,
      startedAt: "2026-12-16T10:00:00.000Z",
      build: { memoryMb: 2560, profile: "auto" },
      builder: {
        peakMemoryMb: 2200,
        anonPeakMb: 1700,
        cgroupPeakMemoryMb: 2500,
        maxMemoryMb: 2560,
      },
    };
    const failed = {
      outcome: "cancelled",
      diagnosis: "builder_memory_saturation",
      samples: 2,
      startedAt: "2026-12-16T09:00:00.000Z",
      build: { memoryMb: 1280 },
      builder: { peakMemoryMb: 1280, cgroupPeakMemoryMb: 1280, maxMemoryMb: 1280 },
    };
    const observations = extractBuildObservationsFromLogs([
      {
        recordCommit: null,
        log: `algum log\n[build] telemetria: ${JSON.stringify(completed)}\n`,
      },
      {
        log: `[build] telemetria: ${JSON.stringify(failed)}\n`,
      },
      { log: "[build] telemetria: {json quebrado" },
      { log: "sem telemetria" },
    ] as Array<{ log?: string | null }>);

    expect(observations).toHaveLength(2);
    expect(observations[0]).toMatchObject({
      source: "deploy-telemetry",
      memoryLimitMb: 2560,
      peakMb: 2200,
      anonPeakMb: 1700,
      outcome: "completed",
      diagnosis: null,
      confidence: "medium",
    });
    expect(observations[1]).toMatchObject({
      memoryLimitMb: 1280,
      peakMb: 1280,
      outcome: "cancelled",
      diagnosis: "builder_memory_saturation",
    });
  });

  it("ignora linha duplicada e não inventa observação sem limite de memória", () => {
    const telemetry = {
      outcome: "completed",
      diagnosis: "none",
      startedAt: "2026-12-16T10:00:00.000Z",
      build: { memoryMb: 2048 },
      builder: { peakMemoryMb: 900 },
    };
    const line = `[build] telemetria: ${JSON.stringify(telemetry)}`;
    const observations = extractBuildObservationsFromLogs([
      { log: `${line}\n${line}` },
      { log: "[build] telemetria: {\"outcome\":\"completed\"}" },
    ]);
    expect(observations).toHaveLength(1);
    expect(observations[0].memoryLimitMb).toBe(2048);
  });
});
