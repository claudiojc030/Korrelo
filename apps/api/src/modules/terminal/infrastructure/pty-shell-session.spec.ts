import { spawn } from "node:child_process";
import * as pty from "node-pty";
import { PtyShellSession } from "./pty-shell-session";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitDead(pid: number, timeoutMs = 5000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !alive(pid);
}

describe("PtyShellSession - encerramento seguro de processo de laboratório", () => {
  it("encerra o processo pertencente à sessão, é idempotente e não mata processo alheio", async () => {
    const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      detached: false,
    });
    let session: PtyShellSession | null = null;
    try {
      const proc = pty.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        name: "xterm-256color",
        cols: 80,
        rows: 24,
      });
      session = new PtyShellSession(proc, null, "lab-test");
      const pid = session.pid!;
      expect(pid).toBeGreaterThan(0);
      expect(alive(pid)).toBe(true);
      expect(alive(unrelated.pid!)).toBe(true);

      // O handle não recebe sinal para PID alheio; somente o próprio pid.
      await session.terminate();
      await session.terminate();
      expect(await waitDead(pid)).toBe(true);
      // Processo que não pertence à sessão continua vivo.
      expect(alive(unrelated.pid!)).toBe(true);
    } finally {
      if (session) await session.terminate();
      if (unrelated.pid && alive(unrelated.pid)) {
        try {
          unrelated.kill();
        } catch {
          /* best effort */
        }
      }
    }
  });

  it("falha de spawn é reportada e terminate resolve de forma idempotente", async () => {
    const session = new PtyShellSession(null, "binário ausente", "lab-erro");
    const errors: string[] = [];
    session.onError((message) => errors.push(message));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(errors).toEqual(["binário ausente"]);
    await expect(session.terminate()).resolves.toBeUndefined();
    await expect(session.terminate()).resolves.toBeUndefined();
  });
});
