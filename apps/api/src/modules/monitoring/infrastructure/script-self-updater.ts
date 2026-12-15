import { BadRequestException, ConflictException, Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SelfUpdater, SelfUpdateStatus } from "../domain/self-updater";
import {
  createSelfUpdateJob,
  SELF_UPDATE_JOB_REPOSITORY,
  type SelfUpdateJob,
  type SelfUpdateJobRepository,
} from "../domain/self-update-job.entity";
import { formatDirtyWorkingTreeMessage, inspectWorkingTree } from "../../../infrastructure/git-working-tree";
import { sanitizeSelfUpdateLog } from "./self-update-log-sanitizer";
import { DeployQueueService } from "../../projects/infrastructure/deploy-queue.service";
import { FileSelfUpdateJobRepository } from "./file-self-update-job.repository";
import { UPDATE_CHECKER, type UpdateChecker } from "../domain/update-checker";

const FULL_SHA_RE = /^[0-9a-f]{40}$/;

function requireFullSha(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new BadRequestException(`${label}: SHA completo de 40 caracteres hexadecimais é obrigatório`);
  }
  const sha = value.trim().toLowerCase();
  if (!FULL_SHA_RE.test(sha)) {
    throw new BadRequestException(`${label}: SHA inválido (esperado 40 caracteres hexadecimais)`);
  }
  return sha;
}

const STEP_MARKER = "__KORRELO_UPDATE_STEP__";
const DONE_MARKER = "__KORRELO_UPDATE_DONE__";

/**
 * SINAIS DE ESPERA POR RECURSOS (lidos do log que o runner já grava).
 *
 * O resource guard do rollout (scripts/rollout/lib/resource-guard.cjs)
 * escreve, a cada tentativa:
 *
 *   [rollout] <label>: aguardando recursos
 *   swap em uso=601 MB (limite 512)
 *   load average (1min)=3.19 (limite 1.5)
 *   tentativa=1
 *   próxima checagem em 10s
 *
 * e, quando o host normaliza:
 *
 *   [rollout] <label>: recursos normalizados após 30s
 *
 * O operador precisa distinguir "TRAVADO" de "AGUARDANDO": inferimos o
 * estado comparando as duas últimas ocorrências no log. NADA é inventado:
 * os detalhes mostrados são exatamente os que o executor mediu.
 *
 * O executor NÃO é alterado - isto é só leitura do log já persistido.
 */
const WAITING_MARKER = "aguardando recursos";
const NORMALIZED_MARKER = "recursos normalizados";
const ATTEMPT_PATTERN = /^tentativa=(\d+)$/;
const NEXT_RETRY_PATTERN = /próxima checagem em (\d+)s/;

export interface ResourceWaitSignal {
  /** true quando a ÚLTIMA sinalização foi de espera (normalização é mais antiga). */
  waiting: boolean;
  /** Linhas de detalhe da espera (as medições do executor). */
  details: string[] | null;
  /** "próxima checagem em Ns" -> N. */
  nextRetryInSeconds: number | null;
  /** Número da tentativa. */
  attempt: number | null;
}

/**
 * Infere a espera por recursos a partir do log do runner.
 *
 * Regra: vale a ÚLTIMA sinalização. Se "aguardando recursos" é mais recente
 * que "recursos normalizados", o executor está esperando. Se um NOVO stage
 * começou depois, o job volta a "running" (o guard só escreve
 * "normalizados" quando o host normaliza, mas um stage novo também
 * significa que o rollout avançou).
 */
