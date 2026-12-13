import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BuildExclusiveWindow, BuildExclusiveWindowError } from "./build-exclusive-window";

function makeWindow() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-exclusive-"));
  return { window: new BuildExclusiveWindow({ path: path.join(dir, "window.json") }), dir };
}

describe("BuildExclusiveWindow", () => {
  it("bloqueia até release explícito e não expira", () => {
    const { window, dir } = makeWindow();
    window.arm("proj-1", "teste");
    expect(window.isActive()).toBe(true);
    expect(window.snapshot()?.state).toBe("armed");
    expect(window.snapshot()?.authorizedJobId).toBeNull();
    expect(() => window.releaseAfterRecovery()).toThrow(/recovery_required/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reserva apenas o projeto autorizado e um único Build Only", () => {
    const { window, dir } = makeWindow();
    window.arm("proj-1", "teste");
    expect(() => window.reserve("proj-2")).toThrow(/não é o autorizado/);
    window.reserve("proj-1");
    expect(() => window.reserve("proj-1")).toThrow(/não está armada/);
    expect(() => window.bindJob("job-1")).not.toThrow();
    expect(() => window.bindJob("job-2")).toThrow(/já consumida/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("autoriza somente o job reservado e exige ready", () => {
    const { window, dir } = makeWindow();
    window.arm("proj-1", "teste");
    window.reserve("proj-1");
    window.bindJob("job-1");
    expect(() => window.authorize("job-2")).toThrow(/não corresponde/);
    window.authorize("job-1");
    expect(window.snapshot()).toMatchObject({ state: "authorized", authorizedJobId: "job-1" });
    expect(() => window.markRunning("job-1")).toThrow(/não é o autorizado/);
    window.markReady();
    window.markRunning("job-1");
    window.markRecovery("job-1");
    expect(window.snapshot()).toMatchObject({
      state: "recovery_required",
      authorizedJobId: "job-1",
    });
    window.releaseAfterRecovery();
    expect(window.isActive()).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("abandonar antes de running mantém a trava e permite release posterior", () => {
    const { window, dir } = makeWindow();
    window.arm("proj-1", "teste");
    window.reserve("proj-1");
    window.bindJob("job-1");
    window.authorize("job-1");
    window.abandon("operador desistiu");
    expect(window.snapshot()).toMatchObject({ state: "recovery_required" });
    expect(window.snapshot()?.reason).toBe("operador desistiu");
    // Uso único: não é possível autorizar outro job depois do abandono.
    expect(() => window.authorize("job-2")).toThrow(/não está reservada/);
    window.releaseAfterRecovery();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("restart em ready/running invalida a execução e mantém a fila bloqueada", () => {
    const { window, dir } = makeWindow();
    window.arm("proj-1", "teste");
    window.reserve("proj-1");
    window.bindJob("job-1");
    window.authorize("job-1");
    window.markReady();
    expect(window.forceRecoveryAfterRestart()).toBe(true);
    expect(window.snapshot()).toMatchObject({
      state: "recovery_required",
      reason: "process-restarted-during-window",
    });
    expect(() => window.markRunning("job-1")).toThrow(/não é o autorizado/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("restart em armed/reserved/authorized não libera a fila", () => {
    for (const state of ["armed", "reserved", "authorized"] as const) {
      const { window, dir } = makeWindow();
      window.arm("proj-1", "teste");
      if (state !== "armed") {
        window.reserve("proj-1");
        window.bindJob("job-1");
      }
      if (state === "authorized") window.authorize("job-1");
      expect(window.forceRecoveryAfterRestart()).toBe(false);
      expect(window.snapshot()?.state).toBe(state);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("timestamp antigo ou expiresAt vencido NÃO libera a trava", () => {
    const { window, dir } = makeWindow();
    window.arm("proj-1", "teste");
    const raw = JSON.parse(fs.readFileSync(window.file, "utf-8"));
    raw.updatedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    raw.expiresAt = Date.now() - 60_000;
    fs.writeFileSync(window.file, JSON.stringify(raw));
    expect(window.isActive()).toBe(true);
    expect(window.snapshot()?.state).toBe("armed");
    expect(() => window.reserve("proj-1")).not.toThrow();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("JSON inválido permanece ativo e fail-closed", () => {
    const { window, dir } = makeWindow();
    fs.writeFileSync(window.file, "{not-json");
    expect(window.isActive()).toBe(true);
    expect(window.snapshot()).toBeNull();
    expect(() => window.reserve("proj-1")).toThrow(BuildExclusiveWindowError);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reserva concorrente falha porque o lock é atômico", () => {
    const { window, dir } = makeWindow();
    window.arm("proj-1", "teste");
    const lock = `${window.file}.lock`;
    fs.mkdirSync(lock);
    expect(() => window.reserve("proj-1")).toThrow(/Lock ocupado/);
    fs.rmdirSync(lock);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
