import { ConflictException, Inject, Injectable, Logger, OnApplicationShutdown, OnModuleInit, Optional } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  DEPLOY_JOB_REPOSITORY,
  type DeployJobRepository,
} from "../domain/deploy-job.repository";
import { DeployJob, type DeployJobTrigger } from "../domain/deploy-job.entity";
import type { AdaptiveMemoryResult } from "../domain/adaptive-memory";
import { WorkerLock } from "./worker-lock";
import { resolveWorkerRuntimePaths } from "./worker-paths";
import { ResourcePreflightService } from "./resource-preflight.service";
import { BuildResourcePlannerService } from "./build-resource-planner.service";
import type { BuildResourcePlan } from "../domain/build-resource-plan";
import { readBuildMemoryRequirementMb } from "./isolated-buildkit-builder";
import { BuildExclusiveWindow, type BuildExclusiveSnapshot } from "./build-exclusive-window";
import { resolveBuildProfile } from "../domain/build-profile";
import { DeployProjectUseCase } from "../application/deploy-project.use-case";
import {
  isSequentialBuildEnabledForProject,
  isSequentialDeployCandidate,
} from "../application/sequential-deploy.enablement";
import { PROJECT_REPOSITORY, type ProjectRepository } from "../domain/project.repository";

/**
 * FILA GLOBAL DE DEPLOY (concorrência = 1 na VPS inteira).
 *
 * Por que: na auditoria de 19/10/2026 ficou claro que dois builds
 * simultâneos (um por projeto) numa VPS de 1 vCPU é o caminho mais curto
 * pra derrubar o host. A serialização que existia era POR PROJETO - dois
 * projetos diferentes buildavam ao mesmo tempo.
 *
 * Garantias:
 * - UM job roda por vez na VPS inteira (fila global + lock de arquivo entre
 *   processos);
 * - o estado vive no SQLite (tabela DeployJob): um restart da API NÃO
 *   perde jobs enfileirados;
 * - jobs "running" quando a API morre são marcados "interrupted" no boot
 *   (startup recovery) e podem ser retentados de forma controlada;
 * - o mesmo commit do mesmo projeto não vira dois jobs (dedupe por
 *   projectId+commitSha); um job manual por projeto em aberto (dedupe por
 *   projeto);
 * - pushes seguidos se COALESCEM: se o job anterior ainda está na fila (não
 *   começou), ele é cancelado e o commit novo assume. Job já iniciado NUNCA
 *   é cancelado - e nenhum commit é misturado: cada job tem UM commit.
 * - antes de começar, o preflight confere RAM/disco/Docker: sem folga, o job
 *   volta pra fila (com backoff) em vez de derrubar a VPS.
 */
const POLL_INTERVAL_MS = 2_000;

/** Lê inteiro positivo de env, com fallback (tuning operacional, sem schema). */
function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function buildAdmissionDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env.KORRELO_BUILD_ADMISSION_DISABLED ?? "").trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

/**
 * Quantas vezes o worker tenta de novo quando o host está sem folga.
 * Configurável para o operador ajustar a janela de espera sem deploy de
 * código; o default (5 × 60 s crescentes ≈ 10 min) é o mesmo de antes.
 */
const MAX_RESOURCE_ATTEMPTS = envInt("KORRELO_DEPLOY_RESOURCE_MAX_ATTEMPTS", 5);
const RESOURCE_BACKOFF_BASE_MS = envInt("KORRELO_DEPLOY_RESOURCE_BACKOFF_MS", 60_000);
/**
 * Validade do drain: se um update morrer no meio e ninguém liberar, os
 * deploys voltam sozinhos depois deste tempo (nada fica pausado para sempre).
 */
const DRAIN_TTL_MS = 30 * 60 * 1000;

/** O processo existe? (EPERM = existe, mas é de outro usuário). */
function isProcessAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && (error as NodeJS.ErrnoException).code === "EPERM");
  }
}

/** Lê o PID de um arquivo {pid} (o do runner detached). */
function readPidFromFile(pidFile: string): number | null {
  try {
    const content = JSON.parse(fs.readFileSync(pidFile, "utf-8")) as { pid?: number };
    return typeof content.pid === "number" ? content.pid : null;
  } catch {
    return null;
  }
}

export interface EnqueueParams {
  projectId: string;
  commitSha: string | null;
  branch: string;
  trigger: DeployJobTrigger;
  /** true = reexecuta mesmo que o commit já tenha sido implantado. */
  force?: boolean;
}

export interface EnqueueResult {
  job: DeployJob;
  /** false quando o job já existia (dedupe) - nada foi criado. */
  created: boolean;
  /** true quando o worker está em drain: o job fica na fila, mas não começa. */
  deferred?: boolean;
}

export interface DeployJobRuntimeState {
  /** Job enfileirado antes do último boot do Core (precisa de resume explícito). */
  paused: boolean;
  /** true quando está na fila aguardando folga de recursos (backoff). */
  waitingForResources: boolean;
  /** Próxima verificação do preflight (ISO), quando conhecida. */
  nextAttemptAt: string | null;
  /** Limite de tentativas por falta de recursos (para o painel). */
  maxResourceAttempts: number;
  /** Última leitura de capacidade/memória usada pelo preflight (read-only). */
  resourceCheck?: DeployJobResourceCheck | null;
}

export interface DeployJobResourceCheck {
  availableMemoryMb: number | null;
  requiredMemoryMb: number | null;
  productionLimitMb: number | null;
  productionUsageMb: number | null;
  /**
   * FASE B (SIMULAÇÃO): comparação com a política adaptativa. Não altera a
   * decisão do preflight; o painel mostra a diferença enquanto se acumula
   * histórico em produção.
   */
  shadow: AdaptiveMemoryResult | null;
  /** Plano automático de build (dimensionamento por medição/host). */
  buildPlan?: BuildResourcePlan | null;
}

export interface DeployQueueStats {
  queued: number;
  running: number;
  succeeded: number;
  failed: number;
  interrupted: number;
  canceled: number;
  lastBuildDurationMs: number | null;
  lastDeployDurationMs: number | null;
  lastPreflight: Record<string, unknown> | null;
  draining: boolean;
}