export function detectResourceWait(log: string): ResourceWaitSignal {
  const empty: ResourceWaitSignal = {
    waiting: false,
    details: null,
    nextRetryInSeconds: null,
    attempt: null,
  };
  if (!log) return empty;

  const lines = log.split("\n");
  let waitIndex = -1;
  let normalizedIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.includes(WAITING_MARKER)) waitIndex = i;
    else if (line.includes(NORMALIZED_MARKER)) normalizedIndex = i;
  }

  if (waitIndex < 0) return empty;
  // A normalização (ou um stage novo) é mais recente que a espera.
  if (normalizedIndex > waitIndex) return empty;

  // Um NOVO stage depois da espera significa que o rollout avançou (o guard
  // foi satisfied e o build começou): não está mais esperando.
  for (let i = waitIndex + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith(STEP_MARKER)) return empty;
  }

  // Coleta o bloco de detalhes da espera (até a linha "tentativa=").
  const details: string[] = [];
  let attempt: number | null = null;
  let nextRetryInSeconds: number | null = null;
  for (let i = waitIndex + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith("[")) break; // começa outro bloco do log
    const attemptMatch = ATTEMPT_PATTERN.exec(line);
    if (attemptMatch) {
      attempt = Number.parseInt(attemptMatch[1], 10);
      continue;
    }
    const retryMatch = NEXT_RETRY_PATTERN.exec(line);
    if (retryMatch) {
      nextRetryInSeconds = Number.parseInt(retryMatch[1], 10);
      continue;
    }
    details.push(line);
  }

  return {
    waiting: true,
    details: details.length > 0 ? details : null,
    nextRetryInSeconds: Number.isFinite(nextRetryInSeconds) ? nextRetryInSeconds : null,
    attempt: Number.isFinite(attempt) ? attempt : null,
  };
}

/**
 * Self-update do KORRELO - Wave 3: DESACOPLADO.
 *
 * O update do Core reinicia a própria API e o próprio Web. Antes, o rollout
 * era filho do processo da API: o `pm2 restart korrelo-api` matava a árvore
 * da API e o rollout morria junto (lock órfão, drain órfão, snapshot-after /
 * compare-projects / git-verify / worker-release nunca aconteciam).
 *
 * Agora o update roda num processo DETACHED, re-parentado para o init:
 * sobrevive ao restart da API, ao restart do Web, ao fechamento do
 * navegador e à queda do WebSocket.
 *
 * O que ele NUNCA pode:
 * - rodar no meio de um deploy de projeto (bloqueia se houver);
 * - descartar alteração local do working tree (aborta se estiver sujo);
 * - tocar em container, volume, rede ou banco de projeto (o script só
 *   builda o Core).
 */
@Injectable()
export class ScriptSelfUpdater implements SelfUpdater {
  private readonly logger = new Logger(ScriptSelfUpdater.name);

  constructor(
    private readonly deployQueue: DeployQueueService,
    @Inject(SELF_UPDATE_JOB_REPOSITORY) private readonly jobs: SelfUpdateJobRepository,
    @Optional() @Inject(UPDATE_CHECKER) private readonly updateChecker?: UpdateChecker,
  ) {}

  private get stateDir(): string {
    // KORRELO_STATE_DIR permite apontar para outro lugar (testes).
    return process.env.KORRELO_STATE_DIR ?? path.join(os.homedir(), ".korrelo");
  }

  private get logPath(): string {
    return path.join(this.stateDir, "update.log");
  }

  private get repoDir(): string {
    // ecosystem.config.js roda a API com cwd "./apps/api" a partir da raiz do
    // repo (mesmo em dev, "npm run start:dev --workspace=apps/api" tem o
    // mesmo cwd), então subir dois níveis sempre chega na raiz.
    // KORRELO_REPO_DIR permite apontar para outro lugar (testes).
    return process.env.KORRELO_REPO_DIR
      ? path.resolve(process.env.KORRELO_REPO_DIR)
      : path.resolve(process.cwd(), "..", "..");
  }

  /** Caminho do launcher detached (double fork). */
  private get launcherPath(): string {
    return path.join(this.repoDir, "apps", "api", "scripts", "self-update", "launch-detached.cjs");
  }

