# Evidências do laboratório — 09/12/2026

Ambiente: notebook i9-13900H, Windows 11 Pro, WSL2, Ubuntu 24.04.5, Docker
Engine 29.10.1, Compose v5.8.1, Buildx v0.39.1, BuildKit v0.35.1, kernel
6.18.58.1-microsoft-standard-WSL2, cgroup v2, 4 GB RAM (limite `.wslconfig`),
1 vCPU, swap 0.

Armazenamento Docker: loopback ext4 de 10 GB em
`/opt/korrelo-lab/docker.img`, montado em `/var/lib/docker`.

## Builder

Builder `korrelo-buildkit-v3-1024m-70p-1j`, driver `docker-container`,
`max-parallelism=1`.

`docker inspect` do container do builder:

```text
memory=1073741824
memory_swap=1073741824
cpu_quota=70000
cpu_period=100000
cpu_shares=256
restart=no
cpuset=
```

O cgroup do builder é o limite efetivo: o OOM matou `node` dentro de
`.../docker-<builder>.scope/buildkit/...`, não um processo fora do builder.

## Testes reais

### OOM dentro do builder

Build sintético com `Buffer.alloc(1200 MiB)` em Dockerfile próprio.

```text
build_exit=102
image_present=no
builder_memory_peak_mb=1024
before_app=ok v1
after_app=ok v1
same_container=yes
app_restarts=0
host_available_after=2979 MB
ERROR: ResourceExhausted: ... cannot allocate memory
```

### CPU

Build sintético com loop de CPU por 15 s:

```text
build_exit=0
duration_s=17
builder_avg_cpu_pct=60
before=ok v1
after=ok v1
same_container=yes
restarts=0
```

### Watchdog real + cancelamento

Watchdog compilado do commit, executado com provider real de `/proc`, durante
build sintético de 700 MB. Limite de teste forçado para 3400 MB de `MemAvailable`
para provocar a reação sem chegar ao OOM.

```text
watchdog: MemAvailable 2644 MB < piso 3400 MB (amostra 1/2)
watchdog: MemAvailable 2644 MB < piso 3400 MB (amostra 2/2)
watchdog CRÍTICO
cancel_result={"cancelled":true,"verified":true}
builder_after=0
state_volume=buildx_buildkit_..._state
before_app=ok v1
after_app=ok v1
app_container_same=yes
app_restarts=0
orphan_buildkit=
```

`--keep-state` preservou o volume de cache e não deixou processos/container do
builder ativos.

### Cancelamento isolado

Build `sleep 300` cancelado com `docker buildx rm --force --keep-state`:

```text
build_exit=1
builder_after=absent
state_volume=presente
orphan_processes=
host_available_after=3421 MB
```

### Compose, staging, promoção e rollback

`docker compose build app_staging` com `BUILDX_BUILDER` usou o builder
dedicado. A imagem foi carregada no Docker local (`default-load`) e o staging
subiu com `--no-build`:

```text
builder_before_compose=1
builder_after_compose=1
staging_health=ok v1
app_health_v1=ok v1
app_image_v1=korrelo-lab-app:commit-lab-v1 sha256:4c4716...
labels={"korrelo.projectId":"lab-project", ...}
```

Promoção para v2 e rollback para a imagem v1:

```text
staging_v2=ok v2
app_v2=ok v2 image_id=sha256:0216...
rollback image_id=sha256:4c47...
images_still_present_v1=... v2=...
containers: korrelo-lab-app v1, staging v2
```

### Reutilização / determinismo

Rebuild da mesma tag `commit-lab-v1` produziu o mesmo image ID.

### Recuperação após interrupção do builder

Build longo + `docker kill` do container do builder:

```text
build_exit_after_kill=1
builder_container_after_kill=exited
builder_recovered=korrelo-buildkit-v3-1024m-70p-1j
recovery_build_image=sha256:d670...
```

### Limpeza de startup

Execução real de `onModuleInit()` compilado:

```text
builder isolado cancelado (limpeza de builder órfão no startup); verificado=true
```

## Armazenamento

- Disco Docker limitado a 10 GB por loopback ext4.
- C: livre após os testes: ~27 GB.
- Uso do Docker no loop: ~465 MB no momento da medição.
- WSL limitado por `.wslconfig`: 4 GB RAM, 1 vCPU, swap 0.
- Nenhum arquivo de usuário apagado.

## Cache do builder

GC real executado pelo código compilado:

```text
ensure={"builderName":"korrelo-buildkit-v3-1024m-70p-1j",...}
prune={"ok":true,"output":"Total:\t0B","error":null}
```

Comando usado: `docker buildx prune --builder <nome> --force --max-used-space 2GB`.
Somente cache do builder; nenhuma imagem/volume de produção é referenciado.

## Compatibilidade real

O `ensure()` compilado executou:

```text
Docker Engine 29.10.1
Docker Compose v5.8.1
Docker Buildx v0.39.1
BuildKit v0.35.1
cgroup2fs em /sys/fs/cgroup
```

O `ensure()` falha fechado se Docker, Buildx, Compose ou controlador de memória
do cgroup v2 não forem comprovados.

## Limitações

- WSL2 não é idêntico ao kernel/cgroup de uma VPS Linux completa; o teste foi
  feito com Docker Engine real e cgroup v2, mas ainda é recomendável repetir em
  uma VM Linux ou host descartável antes do rollout amplo.
- O teste de watchdog usou limite de `MemAvailable` forçado para provocar a
  reação; o OOM real também foi comprovado separadamente.