@Injectable()
export class DeployQueueService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(DeployQueueService.name);

  /**
   * Momento em que este processo subiu. Jobs criados ANTES disso (ou seja,
   * enfileirados por uma versão anterior do Korrelo) ficam PAUSADOS: o
   * startup não pode disparar deploy nenhum.
   */
  private readonly processStartedAt = new Date();

  /**
   * Jobs pausados (id). Ficam na fila, mas o worker não os pega até um
   * "resume" explícito - é o que garante que uma atualização do Korrelo não
   * starts deploys que já estavam na fila.
   */
  private readonly pausedJobIds = new Set<string>();
  /** Job esperando por recursos: quando pode tentar de novo. */
  private readonly resourceWaitUntil = new Map<string, number>();
  /**
   * Tentativas de RECURSOS da janela atual, separadas do `attempt` total do
   * job. Um retry manual limpa esta entrada e abre uma nova janela limitada;
   * o histórico total (`attempt`) permanece no job.
   */
  private readonly resourceAttempts = new Map<string, number>();
  /** Serializa retries concorrentes do mesmo job. */
  private readonly retryingJobIds = new Set<string>();

  /**
   * Arquivo de drain (o estado de pausa sobrevive a um restart da API).
   * Resolvido pelo MESMO contrato do rollout, independente do WorkerLock.
   */
  private get drainFilePath(): string {
    return resolveWorkerRuntimePaths(process.env).drainPath;
  }
  private timer: NodeJS.Timeout | null = null;
  private working = false;
  private draining = false;
  private readonly buildWindow = new BuildExclusiveWindow();

  private lastBuildDurationMs: number | null = null;
  private lastDeployDurationMs: number | null = null;
  private lastPreflight: Record<string, unknown> | null = null;

  constructor(
    @Inject(DEPLOY_JOB_REPOSITORY) private readonly jobRepository: DeployJobRepository,
    @Inject(PROJECT_REPOSITORY) private readonly projectRepository: ProjectRepository,
    private readonly lock: WorkerLock,
    private readonly preflight: ResourcePreflightService,
    private readonly deployProject: DeployProjectUseCase,
    @Optional() private readonly buildResourcePlanner?: BuildResourcePlannerService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.pausePreExistingJobs();
    await this.recoverInterruptedJobs();
    this.recoverBuildWindowOnStartup();
    this.start();
  }

  /**
   * Restart do Core durante a janela exclusiva: se o operador já tinha
   * liberado a execução (ready/running), a liberação é INVALIDADA. O job
   * não roda sozinho após o boot; a janela vai para recovery_required e a
   * fila continua bloqueada até restauração e release explícitos.
   */
  private recoverBuildWindowOnStartup(): void {
    if (!this.buildWindow.isActive()) return;
    if (!this.buildWindow.snapshot()) {
      this.logger.error(
        "[deploy] janela exclusiva de Build Only ilegível; fila permanece BLOQUEADA até recuperação administrativa.",
      );
      return;
    }
    try {
      if (this.buildWindow.forceRecoveryAfterRestart()) {
        this.logger.warn(
          "[deploy] janela exclusiva estava ready/running no restart; execução invalidada e fila mantida bloqueada.",
        );
      }
    } catch (error) {
      this.logger.error(
        `[deploy] falha ao invalidar janela exclusiva no startup: ${(error as Error).message}`,
      );
    }
  }

  /**
   * DRAIN: o worker para de INICIAR novos jobs.
   *
   * Usado antes de uma atualização do próprio Korrelo: nenhum deploy de
   * projeto pode começar enquanto o Core está sendo atualizado.
   *
   * O estado é gravado em ARQUIVO (~/.korrelo/worker-drain) e não só em
   * memória, porque o self-update reinicia o processo da API: assim o drain
   * sobrevive ao restart e o worker não retoma sozinho.
   *
   * O arquivo tem validade (DRAIN_TTL_MS): se um update morrer no meio e
   * ninguém liberar o drain, os deploys voltam sozinhos depois do TTL (melhor
   * do que deixar o Korrelo sem deploys para sempre).
   *
   * Wave 3: o arquivo carrega QUEM colocou o drain (owner + updateRunId) e
   * o PID do processo responsável. Se esse PID não existir mais, o drain é
   * órfão (o update morreu com a API) e o worker volta sozinho - em vez de
   * ficar pausado até o TTL.
   */
  async drain(reason: string, owner?: { updateRunId?: string | null; pid?: number; pidFile?: string }): Promise<void> {
    this.draining = true;
    try {
      fs.mkdirSync(path.dirname(this.drainFilePath), { recursive: true });
      fs.writeFileSync(
        this.drainFilePath,
        JSON.stringify({
          at: new Date().toISOString(),
          reason,
          expiresAt: Date.now() + DRAIN_TTL_MS,
          // O rollout reconhece/adota apenas drain com owner "self-update";
          // o updateRunId identifica a operação sem trocar o owner.
          owner: "self-update",
          updateRunId: owner?.updateRunId ?? null,
          pid: owner?.pid ?? process.pid,
          // O runner detached grava o PID dele nesse arquivo (ele ainda não
          // existe quando o drain é criado). O worker resolve o PID real por
          // aqui para saber se o drain ainda tem dono vivo.
          pidFile: owner?.pidFile ?? null,
        }),
      );
      this.logger.warn(`[deploy] worker em DRAINING (${reason}) - nenhum novo deploy começa até liberar`);
    } catch (error) {
      this.logger.warn(`[deploy] não foi possível gravar o arquivo de drain: ${(error as Error).message}`);
    }
  }

  /** Libera o drain (volta a aceitar e executar jobs). */
  async releaseDrain(): Promise<void> {
    this.draining = false;
    try {
      fs.rmSync(this.drainFilePath, { force: true });
    } catch {
      /* best effort */
    }
    this.logger.log("[deploy] worker liberado (drain removido)");
  }

  /** true quando o worker está pausado (memória ou arquivo de drain válido). */
  isDraining(): boolean {
    if (this.draining) return true;
    try {
      if (!fs.existsSync(this.drainFilePath)) return false;
      const content = JSON.parse(fs.readFileSync(this.drainFilePath, "utf-8")) as {
        expiresAt?: number;
        pid?: number;
        pidFile?: string | null;
        persistent?: boolean;
        recoveryRequired?: boolean;
      };
      // Drain persistente (recuperação não confirmada) só é liberado por ação
      // explícita do operador (releaseDrain); nunca por TTL/PID morto.
      if (content.persistent === true || content.recoveryRequired === true) return true;
      const ownerPid = content.pidFile ? readPidFromFile(content.pidFile) : content.pid;
      // Dono VIVO mantém o drain, mesmo com TTL vencido. Idade não é prova
      // de que a operação terminou. Só dono comprovadamente morto ou ausente
      // (com JSON válido) pode ser recuperado automaticamente.
      if (typeof ownerPid === "number" && ownerPid > 0) {
        if (isProcessAlive(ownerPid)) return true;
        this.logger.warn(
          `[deploy] drain órfão (o processo ${ownerPid} não existe mais) - worker voltando a aceitar jobs`,
        );
        try {
          fs.rmSync(this.drainFilePath, { force: true });
        } catch {
          /* best effort */
        }
        return false;
      }
      if (content.expiresAt && content.expiresAt < Date.now()) {
        // TTL vencido e nenhum dono vivo: recuperação prevista do drain.
        // JSON inválido/ilegível continua fail-closed no catch acima.
        this.logger.warn("[deploy] drain expirado sem dono vivo - worker voltando a aceitar jobs");
        try {
          fs.rmSync(this.drainFilePath, { force: true });
        } catch {
          /* best effort */
        }
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * true quando há um deploy EM ANDAMENTO (job em execução ou worker
   * ocupado). Usado para impedir uma atualização do Korrelo no meio de um
   * deploy de projeto.
   */
  async hasActiveJob(): Promise<boolean> {
    if (this.working) return true;
    const running = await this.jobRepository.findAllByStatus("running");
    return running.length > 0;
  }

  onApplicationShutdown(): void {
    // Drenagem: para de pegar jobs novos. O job em andamento continua até
    // terminar (o processo só sai quando o Nest fecha - ver enableShutdownHooks).
    this.draining = true;
    this.stop();
    this.logger.log("[deploy] worker em drenagem: não pega mais jobs novos");
  }

  /**
   * Enfileira um deploy.
   *
   * Dedupe:
   * - webhook (commit conhecido): o mesmo (projeto, commit) não vira dois jobs.
   * - manual: um job em aberto por projeto (commit é resolvido na hora de
   *   rodar, porque no agendamento ainda não sabemos qual commit é).
   */
  private readonly enqueueChains = new Map<string, Promise<void>>();

  /**
   * Serializa o enfileiramento POR PROJETO.
   *
   * `findOpenByProject` + `create` não é atômico: dois cliques manuais
   * simultâneos (ou dois retries da UI) poderiam passar juntos pelo "não tem
   * job aberto" e criar dois jobs para o mesmo projeto. Com a cadeia por
   * projeto, a segunda chamada só avalia depois que a primeira terminou de
   * persistir. O Core roda um worker por processo; o `WorkerLock` continua
   * sendo a barreira entre processos.
   */
  async enqueue(params: EnqueueParams): Promise<EnqueueResult> {
    const previous = this.enqueueChains.get(params.projectId) ?? Promise.resolve();
    const current = previous.then(
      () => this.enqueueSerial(params),
      () => this.enqueueSerial(params),
    );
    const tail = current.then(
      () => undefined,
      () => undefined,
    );
    this.enqueueChains.set(params.projectId, tail);
    try {
      return await current;
    } finally {
      if (this.enqueueChains.get(params.projectId) === tail) {
        this.enqueueChains.delete(params.projectId);
      }
    }
  }

  private async enqueueSerial(params: EnqueueParams): Promise<EnqueueResult> {
    if (!this.buildWindow.isActive()) return this.enqueueSerialInner(params);

    // Fail-closed: arquivo ilegível mantém a fila bloqueada.
    const window = this.buildWindow.snapshot();
    if (!window) {
      throw new ConflictException(
        "Janela exclusiva de Build Only ilegível; fila bloqueada até recuperação administrativa.",
      );
    }
    if (params.trigger !== "build") {
      throw new ConflictException(
        "Janela exclusiva de Build Only ativa: apenas o Build Only autorizado pode ser enfileirado. " +
          "Nenhum outro deploy foi aceito.",
      );
    }
    if (window.allowedProjectId !== params.projectId) {
      throw new ConflictException(
        "Janela exclusiva de Build Only ativa para outro projeto; este pedido foi recusado.",
      );
    }
    if (window.state !== "armed") {
      throw new ConflictException(
        `Janela exclusiva já possui um Build Only (estado=${window.state}); ` +
          "nenhum outro job pode ser enfileirado até o release.",
      );
    }

    this.buildWindow.reserve(params.projectId);
    let createdJobId: string | null = null;
    try {
      const result = await this.enqueueSerialInner(params);
      if (!result.created || result.job.trigger !== "build") {
        throw new ConflictException(
          "Janela exclusiva ativa: o pedido não criou um novo Build Only; reserva desfeita.",
        );
      }
      createdJobId = result.job.id;
      // Vincula o job à janela. A execução ainda exige autorização explícita
      // pelo jobId e, depois, o ready do operador.
      this.buildWindow.bindJob(result.job.id);
      return result;
    } catch (error) {
      // Se NENHUM job foi criado, volta para "armed" com segurança. Se o job
      // existe mas o vínculo falhou, mantém "reserved" (fail-closed): a fila
      // continua bloqueada e o operador precisa cancelar o job órfão.
      if (!createdJobId) {
        try {
          this.buildWindow.revertReservation();
        } catch {
          /* fail-closed: se não puder voltar para armed, a fila continua bloqueada */
        }
      }
      throw error;
    }
  }

  private async enqueueSerialInner(params: EnqueueParams): Promise<EnqueueResult> {
    // ESTADO INDETERMINADO: nenhum deploy (auto, webhook ou manual) do MESMO
    // projeto pode começar até reconciliação segura. Outros projetos seguem.
    const project = await this.projectRepository.findById(params.projectId);
    if (project?.lastDeployStatus === "indeterminate") {
      throw new ConflictException(
        `O projeto "${project.name}" está em ESTADO INDETERMINADO (último deploy deixou produção/compose/banco sem coerência comprovada). ` +
          "Nenhum novo deploy é permitido até a reconciliação explícita (POST /projects/:id/reconcile).",
      );
    }

    const open = await this.jobRepository.findOpenByProject(params.projectId);
    if (open) {
      // Build Only é um modo NÃO promocional e não pode herdar um job
      // comercial, nem um job comercial pode herdar um Build Only.
      if (params.trigger === "build" && open.trigger !== "build") {
        throw new ConflictException(
          `Já existe um deploy ${open.trigger} (${open.status}) para este projeto. ` +
            "Aguarde terminar ou cancele antes de pedir o Build Only.",
        );
      }
      if (params.trigger !== "build" && open.trigger === "build") {
        throw new ConflictException(
          `Já existe um Build Only (${open.status}) para este projeto. ` +
            "Aguarde terminar ou cancele antes de pedir um deploy comercial.",
        );
      }
      // Staging-only NUNCA pode "herdar" um job aberto de outro gatilho: ele
      // promoveria a produção ao terminar. Recusa explícita em vez de mentir.
      if (params.trigger === "staging" && open.trigger !== "staging") {
        throw new ConflictException(
          `Já existe um deploy ${open.trigger} (${open.status}) para este projeto. ` +
            "Aguarde terminar ou cancele antes de pedir o staging-only.",
        );
      }
      const sameCommit = params.commitSha !== null && open.commitSha === params.commitSha;
      if (sameCommit) {
        return { job: open, created: false };
      }
      if (open.status === "running") {
        // Job em andamento: NUNCA é cancelado (não se mexe em build já
        // iniciado). O push novo entra na fila e roda depois.
        return { job: open, created: false };
      }
      if (open.status === "queued" && this.pausedJobIds.has(open.id) && params.trigger !== "webhook") {
        // Deploy MANUAL/staging é ação explícita do operador. Um job que ficou
        // pausado no startup (enfileirado antes da última atualização do
        // Korrelo) NÃO pode engolir esse clique: antes, o `enqueue` devolvia o
        // job pausado como se fosse o novo, nada rodava e a UI mostrava
        // sucesso. Aqui o job pausado é encerrado e o pedido explícito cria um
        // job novo, que resolve o commit atual da branch ao rodar.
        // A persistência vem ANTES de tirar da lista de pausados: se o save
        // falhar, o job continua pausado (não vira um job solto que ninguém
        // reivindica).
        await this.jobRepository.save(
          open.withError("Substituído por um deploy manual explícito", "canceled"),
        );
        this.pausedJobIds.delete(open.id);
        this.resourceWaitUntil.delete(open.id);
        this.logger.log(`[deploy] job pausado ${open.id} substituído por deploy ${params.trigger} explícito`);
      } else if (params.trigger === "webhook") {
        // Coalescência: o job na fila era de um commit superseded.
        this.logger.log(
          `[deploy] job ${open.id} (commit ${open.commitSha ?? "?"}) cancelado: substituído por ${params.commitSha ?? "?"}`,
        );
        const canceled = await this.jobRepository.save(
          open.withError("Substituído por um commit mais novo", "canceled"),
        );
        this.resourceWaitUntil.delete(canceled.id);
      } else {
        // Job já na fila para este projeto: não duplica. O worker o pega pelo
        // timer; o kick só antecipa quando ele está livre.
        if (!this.isDraining()) this.kick();
        return { job: open, created: false };
      }
    }

    if (params.commitSha) {
      const existing = await this.jobRepository.findByProjectAndCommit(params.projectId, params.commitSha);
      if (existing) {
        // Staging-only aprovado NÃO é "já implantado": um deploy real do mesmo
        // commit precisa rodar. Sem isso, o job único (projeto+commit) ficaria
        // succeeded como staging e o deploy promocional nunca aconteceria.
        // Build Only segue a mesma regra: valida a imagem, mas não substitui
        // um deploy comercial do mesmo commit.
        const stagingRequest = params.trigger === "staging";
        const buildRequest = params.trigger === "build";
        const stagingNeedsJob = stagingRequest && existing.trigger !== "staging";
        const nonPromotingValidated =
          existing.status === "succeeded" &&
          (existing.trigger === "staging" || existing.trigger === "build");
        const needsRealDeploy = nonPromotingValidated && !stagingRequest && !buildRequest;
        if (existing.status === "succeeded" && !params.force && !needsRealDeploy && !stagingNeedsJob) {
          // Já implantado, ou o mesmo Build Only/staging-only já foi validado.
          return { job: existing, created: false };
        }
        // Retry controlado: o mesmo commit volta pra fila.
        //
        // O job é único por (projeto, commit). Se o pedido atual é staging-only
        // e o job antigo era manual/webhook, o gatilho PRECISA ser atualizado;
        // caso contrário o worker promoveria a produção.
        const requeued = existing.requeued(params.trigger);
        this.resourceAttempts.delete(existing.id);
        this.resourceWaitUntil.delete(existing.id);
        this.logger.log(
          `[deploy] job ${existing.id} reativado (tentativa ${existing.attempt + 1}, gatilho ${params.trigger})`,
        );
        const saved = await this.jobRepository.save(requeued);
        this.kick();
        return { job: saved, created: true };
      }
    }

    const job = DeployJob.create({
      projectId: params.projectId,
      commitSha: params.commitSha,
      branch: params.branch,
      trigger: params.trigger,
    });
    const created = await this.jobRepository.create(job);
    const deferred = this.isDraining();
    if (buildAdmissionDisabled()) {
      // Gate de upgrade/canário: o job existe, mas fica PAUSADO até um resume
      // explícito. Remover a variável no mesmo processo não o executa sozinho.
      this.pausedJobIds.add(created.id);
      const paused = await this.jobRepository.save(
        created.withError(
          "Pausado: admissão de builds bloqueada (KORRELO_BUILD_ADMISSION_DISABLED). " +
            "Retome explicitamente após a liberação do canário.",
          "queued",
        ),
      );
      this.logger.warn(
        `[deploy] job ${created.id} enfileirado PAUSADO: admissão de builds bloqueada`,
      );
      return { job: paused, created: true, deferred: true };
    }
    this.logger.log(
      `[deploy] job ${created.id} enfileirado (projeto ${created.projectId}, commit ${created.commitSha ?? "?"}, gatilho ${created.trigger})`,
    );
    if (!deferred) this.kick();
    return { job: created, created: true, deferred };
  }

  /** Reexecuta um job interrompido/falho (retry controlado pela UI). */
  async retry(jobId: string): Promise<EnqueueResult | null> {
    if (this.buildWindow.isActive()) {
      throw new ConflictException(
        "Janela exclusiva de Build Only ativa: retry bloqueado até o release após restaurar Economy.",
      );
    }
    if (this.retryingJobIds.has(jobId)) {
      const current = await this.jobRepository.findById(jobId);
      return current ? { job: current, created: false } : null;
    }
    this.retryingJobIds.add(jobId);
    try {
      const job = await this.jobRepository.findById(jobId);
      if (!job) return null;
      if (job.isOpen) return { job, created: false };

      const requeued = await this.jobRepository.save(job.requeued());
      // NOVA janela de recursos; o `attempt` total continua no histórico.
      this.resourceAttempts.delete(jobId);
      this.resourceWaitUntil.delete(jobId);
      this.kick();
      return { job: requeued, created: true };
    } finally {
      this.retryingJobIds.delete(jobId);
    }
  }

  async getStats(): Promise<DeployQueueStats> {
    const [queued, running, succeeded, failed, interrupted, canceled, recent] = await Promise.all([
      this.jobRepository.countByStatus("queued"),
      this.jobRepository.countByStatus("running"),
      this.jobRepository.countByStatus("succeeded"),
      this.jobRepository.countByStatus("failed"),
      this.jobRepository.countByStatus("interrupted"),
      this.jobRepository.countByStatus("canceled"),
      this.jobRepository.findRecent(1),
    ]);
    const last = recent[0];
    return {
      queued,
      running,
      succeeded,
      failed,
      interrupted,
      canceled,
      lastBuildDurationMs: last?.buildDurationMs ?? this.lastBuildDurationMs,
      lastDeployDurationMs: last?.deployDurationMs ?? this.lastDeployDurationMs,
      lastPreflight: this.lastPreflight,
      draining: this.draining,
    };
  }

  async findRecent(limit = 20): Promise<DeployJob[]> {
    return this.jobRepository.findRecent(limit);
  }

  // ---------------------------------------------------------------------
  // JANELA EXCLUSIVA DE BUILD ONLY (administrativa e auditável).
  // ---------------------------------------------------------------------

  getBuildWindow(): { active: boolean; snapshot: BuildExclusiveSnapshot | null } {
    return { active: this.buildWindow.isActive(), snapshot: this.buildWindow.snapshot() };
  }

  /** Arma a janela. Nenhum job roda até authorize + ready explícitos. */
  async armBuildWindow(projectId: string, reason = "profile-switch-extended"): Promise<BuildExclusiveSnapshot> {
    if (!projectId?.trim()) {
      throw new ConflictException("projectId é obrigatório para armar a janela exclusiva.");
    }
    const project = await this.projectRepository.findById(projectId);
    if (!project) {
      throw new ConflictException(`Projeto ${projectId} não encontrado.`);
    }
    // A MESMA trava do worker garante que nenhum job está no intervalo entre
    // a checagem da fila e a criação do arquivo da janela. `working` cobre o
    // caso do próprio processo (o lock é reentrante por instância).
    if (this.working || this.lock.isHeldByMe()) {
      throw new ConflictException(
        "A fila está processando um job; a janela exclusiva só pode ser armada com o worker parado.",
      );
    }
    const acquired = await this.lock.acquire();
    if (!acquired) {
      throw new ConflictException(
        "A fila está processando um job; a janela exclusiva só pode ser armada com o worker parado.",
      );
    }
    try {
      const running = await this.jobRepository.countByStatus("running");
      if (running > 0) {
        throw new ConflictException(
          "Existe deploy em execução; a janela exclusiva só pode ser armada com a fila parada.",
        );
      }
      try {
        this.buildWindow.arm(projectId, reason);
      } catch (error) {
        throw new ConflictException((error as Error).message);
      }
    } finally {
      await this.lock.release();
    }
    this.logger.warn(
      `[deploy] janela exclusiva ARMADA para o projeto ${projectId}; fila global bloqueada até release.`,
    );
    return this.buildWindow.snapshot() as BuildExclusiveSnapshot;
  }

  /** Aprova o Build Only reservado. A autorização é vinculada ao jobId. */
  async authorizeBuildWindow(jobId: string): Promise<BuildExclusiveSnapshot> {
    const window = this.requireWindow();
    if (window.state !== "reserved") {
      throw new ConflictException(
        `Janela não está reservada (estado=${window.state}); autorização recusada.`,
      );
    }
    const job = await this.jobRepository.findById(jobId);
    if (!job) {
      throw new ConflictException(`Job ${jobId} não encontrado; autorização recusada.`);
    }
    if (job.projectId !== window.allowedProjectId) {
      throw new ConflictException("O job não pertence ao projeto autorizado pela janela.");
    }
    if (job.trigger !== "build") {
      throw new ConflictException("Somente um Build Only pode ser autorizado nesta janela.");
    }
    if (job.status !== "queued") {
      throw new ConflictException(
        `Job ${jobId} está com status ${job.status}; somente um job na fila pode ser autorizado.`,
      );
    }
    try {
      this.buildWindow.authorize(jobId);
    } catch (error) {
      throw new ConflictException((error as Error).message);
    }
    this.logger.warn(`[deploy] Build Only ${jobId} AUTORIZADO na janela exclusiva.`);
    return this.buildWindow.snapshot() as BuildExclusiveSnapshot;
  }

  /** Libera a execução do job autorizado, após validar o perfil Extended real. */
  async readyBuildWindow(): Promise<BuildExclusiveSnapshot> {
    const window = this.requireWindow();
    if (window.state !== "authorized" || !window.authorizedJobId) {
      throw new ConflictException(
        `Janela não está autorizada (estado=${window.state}); ready recusado.`,
      );
    }
    const job = await this.jobRepository.findById(window.authorizedJobId);
    if (!job || job.status !== "queued") {
      throw new ConflictException(
        `O Build Only autorizado não está mais na fila (status=${job?.status ?? "ausente"}).`,
      );
    }
    this.assertBuildProfile("extended");
    // A autorização/ready é a ação explícita equivalente ao "resume": o job
    // deixa de ser tratado como pausado pelo startup e começa com janela de
    // recursos nova.
    this.pausedJobIds.delete(window.authorizedJobId);
    this.resourceWaitUntil.delete(window.authorizedJobId);
    this.resourceAttempts.delete(window.authorizedJobId);
    try {
      this.buildWindow.markReady();
    } catch (error) {
      throw new ConflictException((error as Error).message);
    }
    this.logger.warn(
      `[deploy] janela exclusiva LIBERADA para o job ${window.authorizedJobId}.`,
    );
    this.kick();
    return this.buildWindow.snapshot() as BuildExclusiveSnapshot;
  }

  /** Desiste da execução antes do término (mantém a fila bloqueada). */
  abandonBuildWindow(reason = "operator-abandoned"): BuildExclusiveSnapshot {
    const window = this.requireWindow();
    if (window.state !== "recovery_required") {
      try {
        this.buildWindow.abandon(reason);
      } catch (error) {
        throw new ConflictException((error as Error).message);
      }
      this.logger.warn(`[deploy] janela exclusiva ABANDONADA (${reason}); fila continua bloqueada.`);
    }
    return this.buildWindow.snapshot() as BuildExclusiveSnapshot;
  }

  /**
   * Remove a trava e devolve a fila ao normal. Exige, no processo REAL:
   * perfil Economy 1024 MB / 60% CPU, admissão liberada, nenhum job running
   * e o Build Only autorizado fora de queued/running.
   */
  async releaseBuildWindow(): Promise<BuildExclusiveSnapshot> {
    const window = this.requireWindow();
    if (window.state !== "recovery_required") {
      throw new ConflictException(
        `Release recusado: estado=${window.state}; esperado recovery_required.`,
      );
    }
    if (window.authorizedJobId) {
      const job = await this.jobRepository.findById(window.authorizedJobId);
      if (job && (job.status === "queued" || job.status === "running")) {
        throw new ConflictException(
          `O Build Only autorizado ainda está ${job.status}; cancele/aguarde antes do release.`,
        );
      }
    }
    const running = await this.jobRepository.countByStatus("running");
    if (running > 0) {
      throw new ConflictException(
        "Há deploy em execução; a fila não pode ser liberada antes do término.",
      );
    }
    this.assertBuildProfile("economy");
    if (buildAdmissionDisabled()) {
      throw new ConflictException(
        "KORRELO_BUILD_ADMISSION_DISABLED ainda bloqueia a admissão; release recusado.",
      );
    }
    try {
      this.buildWindow.releaseAfterRecovery();
    } catch (error) {
      throw new ConflictException((error as Error).message);
    }
    this.logger.warn("[deploy] janela exclusiva REMOVIDA: fila global liberada no perfil Economy.");
    this.kick();
    return window;
  }

  private requireWindow(): BuildExclusiveSnapshot {
    if (!this.buildWindow.isActive()) {
      throw new ConflictException("Não existe janela exclusiva de Build Only ativa.");
    }
    const window = this.buildWindow.snapshot();
    if (!window) {
      throw new ConflictException(
        "Janela exclusiva ilegível; recuperação administrativa necessária.",
      );
    }
    return window;
  }

  private assertBuildProfile(expected: "economy" | "extended"): void {
    let profile: ReturnType<typeof resolveBuildProfile>;
    try {
      profile = resolveBuildProfile();
    } catch (error) {
      throw new ConflictException(
        `Perfil de build inválido no processo: ${(error as Error).message}`,
      );
    }
    if (profile.name !== expected) {
      throw new ConflictException(
        `Perfil de build atual é ${profile.name}; esperado ${expected}. ` +
          "A ação foi recusada e a fila permanece bloqueada.",
      );
    }
    if (expected === "economy" && profile.memoryMb !== 1024) {
      throw new ConflictException(
        `Economy exige 1024 MB, mas o processo está com ${profile.memoryMb} MB.`,
      );
    }
    if (profile.cpuPercent !== 60) {
      throw new ConflictException(
        `CPU do build deve ser 60%, mas o processo está com ${profile.cpuPercent}%.`,
      );
    }
  }

  /**
   * Estado OPERACIONAL de um job para o painel: pausa de startup, espera por
   * recursos e próximo instante de verificação. Tudo em memória do processo
   * do worker (o mesmo que executa), sem gravar nada.
   */
  describeJob(job: DeployJob, now = Date.now()): DeployJobRuntimeState {
    const until = this.resourceWaitUntil.get(job.id) ?? null;
    return {
      paused: this.pausedJobIds.has(job.id),
      waitingForResources: job.status === "queued" && job.stage === "waiting-resources",
      nextAttemptAt: until !== null && until > now ? new Date(until).toISOString() : null,
      maxResourceAttempts: MAX_RESOURCE_ATTEMPTS,
      resourceCheck: this.describeResourceCheck(),
    };
  }

  /** Última leitura do preflight, em formato estável para o painel. */
  private describeResourceCheck(): DeployJobResourceCheck | null {
    const metrics = this.lastPreflight;
    if (!metrics) return null;
    const numberOrNull = (value: unknown): number | null =>
      typeof value === "number" && Number.isFinite(value) ? value : null;
    const shadow = metrics.memoryPolicyShadow;
    return {
      availableMemoryMb: numberOrNull(metrics.freeMemMb),
      requiredMemoryMb: numberOrNull(metrics.requiredHostMemoryMb),
      productionLimitMb: numberOrNull(metrics.productionLimitMb),
      productionUsageMb: numberOrNull(metrics.productionUsageMb),
      shadow:
        shadow && typeof shadow === "object" ? (shadow as AdaptiveMemoryResult) : null,
      buildPlan:
        metrics && typeof metrics === "object" && "buildPlan" in metrics
          ? ((metrics as { buildPlan?: BuildResourcePlan | null }).buildPlan ?? null)
          : null,
    };
  }

  /**
   * Cancela uma SOLICITAÇÃO ainda na fila. Job em execução nunca é cancelado
   * (o build já começou e derrubá-lo no meio é pior que esperar terminar).
   */
  async cancel(jobId: string): Promise<
    { ok: true; job: DeployJob } | { ok: false; reason: "not_found" | "not_queued"; job: DeployJob | null }
  > {
    const job = await this.jobRepository.findById(jobId);
    if (!job) return { ok: false, reason: "not_found", job: null };
    if (job.status !== "queued") return { ok: false, reason: "not_queued", job };

    const canceled = await this.jobRepository.save(job.withError("Cancelado pelo operador", "canceled"));
    this.pausedJobIds.delete(jobId);
    this.resourceWaitUntil.delete(jobId);
    this.logger.log(`[deploy] job ${jobId} cancelado pelo operador (estava na fila)`);
    return { ok: true, job: canceled };
  }

  /**
   * Jobs enfileirados ANTES do startup deste processo ficam PAUSADOS.
   *
   * Motivo (Objetivo 9 da Wave 2.1): atualizar/reiniciar o Korrelo não pode
   * disparar deploy nenhum. Um job antigo pode ter sido criado por uma
   * versão anterior do Korrelo (estado incompatível), por um projeto que
   * desde então mudou, ou simplesmente ser um push de antes do upgrade. Ele
   * só volta a rodar com um "resume" explícito (admin) - e, antes disso, a
   * reconciliação de runtime acontece e valida o estado.
   */
  async pausePreExistingJobs(): Promise<void> {
    const queued = await this.jobRepository.findAllByStatus("queued");
    const preExisting = queued.filter((job) => job.createdAt.getTime() < this.processStartedAt.getTime());
    if (preExisting.length === 0) return;

    for (const job of preExisting) {
      this.pausedJobIds.add(job.id);
      await this.jobRepository.save(
        job.withError(
          "Pausado: o job foi enfileirado antes da última atualização do Korrelo. Retome explicitamente após conferir o estado do projeto.",
          "queued",
        ),
      );
    }
    this.logger.warn(
      `[deploy] ${preExisting.length} job(s) enfileirado(s) antes do startup foram PAUSADOS (nenhum deploy é disparado automaticamente). ` +
        "Retome com POST /deploy-jobs/:id/resume depois de conferir o estado.",
    );
  }

  /** Retoma (libera) um job pausado. Ação explícita do administrador. */
  async resume(jobId: string): Promise<EnqueueResult | null> {
    if (this.buildWindow.isActive()) {
      throw new ConflictException(
        "Janela exclusiva de Build Only ativa: resume bloqueado até o release.",
      );
    }
    const job = await this.jobRepository.findById(jobId);
    if (!job) return null;
    this.pausedJobIds.delete(jobId);
    this.resourceAttempts.delete(jobId);
    this.resourceWaitUntil.delete(jobId);
    if (job.status === "queued") {
      this.kick();
    }
    return { job, created: false };
  }

  /** Jobs pausados no momento (diagnóstico). */
  listPausedJobIds(): string[] {
    return [...this.pausedJobIds];
  }

  /**
   * Startup recovery: job "running" quando a API morreu vira "interrupted".
   * Não reexecutamos sozinho (decisão do operador), mas o job continua
   * visível e pode ser reativado pela UI.
   */
  async recoverInterruptedJobs(): Promise<void> {
    const running = await this.jobRepository.findAllByStatus("running");
    for (const job of running) {
      this.logger.warn(
        `[deploy] job ${job.id} (projeto ${job.projectId}) estava "running" quando a API caiu - marcado como interrupted`,
      );
      await this.jobRepository.save(
        job.withError("A API reiniciou durante o deploy (job interrompido)", "interrupted"),
      );
    }
    if (running.length > 0) {
      this.logger.warn(`[deploy] ${running.length} job(s) interrompido(s) precisam de retry manual.`);
    }
  }

  private start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.processNextJob();
    }, POLL_INTERVAL_MS);
    // Dispara um tick logo no boot: um job enfileirado antes do restart
    // começa a rodar sem esperar o intervalo.
    void this.processNextJob();
  }

  private stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Dispara um tick logo no boot: um job enfileirado antes do restart
   *  começa a rodar sem esperar o intervalo. */
  private kick(): void {
    setTimeout(() => {
      void this.processNextJob();
    }, 0);
  }

  /** Ids em espera de recursos (backoff ainda válido). */
  private waitingJobIds(now = Date.now()): string[] {
    const ids: string[] = [];
    for (const [id, until] of this.resourceWaitUntil) {
      if (until > now) ids.push(id);
    }
    return ids;
  }

  /**
   * Processa o PRÓXIMO job da fila (se houver).
   *
   * Público porque é o ponto de entrada do worker (e o que os testes
   * chamam para exercitar a fila sem depender de timer).
   */
  async processNextJob(): Promise<void> {
    // GATE EXPLÍCITO DE ADMISSÃO: durante upgrade/canário, nenhum build começa
    // até o operador remover esta variável. Jobs webhook/manuais continuam na
    // fila; nada é executado e nenhum container é tocado.
    if (buildAdmissionDisabled()) return;
    // Em drain (atualização do Korrelo), nenhum job novo começa.
    if (this.isDraining()) return;
    if (this.working) return;

    // A trava é tomada ANTES de qualquer await: dois ticks que se
    // sobrepusessem (o timer + o kick após enfileirar) poderiam passar
    // juntos pelo check acima e rodar o MESMO job duas vezes.
    this.working = true;
    try {
      // Lock entre PROCESSOS: se outra instância da API já está trabalhando,
      // esta não compete.
      const acquired = await this.lock.acquire();
      if (!acquired) return;

      try {
        // Janela exclusiva de Build Only: só o job autorizado e marcado como
        // ready pode iniciar. Qualquer outro estado bloqueia a fila inteira.
        const windowActive = this.buildWindow.isActive();
        const windowState = windowActive ? this.buildWindow.snapshot() : null;
        if (windowActive && (!windowState || windowState.state !== "ready")) return;
        const authorizedJobId = windowState?.authorizedJobId ?? null;

        let job: DeployJob | null;
        if (windowState) {
          // Busca DIRETA pelo job autorizado: ele pode não ser o mais antigo
          // da fila e não pode ser "herdado" por outro job.
          if (!authorizedJobId) return;
          job = await this.jobRepository.findById(authorizedJobId);
          if (!job || job.status !== "queued") return;
        } else {
          // Fairness: um job aguardando recursos (backoff) NÃO bloqueia os
          // outros projetos da fila. Antes, o job mais antigo em espera era
          // devolvido pelo findNextQueued e o worker retornava sem olhar os
          // demais (head-of-line blocking).
          job = await this.jobRepository.findNextQueued([
            ...this.pausedJobIds,
            ...this.waitingJobIds(),
          ]);
          if (!job) return;
        }

        const waitUntil = this.resourceWaitUntil.get(job.id);
        if (waitUntil && waitUntil > Date.now()) {
          return;
        }

        if (windowState) this.buildWindow.markRunning(job.id);
        try {
          await this.runJob(job);
        } finally {
          if (windowState) {
            try {
              this.buildWindow.markRecovery(job.id);
            } catch (error) {
              this.logger.error(
                `[deploy] falha ao registrar recovery da janela exclusiva: ${(error as Error).message}`,
              );
            }
          }
        }
      } finally {
        await this.lock.release();
      }
    } catch (error) {
      this.logger.error(`[deploy] erro no worker da fila: ${(error as Error).message}`);
    } finally {
      this.working = false;
    }
  }

  /**
   * Soma dos limites de PRODUÇÃO já em uso (o que é intocável durante um
   * build). Vem do que a reconciliação observou no Docker.
   */
  private async sumProductionReservation(): Promise<number> {
    const projects = await this.projectRepository.findAll();
    return projects
      .filter((project) => project.status === "running")
      .reduce((sum, project) => sum + (project.productionMemoryLimitMb ?? 0), 0);
  }

  private async runJob(job: DeployJob): Promise<void> {
    // O preflight precisa saber quanto o container de teste vai reservar e
    // quanto a PRODUÇÃO existente já reservou (produção tem prioridade
    // máxima: nunca é reduzida pra "cabar" espaço de build).
    let stagingReservationMb = 0;
    let productionReservedMb = 0;
    let productionLimitMb = 0;
    let productionContainerName: string | null = null;
    try {
      const reservation = await this.deployProject.estimateMemoryReservation(job.projectId);
      stagingReservationMb = reservation.stagingLimitMb;
      productionLimitMb = reservation.productionLimitMb;
      productionReservedMb = await this.sumProductionReservation();
      // Container de produção do projeto: o consumo ATUAL dele é medido
      // (somente leitura) para o guard contar só o HEADROOM, não o limite
      // inteiro - MemAvailable já desconta o que ele usa hoje.
      const project = await this.projectRepository.findById(job.projectId);
      productionContainerName = project?.containerName ?? null;
    } catch (error) {
      this.logger.warn(
        `[deploy] não foi possível estimar a reserva de memória do projeto ${job.projectId}: ${(error as Error).message}`,
      );
    }

    // Jobs antigos/manuais sem SHA válido não podem cair silenciosamente no
    // legacy quando o projeto está autorizado ao pipeline sequencial. Falha
    // explícita antes de qualquer preflight/build; o operador cria um novo
    // deploy (que resolve o SHA no controller) ou refaz o job com SHA fixado.
    if (
      isSequentialBuildEnabledForProject(job.projectId) &&
      !/^[a-f0-9]{40}$/i.test((job.commitSha ?? "").trim())
    ) {
      await this.jobRepository.save(
        job.withError(
          "O pipeline sequencial exige um SHA completo de 40 caracteres fixado, mas este job " +
            "não tem um commit válido. Crie um novo deploy pelo painel para resolver o HEAD " +
            "da branch antes da fila.",
        ),
      );
      this.resourceAttempts.delete(job.id);
      this.resourceWaitUntil.delete(job.id);
      return;
    }

    // ESTRATÉGIA AUTORIZADA ANTES DO PREFLIGHT.
    //
    // O preflight do legacy soma a reserva de staging porque build e staging
    // acontecem no mesmo comando. No sequencial eles são fases separadas: a
    // fila deve cobrar apenas o requisito conservador da fase de BUILD. O
    // staging e a promoção reavaliam recursos nos seus próprios limites.
    //
    // Sem allowlist + SHA completo fixado, nada muda (legacy byte a byte).
    const strategy = isSequentialDeployCandidate(job.projectId, job.commitSha);
    const effectiveStagingReservationMb = strategy.eligible ? 0 : stagingReservationMb;

    let buildPlan: BuildResourcePlan | null = null;
    if (this.buildResourcePlanner) {
      try {
        const projectForPlan = await this.projectRepository.findById(job.projectId);
        if (projectForPlan) {
          buildPlan = await this.buildResourcePlanner.planForBuild({
            project: projectForPlan,
            productionLimitMb,
            stagingReservationMb: effectiveStagingReservationMb,
            commitSha: job.commitSha,
            containerName: projectForPlan.containerName,
          });
        }
      } catch (error) {
        this.logger.warn(
          `[deploy] não foi possível calcular o dimensionamento automático do job ${job.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    if (buildPlan?.auto && buildPlan.blocked) {
      const message = buildPlan.diagnosis.summary;
      this.lastPreflight = {
        availableMemoryMb: buildPlan.diagnosis.availableHostMemoryMb,
        requiredMemoryMb: buildPlan.diagnosis.requiredHostMemoryMb,
        productionLimitMb,
        productionUsageMb: null,
        shadow: null,
        buildPlan,
        deployStrategy: strategy.eligible ? "sequential" : "legacy",
        deployStrategyReason: strategy.reason,
      };
      this.logger.error(
        `[deploy] job ${job.id} (projeto ${job.projectId}) BLOQUEADO pelo dimensionamento automático: ${buildPlan.diagnosis.summary}`,
      );
      await this.jobRepository.save(
        job
          .withAttempt(job.attempt + 1)
          .withError(message, "failed"),
      );
      this.resourceAttempts.delete(job.id);
      this.resourceWaitUntil.delete(job.id);
      return;
    }

    const preflight = await this.preflight.check({
      activeBuilds: 0,
      requiredMemoryMb: buildPlan?.builderRequirementMb ?? readBuildMemoryRequirementMb(),
      stagingReservationMb: effectiveStagingReservationMb,
      productionReservedMb,
      productionLimitMb,
      productionContainerName,
    });
    this.lastPreflight = {
      ...(preflight.metrics as unknown as Record<string, unknown>),
      deployStrategy: strategy.eligible ? "sequential" : "legacy",
      deployStrategyReason: strategy.reason,
      buildPlan,
    };
    this.logger.log(
      `[deploy] job ${job.id} (projeto ${job.projectId}) estratégia de preflight: ` +
        `${strategy.eligible ? "sequential (fase de build)" : "legacy"} - ${strategy.reason}`,
    );

    if (!preflight.ok) {
      const reasonWithPlan =
        buildPlan?.auto && preflight.reason
          ? `${preflight.reason} Plano de build: ${buildPlan.diagnosis.summary}`
          : preflight.reason;
      const windowAttempt = (this.resourceAttempts.get(job.id) ?? 0) + 1;
      if (windowAttempt >= MAX_RESOURCE_ATTEMPTS) {
        this.logger.error(
          `[deploy] job ${job.id} (projeto ${job.projectId}) falhou por falta de recursos após ${windowAttempt} tentativas da janela atual: ${reasonWithPlan}`,
        );
        await this.jobRepository.save(
          job
            .withAttempt(job.attempt + 1)
            .withError(`Recursos insuficientes: ${reasonWithPlan}`, "failed"),
        );
        this.resourceAttempts.delete(job.id);
        this.resourceWaitUntil.delete(job.id);
        return;
      }
      const backoffMs = RESOURCE_BACKOFF_BASE_MS * windowAttempt;
      this.resourceAttempts.set(job.id, windowAttempt);
      this.resourceWaitUntil.set(job.id, Date.now() + backoffMs);
      this.logger.warn(
        `[deploy] job ${job.id} (projeto ${job.projectId}) aguardando recursos: ${reasonWithPlan} ` +
          `(tentativa ${windowAttempt}/${MAX_RESOURCE_ATTEMPTS}, nova tentativa em ${Math.round(backoffMs / 1000)}s)`,
      );
      await this.jobRepository.save(
        job
          .withAttempt(job.attempt + 1)
          .withStage("waiting-resources")
          .withError(reasonWithPlan ?? "sem recursos", "queued"),
      );
      return;
    }

    const startedAt = new Date();
    // Re-lê o job antes de começar: se ele já não está "queued" (outro
    // worker pegou, ou alguém cancelou), não roda de novo.
    const current = await this.jobRepository.findById(job.id);
    if (!current || current.status !== "queued") {
      return;
    }

    const running = current
      .withStatus("running")
      .withStage("queued")
      .withAttempt(current.attempt + 1)
      .withStartedAt(startedAt);
    await this.jobRepository.save(running);
    this.resourceWaitUntil.delete(job.id);
    this.resourceAttempts.delete(job.id);

    this.logger.log(
      `[deploy] job ${running.id} iniciado (projeto ${running.projectId}, commit ${running.commitSha ?? "?"})`,
    );

    try {
      await this.deployProject.executeJob(running);
      this.lastDeployDurationMs = Date.now() - startedAt.getTime();
      const finished = (await this.jobRepository.findById(running.id)) ?? running;
      await this.jobRepository.save(
        finished.withDurations(finished.buildDurationMs, this.lastDeployDurationMs),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`[deploy] job ${running.id} falhou: ${message}`);
      const current = (await this.jobRepository.findById(running.id)) ?? running;
      this.lastDeployDurationMs = Date.now() - startedAt.getTime();
      this.resourceAttempts.delete(running.id);
      await this.jobRepository.save(
        current.withError(message).withDurations(current.buildDurationMs, this.lastDeployDurationMs),
      );
    }
  }
}