  async start(targetSha?: string): Promise<{ alreadyRunning: boolean; jobId: string; status: string }> {
    const current = await this.getCurrentJob();
    if (current && this.isJobActive(current)) {
      return { alreadyRunning: true, jobId: current.id, status: current.status };
    }

    // ------------------------------------------------------------------
    // 0. SHA autorizado: o servidor resolve o candidato remoto ATUAL e
    //    confirma o SHA apresentado. O frontend nunca escolhe um commit
    //    arbitrário; se a branch remota avançou, exige nova confirmação.
    // ------------------------------------------------------------------
    let authorizedCommit: string;
    let releaseStatus: Awaited<ReturnType<UpdateChecker["check"]>> | null = null;
    if (this.updateChecker) {
      let status: Awaited<ReturnType<UpdateChecker["check"]>>;
      try {
        status = await this.updateChecker.check();
      } catch {
        throw new ConflictException(
          "Não foi possível resolver o candidato remoto atual; atualização recusada.",
        );
      }
      releaseStatus = status;
      if (!status.checked || !status.updateAvailable || !status.remoteCommit) {
        throw new ConflictException(
          status.reason
            ? `Atualização recusada: ${status.reason}`
            : "Não foi possível resolver o candidato remoto atual; atualização recusada.",
        );
      }
      if (status.compatibility && status.compatibility.compatible === false) {
        throw new ConflictException(
          `Atualização recusada por incompatibilidade: ${status.compatibility.reasons.join("; ")}`,
        );
      }
      if (status.channel !== undefined && status.channel !== "stable" && status.channel !== "candidate") {
        throw new ConflictException("Canal de atualização inválido; atualização recusada.");
      }
      const remote = requireFullSha(status.remoteCommit, "Candidato remoto");
      if (targetSha !== undefined && targetSha !== null) {
        const requested = requireFullSha(targetSha, "SHA autorizado");
        if (requested !== remote) {
          throw new ConflictException(
            "O candidato remoto mudou desde a apresentação. Recarregue o status e confirme o novo SHA.",
          );
        }
      }
      authorizedCommit = remote;
    } else {
      authorizedCommit = requireFullSha(targetSha, "SHA autorizado");
    }

    // ------------------------------------------------------------------
    // 1. Working tree limpo? (o caso real: package-lock.json modificado)
    // ------------------------------------------------------------------
    const workingTree = await inspectWorkingTree(this.repoDir);
    if (!workingTree.clean) {
      // NÃO descarta nada - aborta e explica.
      throw new Error(formatDirtyWorkingTreeMessage(workingTree));
    }

    // ------------------------------------------------------------------
    // 2. Nenhum deploy de projeto em andamento
    // ------------------------------------------------------------------
    if (await this.deployQueue.hasActiveJob()) {
      throw new Error(
        "Existe um deploy de projeto em andamento: a atualização do Korrelo foi recusada. " +
          "Nenhum rollout do Core começa no meio de um deploy - tente novamente assim que o deploy terminar.",
      );
    }

    // ------------------------------------------------------------------
    // 3. DRAIN: nenhum novo deploy começa até o update terminar
    //
    // O drain aponta para o arquivo de PID do runner detached (ele é quem
    // realmente segura o update). Se o runner morrer, o drain é órfão e o
    // worker volta a aceitar jobs (sem esperar o TTL).
    // ------------------------------------------------------------------
    const job: SelfUpdateJob = {
      ...createSelfUpdateJob(this.newJobId()),
      authorizedCommit,
      candidateCommit: authorizedCommit,
      previousCommit: releaseStatus?.currentCommit ?? null,
      previousVersion: releaseStatus?.installedVersion ?? null,
      targetVersion: releaseStatus?.availableVersion ?? null,
      targetTag: releaseStatus?.availableTag ?? null,
      targetChannel: releaseStatus?.channel ?? null,
      targetSummary: releaseStatus?.summary ?? null,
      securityUpdate: releaseStatus?.securityUpdate ?? null,
      requiresMigrations: releaseStatus?.requiresMigrations ?? null,
    };
    // Persistido ANTES de drenar/spawnar: o runner e qualquer recuperação
    // posterior leem o SHA exato autorizado do job.
    await this.jobs.save(job);

    const scriptPath = path.join(this.repoDir, "scripts", "self-update.sh");
    const jobRepo = this.jobs as FileSelfUpdateJobRepository;
    const logFile = jobRepo.logPath(job.id);
    const pidFile = path.join(jobRepo.baseDir, `${job.id}.pid`);

    await this.deployQueue.drain("atualização do Korrelo", { updateRunId: job.id, pidFile });

    fs.mkdirSync(this.stateDir, { recursive: true });
    fs.writeFileSync(this.logPath, "");

    // O PM2 roda a API com NODE_ENV=production (ver ecosystem.config.js), e
    // isso é herdado pelo processo filho por padrão. Com NODE_ENV=production
    // no ambiente, o npm roda com omit=dev e as devDependencies (typescript
    // entre elas) não são instaladas - o build do Core quebra sem "tsc". O
    // rollout usa `npm ci --include=dev` (a flag vence o omit=dev), mas o
    // NODE_ENV é limpo aqui para não vazar para outros passos.
    const updateEnv: NodeJS.ProcessEnv = { ...process.env, KORRELO_AUTHORIZED_SHA: authorizedCommit };
    delete updateEnv.NODE_ENV;

    // O launcher faz o DOUBLE FORK: o rollout é re-parentado para o init e
    // sobrevive ao `pm2 restart korrelo-api` (que mata a árvore da API).
    const child = spawn(
      process.execPath,
      [
        this.launcherPath,
        "--pid-file",
        pidFile,
        "--log-file",
        logFile,
        "--job-file",
        jobRepo.jobPath(job.id),
        "--target-sha",
        authorizedCommit,
        "--cwd",
        this.repoDir,
        "--",
        "bash",
        scriptPath,
        "--target-sha",
        authorizedCommit,
      ],
      {
        cwd: this.repoDir,
        detached: true,
        stdio: "ignore",
        env: updateEnv,
      },
    );
    child.unref();

    // O PID do runner (o launcher escreve o arquivo). Serve para:
    // - saber se o update ainda está vivo (job "running" vs "interrupted");
    // - o drain saber se ainda tem dono.
    const runnerPid = await this.waitForRunnerPid(pidFile);
    await this.jobs.save({ ...job, pid: runnerPid, status: runnerPid ? "running" : "queued" });

    this.logger.log(
      `[update] self-update disparado (job ${job.id}, runner pid ${runnerPid ?? "?"}, launcher pid ${child.pid})`,
    );
    return { alreadyRunning: false, jobId: job.id, status: runnerPid ? "running" : "queued" };
  }

