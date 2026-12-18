#!/usr/bin/env node
"use strict";

/**
 * Encerra a janela exclusiva residual de Build Only usando SOMENTE os endpoints
 * oficiais e autenticação segura do painel.
 *
 * Uso: printf '%s\n%s\n%s\n' "$USER" "$PASS" "${TOTP:-}" | node 04-fechar-janela-exclusiva.cjs status|fechar [API_BASE]
 *
 * - credenciais e código 2FA opcional lidos do stdin (não aparecem em argv/env/log);
 * - token mantido apenas em memória;
 * - nunca imprime senha/token;
 * - se houver job autorizado ainda `queued`, cancela pelo endpoint oficial;
 * - se o job autorizado estiver `running`, NÃO força: aborta para aguardar;
 * - só chama `POST /deploy-jobs/build-window/release` depois de garantir
 *   `recovery_required` e nenhum job queued/running; o próprio endpoint valida
 *   Economy 1024/60 e admissão liberada.
 */

const fs = require("node:fs");

const [action = "status", apiBaseArg = ""] = process.argv.slice(2);
if (!["status", "fechar"].includes(action)) {
  console.error("uso: 04-fechar-janela-exclusiva.cjs status|fechar [API_BASE]");
  process.exit(2);
}
const rawInput = fs.readFileSync(0, "utf8").split(/\r?\n/);
const username = String(rawInput[0] || "").trim();
const password = String(rawInput[1] || "");
const twoFactorCode = String(rawInput[2] || "").trim();
if (!username || !password) {
  console.error("credenciais ausentes no stdin");
  process.exit(2);
}

function resolveApiBase() {
  if (apiBaseArg) return apiBaseArg.replace(/\/+$/, "");
  if (process.env.KORRELO_API_URL) return process.env.KORRELO_API_URL.replace(/\/+$/, "");
  try {
    const cfg = JSON.parse(fs.readFileSync(process.env.CONFIG || "/dev/null", "utf8"));
    if (typeof cfg.apiHealthUrl === "string") {
      const u = new URL(cfg.apiHealthUrl);
      return `${u.protocol}//${u.host}`;
    }
  } catch {}
  return "http://127.0.0.1:3001";
}
const apiBase = resolveApiBase();

async function request(method, pathName, { token = null, body = null, timeoutMs = 15000 } = {}) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== null) headers["Content-Type"] = "application/json";
  const res = await fetch(`${apiBase}${pathName}`, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, ok: res.ok, json, text };
}

function fail(message, extra) {
  console.error("ERRO:", message);
  if (extra !== undefined) console.error(typeof extra === "string" ? extra : JSON.stringify(extra, null, 2));
  process.exit(1);
}

async function main() {
  const login = await request("POST", "/auth/login", {
    body: { username, password, ...(twoFactorCode ? { twoFactorCode } : {}) },
  });
  if (!login.ok) fail(`login recusado pelo Core (HTTP ${login.status})`, login.json?.message || login.text?.slice(0, 300));
  if (login.json?.requiresTwoFactor === true) {
    fail("o admin exige 2FA; execute novamente informando o código TOTP (ou backup code) no terceiro prompt");
  }
  const token = login.json?.accessToken || login.json?.token;
  if (!token) fail("login sem accessToken");

  const current = await request("GET", "/deploy-jobs/build-window", { token });
  if (current.status === 404) {
    console.log(JSON.stringify({ ok: true, supported: false, note: "endpoint build-window ausente nesta versão do Core; nenhuma janela residual pode ser encerrada por aqui" }, null, 2));
    return;
  }
  if (!current.ok) fail(`GET /deploy-jobs/build-window falhou (HTTP ${current.status})`, current.json || current.text?.slice(0, 300));
  const state = current.json || {};
  console.log(JSON.stringify({ action, active: state.active === true, snapshot: state.snapshot ?? null }, null, 2));
  if (action === "status") return;
  if (state.active !== true) {
    console.log("JANELA_EXCLUSIVA_JA_INATIVA_OK");
    return;
  }
  const snapshot = state.snapshot;
  if (!snapshot || typeof snapshot !== "object") {
    fail("janela ativa mas snapshot ilegível; recuperação manual exigida (não apagar arquivo sem backup)");
  }

  let authorizedStatus = null;
  if (snapshot.authorizedJobId) {
    const list = await request("GET", `/deploy-jobs?limit=100&projectId=${encodeURIComponent(snapshot.allowedProjectId || "")}`, { token });
    if (!list.ok) fail(`não foi possível listar jobs (HTTP ${list.status})`);
    const jobs = Array.isArray(list.json) ? list.json : [];
    const job = jobs.find((item) => item && item.id === snapshot.authorizedJobId);
    if (job) authorizedStatus = job.status;
    console.log(JSON.stringify({ authorizedJobId: snapshot.authorizedJobId, authorizedJobStatus: authorizedStatus }, null, 2));
    if (authorizedStatus === "running") {
      fail("Build Only autorizado ainda está running; NÃO reinicie o Core nem remova a janela. Aguarde o término e trate a recuperação.");
    }
    if (authorizedStatus === "queued") {
      const cancel = await request("POST", `/deploy-jobs/${encodeURIComponent(snapshot.authorizedJobId)}/cancel`, { token, body: {} });
      if (!cancel.ok) fail(`falha ao cancelar Build Only residual (HTTP ${cancel.status})`, cancel.json || cancel.text?.slice(0, 300));
      console.log(JSON.stringify({ canceledJobId: snapshot.authorizedJobId, status: cancel.json?.status ?? "canceled" }, null, 2));
    }
  }

  if (snapshot.state !== "recovery_required") {
    const abandon = await request("POST", "/deploy-jobs/build-window/abandon", {
      token,
      body: { reason: "producao-e41edac: encerramento de janela exclusiva residual" },
    });
    if (!abandon.ok) fail(`falha ao abandonar janela residual (HTTP ${abandon.status})`, abandon.json || abandon.text?.slice(0, 300));
    console.log(JSON.stringify({ abandoned: true, state: abandon.json?.state ?? "recovery_required" }, null, 2));
  }

  const release = await request("POST", "/deploy-jobs/build-window/release", { token, body: {} });
  if (!release.ok) {
    fail(
      `release recusado pelo Core (HTTP ${release.status}); verifique Economy 1024/60, admissão e jobs antes de tentar novamente`,
      release.json || release.text?.slice(0, 400),
    );
  }
  const after = await request("GET", "/deploy-jobs/build-window", { token });
  if (!after.ok) fail(`GET pós-release falhou (HTTP ${after.status})`);
  if (after.json?.active !== false) fail("janela continua ativa após release", after.json);
  const stats = await request("GET", "/deploy-jobs/stats", { token }).catch(() => null);
  console.log(JSON.stringify({ released: true, active: false, previousState: snapshot.state, stats: stats?.ok ? stats.json : null }, null, 2));
  console.log("JANELA_EXCLUSIVA_ENCERRADA_OK");
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
