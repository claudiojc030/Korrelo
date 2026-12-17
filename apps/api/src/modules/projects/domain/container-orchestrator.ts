import type { LowMemoryBuildStageInvocation, LowMemoryStagedBuildConfig } from "./low-memory-staged-build";

export const CONTAINER_ORCHESTRATOR = Symbol("CONTAINER_ORCHESTRATOR");
/**
 * Compose ESTÁVEL de produção.
 *
 * Só é publicado depois que a versão nova passou no health de produção.
 * Uma falha de staging nunca escreve aqui (ver DeployProjectUseCase).
 */
export const COMPOSE_FILENAME = "docker-compose.korrelo.yml";
/** Cópia da configuração de produção anterior, guardada antes de publicar a nova. */
export const COMPOSE_PREVIOUS_FILENAME = "docker-compose.korrelo.previous.yml";
/**
 * Snapshot da configuração VIVA no início do deploy, usado pelo rollback.
 * É escrito antes de qualquer promoção e nunca contém a versão candidata.
 */
export const COMPOSE_ROLLBACK_FILENAME = "docker-compose.korrelo.rollback.yml";
/** Prefixo dos composes POR JOB (build/staging/promoção isolados). */
export const COMPOSE_JOB_PREFIX = "docker-compose.korrelo.job-";
export const ENV_FILENAME = ".env.korrelo";

/**
 * Nome do compose de um job de deploy.
 *
 * Cada tentativa usa o SEU arquivo: uma falha de staging não toca no compose
 * estável de produção. O jobId passa por um filtro conservador porque vira
 * nome de arquivo.
 */
export function jobComposeFilename(jobId: string): string {
  const safe = String(jobId || "unknown")
    .replace(/[^A-Za-z0-9_-]/g, "-")
    .slice(0, 64);
  return `${COMPOSE_JOB_PREFIX}${safe}.yml`;
}

/** true para arquivos de compose por job (não são o compose estável). */
export function isJobComposeFilename(name: string): boolean {
  return name.startsWith(COMPOSE_JOB_PREFIX) && name.endsWith(".yml");
}

export interface DatabaseServiceConfig {
  type: "postgres" | "redis" | "mongodb";
  // Nome do serviço no compose (também o hostname que o app usa pra
  // conectar) - "db" pro primeiro banco do projeto, "db-<tipo>" pra
  // qualquer banco adicional. Ver ManagedDatabase.serviceName.
  serviceName: string;
  username: string;
  password: string;
  databaseName: string;
  memoryLimitMb: number;
  // Só relevante pro Redis. Postgres/MongoDB já são sempre persistentes.
  persistent: boolean;
}

export interface StagingServiceConfig {
  containerName: string;
  hostPort: number;
  /** Limite de memória do container de staging (temporário). */
  memoryLimitMb?: number;
}

/**
 * Slot temporário de produção (blue-green): mesma configuração de produção do
 * `app`, em outra porta local, enquanto o container atual continua atendendo.
 */
export interface CandidateServiceConfig {
  containerName: string;
  hostPort: number;
}

export interface CandidateAction {
  deployJobId: string;
  projectId: string;
  candidateContainerName: string;
}

/**
 * Healthcheck Docker do container.
 *
 * Configurável por projeto e CONSERVADOR por padrão: só é aplicado quando
 * o projeto define explicitamente (a pasta de settings). Não assumimos que
 * "/" significa saúde perfeita para qualquer stack, e o `startPeriodSeconds`
 * existe justamente pra não matar um app que só demora pra subir.
 */
export interface HealthcheckConfig {
  enabled: boolean;
  path: string;
  intervalSeconds: number;
  timeoutSeconds: number;
  retries: number;
  startPeriodSeconds: number;
}