  /** Espera (pouco) o launcher gravar o PID do runner. */
  private async waitForRunnerPid(pidFile: string, timeoutMs = 2000): Promise<number | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const content = JSON.parse(fs.readFileSync(pidFile, "utf-8")) as { pid?: number };
        if (typeof content.pid === "number" && content.pid > 0) return content.pid;
      } catch {
        /* ainda não gravado */
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return null;
  }

  async getStatus(): Promise<SelfUpdateStatus> {
    const job = await this.getCurrentJob();
    if (!job) {
      return { running: false, percent: 0, label: "", done: false, success: null, log: "" };
    }
    return this.statusFromJob(job);
  }

  async getJob(id: string): Promise<SelfUpdateJob | null> {
    return this.jobs.findById(id);
  }

  async getJobLog(id: string): Promise<string> {
    const repo = this.jobs as FileSelfUpdateJobRepository;
    // O log é sanitizado ANTES de sair da API (a view também filtra, mas o
    // dado que trafega já vem limpo).
    return sanitizeSelfUpdateLog(repo.readLog(id));
  }

  /**
   * Startup da API: classifica jobs cujo runner morreu.
   *
   * - o runner ainda está vivo -> continua "running" (nada a fazer);
   * - o runner morreu MAS o log tem o marcador de conclusão -> o update
   *   terminou (completed/failed);
   * - o runner morreu SEM marcador -> "interrupted" (e o recovery status
   *   vai para recovery_required, porque ninguém sabe em que stage parou).
   *
   * Nunca toca em container de projeto.
   */
  async recoverInterruptedJobs(): Promise<SelfUpdateJob[]> {
    const recovered: SelfUpdateJob[] = [];
    const jobs = await this.jobs.list(20);
    for (const job of jobs) {
      if (!this.isJobActive(job)) continue;
      if (this.isRunnerAlive(job)) continue;

      const log = await this.getJobLog(job.id);
      const parsed = this.parseLog(log);
      const updated: SelfUpdateJob = {
        ...job,
        status: parsed.done ? (parsed.success ? "completed" : "failed") : "interrupted",
        finishedAt: job.finishedAt ?? new Date().toISOString(),
        progress: parsed.done ? 100 : job.progress,
        currentStage: parsed.done ? job.currentStage : job.currentStage,
        result: parsed.done ? (parsed.success ? "success" : "failed") : job.result,
        failureReason: parsed.done
          ? parsed.success
            ? null
            : (parsed.errorMessage ?? "o processo de atualização terminou com falha")
          : "o processo de atualização foi interrompido (processo encerrado sem conclusão)",
        recoveryStatus: parsed.done ? null : "recovery_required",
        lastMessage: parsed.done ? (parsed.errorMessage ?? job.lastMessage) : job.lastMessage,
      };
      await this.jobs.save(updated);
      recovered.push(updated);
      this.logger.warn(
        `[update] job ${job.id} classificado como ${updated.status} (o processo do runner não existe mais)`,
      );
    }
    return recovered;
  }

  /** Job mais recente (com o log já lido). */
  private async getCurrentJob(): Promise<SelfUpdateJob | null> {
    return this.jobs.findLatest();
  }

  /** Um job está ativo enquanto o runner estiver vivo. */
  private isJobActive(job: SelfUpdateJob): boolean {
    return ["queued", "running", "restarting", "verifying"].includes(job.status);
  }

  /** O processo do runner ainda existe? */
  private isRunnerAlive(job: SelfUpdateJob): boolean {
    if (!job.pid) return false;
    try {
      process.kill(job.pid, 0);
      return true;
    } catch (error) {
      // EPERM = o processo existe, mas não é nosso.
      return Boolean(error && (error as NodeJS.ErrnoException).code === "EPERM");
    }
  }

  private statusFromJob(job: SelfUpdateJob): SelfUpdateStatus {
    const log = this.getJobLogSync(job.id);
    const parsed = this.parseLog(log);
    // O progresso vem do JOB PERSISTIDO (o runner é quem o atualiza, mesmo
    // com a API reiniciando no meio). O log é o fallback quando o job ainda
    // não tem progresso gravado.
    const percent = job.progress > 0 ? job.progress : parsed.percent;
    const label = job.currentStage ?? parsed.label ?? "";
    // A espera por recursos é inferida do log que o runner já grava: nada
    // novo é persistido e o executor não muda.
    const wait = detectResourceWait(log);
    const status: SelfUpdateStatus = {
      running: this.isJobActive(job) && this.isRunnerAlive(job),
      percent: parsed.done ? 100 : percent,
      label,
      done: parsed.done || ["completed", "failed", "interrupted"].includes(job.status),
      success: parsed.done ? parsed.success : job.status === "completed" ? true : null,
      errorMessage: sanitizeSelfUpdateLog(
        parsed.errorMessage ?? job.failureReason ?? "",
      ).trim() || undefined,
      // O log que vai para a UI é sanitizado AQUI (no backend): nenhum
      // segredo trafega em direção ao frontend.
      log: sanitizeSelfUpdateLog(log),
      jobId: job.id,
      jobStatus: job.status,
      currentStage: job.currentStage ?? parsed.label ?? null,
      previousCommit: job.previousCommit,
      candidateCommit: job.candidateCommit,
      authorizedCommit: job.authorizedCommit ?? null,
      previousBranch: job.previousBranch,
      previousVersion: job.previousVersion ?? null,
      targetVersion: job.targetVersion ?? null,
      targetTag: job.targetTag ?? null,
      targetChannel: job.targetChannel ?? null,
      targetSummary: job.targetSummary ?? null,
      securityUpdate: job.securityUpdate ?? null,
      requiresMigrations: job.requiresMigrations ?? null,
      recoveryStatus: job.recoveryStatus,
      interrupted: job.status === "interrupted",
      // Observabilidade (novo): o operador vê se está EXECUTANDO ou
      // AGUARDANDO recursos, e há quanto tempo.
      waiting: wait.waiting,
      waitingDetails: wait.details
        ? wait.details.map((detail) => sanitizeSelfUpdateLog(detail))
        : null,
      nextRetryInSeconds: wait.nextRetryInSeconds,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      progress: parsed.done ? 100 : percent,
      lastMessage: job.lastMessage,
    };
    return status;
  }

  private getJobLogSync(id: string): string {
    const repo = this.jobs as FileSelfUpdateJobRepository;
    return repo.readLog(id);
  }

  private newJobId(): string {
    return `upd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  private parseLog(log: string): Omit<SelfUpdateStatus, "running"> {
    const lines = log.split("\n").filter(Boolean);
    let percent = 0;
    let label = "";
    let done = false;
    let success: boolean | null = null;
    let errorMessage: string | undefined;

    for (const line of lines) {
      if (line.startsWith(STEP_MARKER)) {
        const [, pct, lbl] = line.split("|");
        percent = Number.parseInt(pct, 10) || percent;
        label = lbl ?? label;
      } else if (line.startsWith(DONE_MARKER)) {
        const [, outcome, message] = line.split("|");
        done = true;
        success = outcome === "success";
        errorMessage = message;
      }
    }

    return { percent, label, done, success, errorMessage, log };
  }
}
