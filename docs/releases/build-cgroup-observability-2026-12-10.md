# BuildKit cgroup indisponível no Build Only — causa e correção (2026-12-10)

## Causa comprovada

O leitor do cgroup existia, mas **não estava conectado ao runner**.

`projects.module.ts` construía o `SequentialDeployRunner` com um objeto
manual de dependências. Esse objeto encaminhava:

- `buildCandidate`
- `cancelBuild`
- `startStaging`
- `imageId`
- `containerImageId`

mas **não encaminhava `readBuildCgroup`**. Resultado: no runner,
`this.orchestrator.readBuildCgroup` era `undefined`, `cgroupProvider` ficava
`undefined` e todas as 119 amostras ficaram com `builder.available=false`.

O `DockerComposeOrchestrator` já implementava `readBuildCgroup`; o problema era
exclusivamente de fiação.

## Correção

- Novo `adaptContainerOrchestrator()` centraliza a adaptação do
  `ContainerOrchestrator` para o `SequentialDeployRunner`.
- O adapter encaminha explicitamente `readBuildCgroup` e `imageMetadata`.
- `projects.module.ts` passou a usar o adapter.
- Teste de regressão prova que `readBuildCgroup` e `imageMetadata` são
  encaminhados e que a ausência do método não inventa dados.

## Observabilidade

`BuildCgroupReader` agora registra motivo específico e sanitizado:

- `unsupported_platform`
- `container_not_found`
- `container_not_running`
- `container_identity_mismatch`
- `inspect_failed`
- `pid_unavailable`
- `cgroup_path_not_found`
- `permission_denied`
- `read_failed`

Melhorias:

- Um único `docker inspect` por amostra, com ID, PID, `Running` e `Name`.
- Confere o nome do container para não ler o cgroup errado.
- Sobe de `/init` para o `.scope` do container.
- Não cacheia caminho que desapareceu; tenta localizar de novo.
- Diferencia falha de permissão de caminho inexistente.
- Leitura parcial é marcada (`partial`) sem inventar `memory.events`.

A telemetria agora inclui:

- `builder.available`
- `samplesAvailable`, `samplesUnavailable`, `samplesPartial`
- `unavailableReason`, `unavailableDetail`, `partialDetail`
- `oomObserved`
- `oomEvents` / `oomKillEvents` como `null` quando não houve leitura de
  `memory.events` (nunca `0` por suposição)

O watchdog registra a transição de disponibilidade no log e, quando o cgroup
está indisponível, mantém a proteção conservadora pelos sinais do host.

## Evidência de laboratório (WSL2, cgroup v2)

Builder real:

```text
container=buildx_buildkit_korrelo-lab-1g0
proc_cgroup=/system.slice/docker-<id>.scope/init
resolved_cgroup=/sys/fs/cgroup/system.slice/docker-<id>.scope
memory_max=1073741824
memory_events=low 0|high 0|max 0|oom 0|oom_kill 0|...
owner=root:root 444
nobody_read_exit=0
```

- O caminho real é `/init`; o leitor usa o `.scope` pai.
- O arquivo é legível por usuário comum neste laboratório.
- Container inexistente retorna `no such object` (mapeado para
  `container_not_found`).
- Builder parado, identidade divergente e `EACCES` são cobertos por testes
  unitários com o mesmo resolvedor.

## Testes

- Regressão da fiação do runner (`readBuildCgroup`/`imageMetadata`).
- `container_not_found`, `container_not_running`, `container_identity_mismatch`.
- `permission_denied` e `read_failed`.
- Leitura parcial sem `memory.events` → `oomObserved=false`, OOM `null`.
- Telemetria com amostras disponíveis e indisponíveis.
- Suíte completa da API/Web, TypeScript, ESLint e build.