export interface DeployConfig {
  projectPath: string;
  containerName: string;
  hostPort: number;
  containerPort: number;
  memoryLimitMb: number;
  /**
   * Plano de recursos do builder isolado calculado para ESTE deploy (modo
   * automático). Ausente mantém o perfil explícito/legado de compatibilidade.
   */
  buildResources?: {
    memoryMb: number;
    cpuPercent: number;
    profileName: "economy" | "extended" | "auto";
    legacyOverride?: boolean;
    /** Build de baixa memória (capacidades específicas via build args). */
    lowMemory?: boolean;
    nodeHeapMb?: number | null;
    nodeOptions?: string | null;
  };
  /**
   * Fingerprint dos inputs de build (commit + Dockerfile + .dockerignore +
   * configuração da stack). Vai como label da imagem para validar reuso.
   */
  buildFingerprint?: string;
  /** Manifesto opt-in de build em etapas cacheaveis (low memory). */
  lowMemoryStaged?: LowMemoryStagedBuildConfig | null;
  databases: DatabaseServiceConfig[];
  // Deploy sem downtime: builda e testa numa instância de teste (porta e
  // container à parte) ANTES de mexer na versão em produção. Ver
  // DeployProjectUseCase e deployStaging/promote abaixo.
  staging: StagingServiceConfig;
  /**
   * Slot blue-green opcional (promoção sem trocar o container atual antes do
   * healthcheck). Presente só em jobs com troca de tráfego habilitada.
   */
  candidate?: CandidateServiceConfig;
  // --- Wave 2 -------------------------------------------------------
  // Nome da imagem (sem tag) - a tag é a versão (commit).
  imageName?: string;
  // Tag da imagem DESTA operação (staging/promoção) ou, no rollback, a da
  // imagem anterior. NUNCA é usada como default no compose: o arquivo exige
  // `${KORRELO_IMAGE_TAG:?}` e o Korrelo passa a variável explicitamente.
  imageTag?: string;
  /**
   * Compose usado por ESTA operação (relativo ao projectPath ou absoluto).
   * Staging/promoção usam o arquivo do job; rollback usa o estável.
   * Default: COMPOSE_FILENAME (estável).
   */
  composeFilePath?: string;
  /**
   * Arquivo de ambiente CONTROLADO pelo Korrelo, usado só para interpolação
   * do compose (`--env-file`). Evita que um `.env` do repositório do projeto
   * defina `KORRELO_IMAGE_TAG` ou outras variáveis do compose.
   */
  composeEnvFilePath?: string;
  // Caminho ABSOLUTO do arquivo de ambiente do projeto. Fica FORA do
  // diretório do projeto de propósito: assim ele nunca entra no contexto de
  // build (e nem numa camada de imagem).
  envFilePath?: string;
  // Arquivo de ambiente EXCLUSIVO do staging (variáveis `KORRELO_STAGING_*`
  // com o prefixo removido). Só o serviço `app_staging` lê este arquivo.
  stagingEnvFilePath?: string | null;
  projectId?: string;
  deployJobId?: string;
  commitSha?: string | null;
  // Healthcheck Docker opcional (só quando o projeto configura).
  healthcheck?: HealthcheckConfig | null;
  /**
   * Contrato de saúde do DEPLOY (staging, produção e rollback). Quando
   * `healthCheckPath` é definido, somente HTTP 2xx aprova a etapa.
   */
  healthCheckPath?: string | null;
  healthCheckRequire2xx?: boolean;
  /** Timeout de saúde da produção/rollback (default histórico: 30s). */
  healthTimeoutMs?: number;
  // Teto de swap do container. null = não emitir (comportamento padrão do
  // Docker: o container pode usar swap até 2x o mem_limit).
  memswapLimitMb?: number | null;
  /**
   * Isolamento opt-in de projeto de laboratório. Ausente/false = compose
   * idêntico ao atual (inclui `korrelo-shared`). Quando true, somente a rede
   * privada do projeto é usada e CPU/PIDs recebem limites explícitos.
   */
  isolation?: {
    enabled: boolean;
    cpus: number;
    pidsLimit: number;
    stagingCpus?: number;
    stagingPidsLimit?: number;
  } | null;
}

