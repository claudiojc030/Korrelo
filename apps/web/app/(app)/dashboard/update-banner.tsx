"use client";

import { useState } from "react";
import { ArrowUpCircle, Check, Copy } from "lucide-react";
import { apiFetch } from "../../../lib/api-client";
import { useTranslation } from "../../../lib/i18n/locale-provider";
import { useSelfUpdateModal } from "../../../lib/self-update-modal-store";

interface UpdateStatus {
  checked: boolean;
  currentCommit: string | null;
  remoteCommit: string | null;
  commitsBehind: number;
  updateAvailable: boolean;
}

export function UpdateBanner({ status }: { status: UpdateStatus }) {
  const { t } = useTranslation();
  const { show } = useSelfUpdateModal();
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const sha = status.remoteCommit ?? "";
  // O comando manual também passa pelo executor seguro (lock, drain, backup,
  // resource-guard, validações e SHA exato). Nunca ensinar `git pull` direto.
  const updateCommand = `cd korrelo && bash scripts/rollout-korrelo.sh --apply --target-sha ${sha}`;

  if (!status.updateAvailable) {
    return null;
  }

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(updateCommand);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard API pode falhar (permissão negada, contexto não-seguro,
      // documento sem foco). Sem feedback de "copiado", mas o comando
      // continua selecionável manualmente no <pre> acima.
    }
  }

  async function handleUpdateNow() {
    setStartError(null);
    try {
      // Wave 3: o POST dispara o update num processo DESACOPLADO e volta
      // na hora (com o id do job). Não fica esperando o rollout terminar -
      // se ficasse esperando, o restart da API cortaria a requisição.
      const res = await apiFetch("/monitoring/self-update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetSha: status.remoteCommit }),
      });
      if (!res.ok) {
        if (res.status === 409) {
          // Candidato remoto mudou desde a apresentação: exige nova
          // confirmação com o SHA atualizado, nunca troca silenciosa.
          window.location.reload();
          return;
        }
        setStartError(t.dashboard.updateStartFailed);
        return;
      }
      const data: { jobId?: string; alreadyRunning?: boolean } = await res.json();
      if (data.alreadyRunning) {
        setStartError(t.dashboard.updateAlreadyRunning);
      }
      // Mesmo se já estava rodando, abre o painel pra acompanhar o progresso
      // em vez de deixar o usuário sem feedback nenhum. O modal tem UM só
      // dono (o provider), então não duplica overlay.
      show(data.jobId);
    } catch {
      setStartError(t.dashboard.updateStartFailed);
    }
  }

  return (
    <div className="mb-6 rounded-xl border border-accent/30 bg-accent/10 p-4">
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-2.5">
          <ArrowUpCircle size={17} strokeWidth={1.75} className="flex-none text-accent" />
          <p className="text-[13.5px] font-medium text-foreground">
            {t.dashboard.updateAvailable}
            <span className="ml-1.5 font-normal text-muted-foreground">
              ({status.commitsBehind} {status.commitsBehind === 1 ? t.dashboard.commitsBehindSingular : t.dashboard.commitsBehindPlural})
            </span>
          </p>
        </div>
        <div className="flex flex-none items-center gap-3">
          <button
            onClick={() => setExpanded((v) => !v)}
            className="text-[12.5px] font-medium text-accent hover:opacity-85"
          >
            {expanded ? t.dashboard.hideCommand : t.dashboard.showCommand}
          </button>
          <button
            onClick={handleUpdateNow}
            className="rounded-md bg-accent px-3 py-1.5 text-[12.5px] font-semibold text-accent-foreground hover:opacity-90"
          >
            {t.dashboard.updateNowButton}
          </button>
        </div>
      </div>

      {startError && <p className="mt-2 text-[12.5px] text-destructive">{startError}</p>}

      {expanded && (
        <div className="mt-3">
          <p className="mb-1.5 text-[12px] text-muted-foreground">{t.dashboard.runViaSsh}</p>
          <div className="relative">
            <pre className="overflow-x-auto rounded-lg bg-background p-3 font-mono text-[12px] leading-relaxed text-foreground">
              {updateCommand}
            </pre>
            <button
              onClick={handleCopy}
              aria-label={t.dashboard.copyCommand}
              className="absolute right-2 top-2 inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface px-2 py-1 text-[11.5px] font-medium text-muted-foreground hover:text-foreground"
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              {copied ? t.dashboard.copied : t.common.copy}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
