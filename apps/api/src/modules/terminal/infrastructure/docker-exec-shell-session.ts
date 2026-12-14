import { Injectable } from "@nestjs/common";
import * as pty from "node-pty";
import type { ShellSession, ShellSessionFactory } from "../domain/shell-session";
import { PtyShellSession } from "./pty-shell-session";

class DockerExecShellSession extends PtyShellSession {
  constructor(containerName: string) {
    let proc: pty.IPty | null = null;
    let error: string | null = null;
    try {
      proc = pty.spawn("docker", ["exec", "-it", containerName, "sh"], {
        name: "xterm-256color",
        cols: 80,
        rows: 24,
      });
    } catch (spawnError) {
      error = spawnError instanceof Error ? spawnError.message : String(spawnError);
    }
    super(proc, error, `docker-exec:${containerName.slice(0, 32)}`);
  }
}

@Injectable()
export class DockerExecShellSessionFactory implements ShellSessionFactory {
  spawn(containerName: string): ShellSession {
    return new DockerExecShellSession(containerName);
  }
}