export interface TeardownConfig {
  projectPath: string;
  containerName: string;
  // Só true na exclusão definitiva do projeto (DeleteProjectUseCase). No
  // rollback de um deploy que falhou (DeployProjectUseCase) fica false/undefined
  // de propósito, pra não apagar o volume do banco numa tentativa que pode ser
  // corrigida e reimplantada em seguida.
  removeVolumes?: boolean;
  /** Tag usada apenas para interpolar o compose no `down` (nunca apaga imagem). */
  imageTag?: string;
  composeEnvFilePath?: string;
}

/**
 * Contexto obrigatório de qualquer operação que AFETE O CONTAINER DE
 * PRODUÇÃO (promover, fazer rollback).
 *
 * Sem ele, a operação é recusada: não existe caminho no código que recrie,
 * troque ou reverta o container de produção fora do fluxo normal de
 * DeployJob (Wave 2.1, Objetivo 10).
 */
export interface ProductionAction {
  /** Job de deploy que autorizou a operação. */
  deployJobId: string;
  /** Projeto dono do container. */
  projectId: string;
  /** Container alvo (tem que ser o de produção do projeto). */
  containerName: string;
  kind: "promote" | "rollback";
  /** Imagem anterior (obrigatória no rollback). */
  previousImage?: string | null;
}

/**
 * Estado observado do container de PRODUÇÃO (nunca inferido pelo banco).
 *
 * - `absent`: o Docker confirmou que o container não existe.
 * - `known`: container e referência de imagem verificados (o ID resolvido da
 *   referência bate com o ID da imagem que o container está usando).
 * - `unverified`: não foi possível COMPROVAR a identidade (Docker indisponível,
 *   referência solta, `sha256:...`, ID divergente). Nunca tratado como
 *   "produção intocada".
 */
export type ProductionContainerState =
  | { kind: "absent" }
  | { kind: "unverified"; containerId: string | null; reason: string }
  | { kind: "known"; containerId: string; imageReference: string; imageId: string; running: boolean };

