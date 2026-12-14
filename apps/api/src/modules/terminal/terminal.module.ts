import { Module } from "@nestjs/common";
import { ProjectsModule } from "../projects/projects.module";
import { AuthModule } from "../auth/auth.module";
import { TerminalGateway } from "./presentation/terminal.gateway";
import { SystemTerminalGateway } from "./presentation/system-terminal.gateway";
import { DockerExecShellSessionFactory } from "./infrastructure/docker-exec-shell-session";
import { HostShellSessionFactory } from "./infrastructure/host-shell-session";
import { SHELL_SESSION_FACTORY } from "./domain/shell-session";
import { TerminalAuthService } from "./application/terminal-auth.service";

@Module({
  imports: [ProjectsModule, AuthModule],
  providers: [
    TerminalGateway,
    SystemTerminalGateway,
    TerminalAuthService,
    HostShellSessionFactory,
    { provide: SHELL_SESSION_FACTORY, useClass: DockerExecShellSessionFactory },
  ],
})
export class TerminalModule {}
