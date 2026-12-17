#!/usr/bin/env node
"use strict";

/**
 * Prepara um backup NUL de ambiente do processo PM2 do Core a partir de
 * /proc/<pid>/environ, sem imprimir valores secretos.
 *
 * Modos:
 *   economy      -> garante Economy 1024 MB / 60% CPU, sem profile/Extended;
 *   auto-lowmem  -> Economy legado preservado (1024/60) + KORRELO_BUILD_AUTO=1
 *                   + KORRELO_BUILD_LOW_MEMORY=1 + allowlist sequencial do Mesatta.
 *
 * O arquivo resultante é consumido pelo helper existente
 * scripts/ops/korrelo-profile-switch.cjs (--mode restore), que faz delete +
 * start exatos no PM2 com este ambiente e nunca executa `pm2 save`.
 */

const fs = require("node:fs");
const path = require("node:path");

const [mode, inputPath, outputPath, projectIdArg] = process.argv.slice(2);
if (!mode || !inputPath || !outputPath) {
  console.error("uso: 02-preparar-env-core.cjs economy|auto-lowmem <environ-in> <backup-out> [mesatta-project-id]");
  process.exit(2);
}
if (mode !== "economy" && mode !== "auto-lowmem") {
  console.error("modo inválido:", mode);
  process.exit(2);
}
const projectId = String(projectIdArg || "").trim();
if (mode === "auto-lowmem" && !/^[a-zA-Z0-9_-]{8,64}$/.test(projectId)) {
  console.error("auto-lowmem exige projectId válido do Mesatta");
  process.exit(2);
}

let raw;
try {
  raw = fs.readFileSync(inputPath);
} catch (error) {
  console.error("não foi possível ler environ:", error instanceof Error ? error.message : String(error));
  process.exit(1);
}
if (!raw.length) {
  console.error("environ vazio");
  process.exit(1);
}
const env = new Map();
for (const entry of raw.toString("utf8").split("\0")) {
  if (!entry) continue;
  const eq = entry.indexOf("=");
  if (eq <= 0) continue;
  env.set(entry.slice(0, eq), entry.slice(eq + 1));
}
if (env.size === 0) {
  console.error("nenhuma variável encontrada no environ");
  process.exit(1);
}

// Sempre remove perfil explícito/Extended antes de Economy ou Auto+LowMemory.
env.delete("KORRELO_BUILD_PROFILE");
env.delete("KORRELO_BUILD_EXTENDED_AUTHORIZED");
// Compatibilidade/rollback: mantém as variáveis legadas no padrão Economy 1024/60.
env.set("KORRELO_BUILDKIT_MEMORY_MB", "1024");
env.set("KORRELO_BUILDKIT_CPU_PERCENT", "60");
// A admissão precisa estar liberada para release da janela e para o deploy pelo painel.
env.delete("KORRELO_BUILD_ADMISSION_DISABLED");

// Plano de baixa memoria homologado no laboratorio com o commit Mesatta
// 13238036869b24288563a6e87c062c2071ec0941 (builder 1280 MB / heap 576 MB).
const LOW_MEMORY_ENV = {
  KORRELO_AUTO_BUILD_LOW_MEMORY_MB: "1280",
  KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB: "576",
  KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB: "2",
  KORRELO_AUTO_BUILD_V8_POOL_SIZE: "1",
};

if (mode === "economy") {
  // Economy explícito: remove os flags Auto/Low Memory; o helper/verificações
  // legadas continuam válidos. Não mexe em allowlist/kill-switch sequenciais.
  env.delete("KORRELO_BUILD_AUTO");
  env.delete("KORRELO_BUILD_LOW_MEMORY");
  for (const key of Object.keys(LOW_MEMORY_ENV)) env.delete(key);
}

if (mode === "auto-lowmem") {
  env.set("KORRELO_BUILD_AUTO", "1");
  env.set("KORRELO_BUILD_LOW_MEMORY", "1");
  for (const [key, value] of Object.entries(LOW_MEMORY_ENV)) env.set(key, value);
  const existing = String(env.get("KORRELO_SEQUENTIAL_PROJECTS") || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (!existing.includes(projectId)) existing.push(projectId);
  env.set("KORRELO_SEQUENTIAL_PROJECTS", [...new Set(existing)].join(","));
  // Allowlist por projeto (não liga globalmente outros projetos).
  env.delete("KORRELO_SEQUENTIAL_BUILD");
}

const outDir = path.dirname(path.resolve(outputPath));
fs.mkdirSync(outDir, { recursive: true });
const tmp = path.join(outDir, `.${path.basename(outputPath)}.${process.pid}.tmp`);
fs.writeFileSync(tmp, [...env.entries()].map(([key, value]) => `${key}=${value}`).join("\0") + "\0", { mode: 0o600 });
fs.chmodSync(tmp, 0o600);
fs.renameSync(tmp, outputPath);
fs.chmodSync(outputPath, 0o600);

const summary = {
  mode,
  totalVars: env.size,
  checks: {
    KORRELO_BUILD_PROFILE: env.has("KORRELO_BUILD_PROFILE") ? "present" : "absent",
    KORRELO_BUILD_EXTENDED_AUTHORIZED: env.has("KORRELO_BUILD_EXTENDED_AUTHORIZED") ? "present" : "absent",
    KORRELO_BUILDKIT_MEMORY_MB: env.get("KORRELO_BUILDKIT_MEMORY_MB"),
    KORRELO_BUILDKIT_CPU_PERCENT: env.get("KORRELO_BUILDKIT_CPU_PERCENT"),
    KORRELO_BUILD_AUTO: env.get("KORRELO_BUILD_AUTO") ?? "absent",
    KORRELO_BUILD_LOW_MEMORY: env.get("KORRELO_BUILD_LOW_MEMORY") ?? "absent",
    KORRELO_AUTO_BUILD_LOW_MEMORY_MB: env.get("KORRELO_AUTO_BUILD_LOW_MEMORY_MB") ?? "absent",
    KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB: env.get("KORRELO_AUTO_BUILD_LOW_MEMORY_HEAP_MB") ?? "absent",
    KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB: env.get("KORRELO_AUTO_BUILD_LOW_MEMORY_SEMI_SPACE_MB") ?? "absent",
    KORRELO_AUTO_BUILD_V8_POOL_SIZE: env.get("KORRELO_AUTO_BUILD_V8_POOL_SIZE") ?? "absent",
    KORRELO_SEQUENTIAL_PROJECTS: env.has("KORRELO_SEQUENTIAL_PROJECTS") ? "set" : "absent",
    KORRELO_SEQUENTIAL_BUILD: env.has("KORRELO_SEQUENTIAL_BUILD") ? "present" : "absent",
    KORRELO_BUILD_ADMISSION_DISABLED: env.has("KORRELO_BUILD_ADMISSION_DISABLED") ? "present" : "absent",
  },
};
console.log(JSON.stringify(summary, null, 2));
