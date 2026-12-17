import type {
  ContainerOrchestrator,
  DeployConfig,
} from "../domain/container-orchestrator";
import type { SequentialPhaseOrchestrator } from "./sequential-deploy.runner";

/**
 * Adapta o ContainerOrchestrator ao subconjunto usado pelo pipeline
 * sequencial.
 *
 * Existe para impedir regressão de fiação: métodos opcionais como
 * `readBuildCgroup` e `imageMetadata` NÃO podem ser esquecidos no useFactory
 * do módulo. Foi exatamente esse esquecimento que deixou a telemetria do
 * BuildKit indisponível no primeiro Build Only real.
 */
export function adaptContainerOrchestrator(
  orchestrator: ContainerOrchestrator,
): SequentialPhaseOrchestrator {
  return {
    buildCandidate: (config: DeployConfig) => {
      if (!orchestrator.buildCandidate) throw new Error("orquestrador sem buildCandidate");
      return orchestrator.buildCandidate(config);
    },
    buildLowMemoryStage: (config: DeployConfig, stage) => {
      if (!orchestrator.buildLowMemoryStage) {
        throw new Error("orquestrador sem buildLowMemoryStage");
      }
      return orchestrator.buildLowMemoryStage(config, stage);
    },
    releaseBuildResources: (reason: string) => {
      if (!orchestrator.releaseBuildResources) return Promise.resolve({ released: false });
      return orchestrator.releaseBuildResources(reason);
    },
    cancelBuild: () => {
      if (!orchestrator.cancelBuild) return Promise.resolve({ cancelled: false });
      return orchestrator.cancelBuild();
    },
    readBuildCgroup: () => {
      if (!orchestrator.readBuildCgroup) return Promise.resolve(null);
      return orchestrator.readBuildCgroup();
    },
    startStaging: (config: DeployConfig) => {
      if (!orchestrator.startStaging) throw new Error("orquestrador sem startStaging");
      return orchestrator.startStaging(config);
    },
    imageId: (reference: string) => {
      if (!orchestrator.imageId) return Promise.resolve(null);
      return orchestrator.imageId(reference);
    },
    containerImageId: (containerName: string) => {
      if (!orchestrator.containerImageId) return Promise.resolve(null);
      return orchestrator.containerImageId(containerName);
    },
    ...(orchestrator.imageMetadata
      ? { imageMetadata: (reference: string) => orchestrator.imageMetadata!(reference) }
      : {}),
  };
}
