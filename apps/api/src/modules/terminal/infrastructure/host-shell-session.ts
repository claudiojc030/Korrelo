import { Injectable } from "@nestjs/common";
import * as pty from "node-pty";
import type { ShellSession } from "../domain/shell-session";
import { PtyShellSession } from "./pty-shell-session";

class HostShellSession extends PtyShellSession {
  constructor() {
    let proc: pty.IPty | null = null;
    let error: string | null = null;
    try {
      proc = pty.spawn(process.env.SHELL ?? "bash", [], {
        name: "xterm-256color",
        cols: 80,
        rows: 24,
        cwd: process.env.HOME,
        env: process.env as Record<string, string>,
      });
    } catch (spawnError) {
      error = spawnError instanceof Error ? spawnError.message : String(spawnError);
    }
    super(proc, error, "host-shell");
  }
}

@Injectable()
export class HostShellSessionFactory {
  spawn(): ShellSession {
    return new HostShellSession();
  }
}
