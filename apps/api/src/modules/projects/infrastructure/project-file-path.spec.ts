import { BadRequestException } from "@nestjs/common";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  resolveSafeProjectEntry,
  resolveSafeProjectPath,
  openRegularFileNoFollow,
  noFollowFlag,
} from "./project-file-path";
import { ListProjectFilesUseCase } from "../application/list-project-files.use-case";
import { ReadProjectFileUseCase } from "../application/read-project-file.use-case";
import { WriteProjectFileUseCase } from "../application/write-project-file.use-case";

function makeWorkspace(): { root: string; outside: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "korrelo-files-"));
  const root = path.join(base, "workspace");
  const outside = path.join(base, "outside");
  fs.mkdirSync(path.join(root, "src", "nested"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(root, "src", "app.ts"), "console.log('ok');\n");
  fs.writeFileSync(path.join(root, "src", "nested", "file.txt"), "nested\n");
  fs.writeFileSync(path.join(outside, "secret.txt"), "SEGREDO\n");
  return { root, outside };
}

describe("isolamento do editor de arquivos", () => {
  let root: string;
  let outside: string;
  let previousWorkspace: string | undefined;
  const projectId = "workspace";

  beforeEach(() => {
    const created = makeWorkspace();
    root = created.root;
    outside = created.outside;
    previousWorkspace = process.env.KORRELO_WORKSPACE_DIR;
    process.env.KORRELO_WORKSPACE_DIR = path.dirname(root);
  });

  afterEach(() => {
    if (previousWorkspace === undefined) delete process.env.KORRELO_WORKSPACE_DIR;
    else process.env.KORRELO_WORKSPACE_DIR = previousWorkspace;
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
  });

  function repo() {
    return { findById: jest.fn().mockResolvedValue({ id: projectId }) } as never;
  }

  it("operaÃ§Ãµes legÃ­timas: listar, ler e salvar arquivo regular dentro do workspace", async () => {
    const list = new ListProjectFilesUseCase(repo());
    const read = new ReadProjectFileUseCase(repo());
    const write = new WriteProjectFileUseCase(repo());

    const entries = await list.execute(projectId, "src");
    expect(entries.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(["app.ts", "nested"]),
    );
    await expect(read.execute(projectId, "src/app.ts")).resolves.toEqual({
      content: "console.log('ok');\n",
    });
    await write.execute(projectId, "src/app.ts", "updated\n");
    expect(fs.readFileSync(path.join(root, "src", "app.ts"), "utf-8")).toBe("updated\n");
    await expect(read.execute(projectId, "src/nested/file.txt")).resolves.toEqual({
      content: "nested\n",
    });
  });

  it("bloqueia path traversal e caminhos absolutos Linux/Windows", async () => {
    const read = new ReadProjectFileUseCase(repo());
    for (const candidate of [
      "../outside/secret.txt",
      "..\\outside\\secret.txt",
      "src/../../outside/secret.txt",
      "../outside/secret.txt".replace(/^\.\.\//, "src/../../"),
      "/etc/passwd",
      "\\\\server\\share\\secret.txt",
      "C:\\Windows\\win.ini",
      "C:/Windows/win.ini",
    ]) {
      await expect(read.execute(projectId, candidate)).rejects.toBeInstanceOf(BadRequestException);
    }
    for (const raw of ["../x", "/abs", "C:\\abs", "\\\\unc\\share", "a/../../b"]) {
      expect(() => resolveSafeProjectPath(root, raw)).toThrow(BadRequestException);
    }
    expect(() => resolveSafeProjectPath(root, "src/app.ts")).not.toThrow();
  });

  it("bloqueia arquivos protegidos (.git, .env*, compose de recovery)", async () => {
    const read = new ReadProjectFileUseCase(repo());
    fs.writeFileSync(path.join(root, ".env"), "JWT_SECRET=x\n");
    fs.writeFileSync(path.join(root, "docker-compose.korrelo.yml"), "x");
    fs.mkdirSync(path.join(root, ".git"));
    for (const candidate of [
      ".env",
      ".env.local",
      ".env.korrelo",
      "docker-compose.korrelo.yml",
      "docker-compose.korrelo.job-1.yml",
      ".git/config",
    ]) {
      await expect(read.execute(projectId, candidate)).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it("bloqueia symlink externo, diretÃ³rio intermediÃ¡rio simbÃ³lico e link pendente", async () => {
    const read = new ReadProjectFileUseCase(repo());
    const write = new WriteProjectFileUseCase(repo());
    if (process.platform !== "win32") {
      fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "external-file.txt"));
      await expect(read.execute(projectId, "external-file.txt")).rejects.toBeInstanceOf(BadRequestException);
      await expect(write.execute(projectId, "external-file.txt", "x")).rejects.toBeInstanceOf(BadRequestException);

      fs.symlinkSync(path.join(outside, "missing.txt"), path.join(root, "pending-link"));
      await expect(read.execute(projectId, "pending-link")).rejects.toBeInstanceOf(BadRequestException);
    } else {
      // No Windows sem privilÃ©gio de symlink de arquivo, usa junction
      // (tambÃ©m reportado como symbolic link por lstat).
      const junctionPending = path.join(root, "pending-link");
      fs.symlinkSync(path.join(outside, "missing.txt"), junctionPending, "junction");
      await expect(read.execute(projectId, "pending-link")).rejects.toBeInstanceOf(BadRequestException);
    }

    const linkDir = path.join(root, "linked-dir");
    try {
      fs.symlinkSync(outside, linkDir, process.platform === "win32" ? "junction" : "dir");
    } catch {
      // Ambiente sem permissÃ£o de criaÃ§Ã£o de link: cobre ao menos validaÃ§Ã£o lexical.
      return;
    }
    await expect(read.execute(projectId, "linked-dir/secret.txt")).rejects.toBeInstanceOf(BadRequestException);
    await expect(write.execute(projectId, "linked-dir/secret.txt", "x")).rejects.toBeInstanceOf(BadRequestException);
    const list = new ListProjectFilesUseCase(repo());
    await expect(list.execute(projectId, "linked-dir")).rejects.toBeInstanceOf(BadRequestException);
  });

  it("nÃ£o segue symlink/junction no componente final e usa lstat/realpath", async () => {
    const linkDir = path.join(root, "final-link");
    try {
      fs.symlinkSync(outside, linkDir, process.platform === "win32" ? "junction" : "dir");
    } catch {
      return;
    }
    await expect(resolveSafeProjectEntry(root, "final-link/secret.txt", "file")).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(noFollowFlag()).toBeGreaterThanOrEqual(0);

    // O_NOFOLLOW (quando suportado pelo SO) recusa o componente final symlink.
    if (process.platform !== "win32") {
      const symlinkFile = path.join(root, "final-file-link");
      fs.symlinkSync(path.join(outside, "secret.txt"), symlinkFile);
      await expect(openRegularFileNoFollow(symlinkFile, fs.constants.O_RDONLY)).rejects.toThrow();
    }
  });

  it("retorna 404 para arquivo inexistente e nÃ£o permite listar arquivo", async () => {
    const read = new ReadProjectFileUseCase(repo());
    const list = new ListProjectFilesUseCase(repo());
    await expect(read.execute(projectId, "src/nao-existe.txt")).rejects.toMatchObject({ status: 404 });
    await expect(list.execute(projectId, "src/app.ts")).rejects.toBeInstanceOf(BadRequestException);
  });
});