export interface ContainerOrchestrator {
  // Builda e sobe SÓ a instância de teste (app_staging no compose), sem tocar
  // no container em produção (app) de jeito nenhum. Retorna stdout+stderr
  // combinados do docker compose, pro histórico de deploy mostrar o log real.
  deployStaging(config: DeployConfig): Promise<string>;
  /**
   * Garante que os containers dos bancos gerenciados existam e estejam
   * rodando antes de subir staging/promoção. Usa somente os serviços de banco
   * do compose, com `--no-recreate --no-deps`: nunca recria um banco existente
   * nem toca no container `app`. Exige o contexto de um DeployJob.
   */
  ensureDatabases?(config: DeployConfig, action?: ProductionAction): Promise<string>;
  /**
   * FASE 1 do pipeline sequencial (flag desligada = não usado):
   * constrói a imagem do job com `docker compose build app_staging`, SEM
   * criar/recriar container. Não toca na produção.
   */
  buildCandidate?(config: DeployConfig): Promise<string>;
  /**
   * Build de UMA etapa cacheavel (output cacheonly) ou da imagem final
   * (output docker/load) no builder isolado. Usado pelo pipeline em etapas.
   */
  buildLowMemoryStage?(
    config: DeployConfig,
    stage: LowMemoryBuildStageInvocation,
  ): Promise<string>;
  /** Libera o container do builder entre etapas mantendo o cache (--keep-state). */
  releaseBuildResources?(reason: string): Promise<unknown>;
  /** Cancela SOMENTE o builder isolado; nunca produção/daemon. */
  cancelBuild?(): Promise<unknown>;
  /** Amostra somente-leitura do cgroup do builder (métricas do build). */
  readBuildCgroup?(): Promise<import("../infrastructure/build-cgroup").BuildCgroupSample | null>;
  /**
   * FASE 2 do pipeline sequencial: sobe SOMENTE o staging a partir da imagem
   * já construída (`up --no-build --no-deps app_staging`). Nunca builda.
   */
  startStaging?(config: DeployConfig): Promise<string>;
  /** ID real (sha256:...) da imagem referenciada; null se ausente. */
  imageId?(reference: string): Promise<string | null>;
  /** ID da imagem que o CONTAINER está executando; null se indisponível. */
  containerImageId?(containerName: string): Promise<string | null>;
  /**
   * Metadados/labels da imagem (sem Config.Env) para validar identidade de
   * reuso. Retorna null quando não é possível comprovar.
   */
  imageMetadata?(reference: string): Promise<{
    imageId: string;
    labels: Record<string, string>;
    architecture: string | null;
    os: string | null;
  } | null>;
  // Só chamado depois que a instância de teste passou no health check. Recria
  // o serviço "app" de verdade reaproveitando a imagem já buildada (rápido,
  // não é um build novo) - esse é o único momento em que a versão em produção
  // é trocada.
  promote(config: DeployConfig, action?: ProductionAction): Promise<string>;
  /** Blue-green: sobe o slot candidato de produção em outra porta, sem tocar no `app` atual. */
  startCandidate?(config: DeployConfig, action?: CandidateAction): Promise<string>;
  /** Remove o slot candidato (idempotente). */
  removeCandidate?(config: DeployConfig): Promise<void>;
  /** Renomeia container (para preservar o antigo como `-previous` durante o switch). */
  renameContainer?(from: string, to: string): Promise<void>;
  stopContainer?(name: string): Promise<void>;
  startContainer?(name: string): Promise<void>;
  removeContainer?(name: string): Promise<void>;
  // Rollback: volta a produção para a imagem anterior (que já está no
  // servidor). NÃO mexe em volume nem em banco. Deve ser chamado com
  // `config.composeFilePath` apontando para o compose ESTÁVEL (configuração
  // conhecida como boa) e uma `imageTag` explícita (a tag anterior).
  rollback(config: DeployConfig, previousImage: string, action?: ProductionAction): Promise<string>;
  // Remove a instância de teste (sucesso ou falha, sempre no final).
  removeStaging(config: { projectPath: string; containerName: string; composeFilePath?: string }): Promise<void>;
  teardown(config: TeardownConfig): Promise<void>;
  // true quando o BuildKit está disponível (cache mounts e sintaxe moderna
  // de Dockerfile só funcionam com ele).
  supportsBuildKit(): Promise<boolean>;
  // A imagem existe no servidor? Usado como PRÉ-REQUISITO de promoção: sem a
  // imagem atual em produção não existe alvo confiável de rollback.
  imageReferenceExists(reference: string): Promise<boolean>;
  /**
   * Inspeciona o container de produção para saber QUAL imagem ele realmente
   * executa. Usado para adoção segura de projetos legados e para detectar se
   * uma promoção alterou a produção antes de falhar.
   */
  inspectProductionContainer(containerName: string): Promise<ProductionContainerState>;
  // Remove imagens DO PROJETO que não estão protegidas. As imagens
  // protegidas (atual, anterior, candidata) nunca são removidas.
  pruneProjectImages(config: { imageName: string; protectedImages: string[] }): Promise<string>;
  /**
   * Limpa cache de build não utilizado (BuildKit) e imagens DANGLING.
   *
   * NUNCA remove imagem com tag `commit-*`, container, volume ou banco.
   * Não lança: devolve o resultado de cada comando (ok/erro) para o chamador
   * registrar. A reserva mínima de cache é mantida.
   */
  pruneUnusedBuildArtifacts(): Promise<BuildArtifactPruneResult>;
}

/** Resultado de um comando de limpeza (nunca lança por falha do Docker). */
export interface BuildArtifactPruneOutcome {
  ok: boolean;
  /** Saída combinada (truncada) quando o comando terminou. */
  output: string | null;
  error: string | null;
}

export interface BuildArtifactPruneResult {
  /** `docker image prune -f` - só camadas sem tag. */
  imagePrune: BuildArtifactPruneOutcome;
  /** `docker builder prune -f --reserved-space <reserva>`. */
  builderPrune: BuildArtifactPruneOutcome;
  /** `docker buildx prune --builder korrelo-...` - só cache do builder isolado. */
  isolatedBuilderPrune?: BuildArtifactPruneOutcome;
  /** Reserva mínima de cache preservada (ex.: "2GB"). */
  reservedSpace: string;
}
