# Build Only (homologação de compilação)

## Objetivo

Compilar e verificar a imagem de um commit **sem** criar staging, sem promover,
sem rollback e sem alterar o estado operacional do projeto.

## Endpoint

```http
POST /projects/:id/build
Content-Type: application/json

{ "commit": "<sha completo de 40 caracteres>" }
```

- Protegido pelo `JwtAuthGuard` global (a instalação tem um único usuário
  administrador).
- Exige `KORRELO_SEQUENTIAL_PROJECTS` (ou `KORRELO_SEQUENTIAL_BUILD=1`).
- Entra na fila global de deploy, respeitando `WorkerLock`, gate
  `KORRELO_BUILD_ADMISSION_DISABLED` e preflight de recursos.
- Resposta `202` com `buildOnly: true`.

## O que o modo faz

1. Resolve e fixa o SHA.
2. Prepara o workspace e o compose **do job**.
3. Executa o preflight da fase de build.
4. Compila no BuildKit isolado.
5. Verifica o ID real da imagem construída.
6. Registra a telemetria no `DeployRecord` e conclui o job.

## O que o modo NÃO faz

- Não chama `startStaging`.
- Não cria, sobe ou remove container de staging.
- Não executa promoção, rollback ou healthcheck de produção.
- Não altera `currentImage`, `previousImage`, Compose estável, variáveis ou
  status operacional do projeto.
- Não usa fallback legado.
- Não sobrescreve tag existente sem identidade comprovada.
- Não executa prune de imagens/cache no caminho de Build Only.

## Reuso posterior

A imagem é tagueada com `commit-<sha>-<fingerprint>`. Um deploy comercial
posterior do mesmo commit/fingerprint pode reutilizá-la, desde que as labels e
o ID sejam comprovados pelo fluxo normal do Smart Deploy V3.

## Telemetria

O log do job contém:

```text
[build] telemetria: {...}
```

com `memory.current`/`memory.peak`, `memory.max`, `memory.events`,
`memory.pressure`, PSI do host, `cpu.stat` e motivo de cancelamento.

## Limites preservados

- 1024 MB RAM
- 60% de CPU
- swap zero
- paralelismo 1
- `restart=no`
- watchdog de memória, PSI, swap, disco e OOM
