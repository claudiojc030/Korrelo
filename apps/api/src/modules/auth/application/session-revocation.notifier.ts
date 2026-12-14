import { Injectable } from "@nestjs/common";

type SessionRevokedListener = (sessionId: string) => void;

/**
 * Notificação local de revogação de sessão. Processos com terminais abertos
 * reagem imediatamente a logout/revogação feitos nesta instância; outras
 * instâncias revalidam a sessão periodicamente no SQLite (fail-closed).
 */
@Injectable()
export class SessionRevocationNotifier {
  private readonly listeners = new Set<SessionRevokedListener>();

  onRevoke(listener: SessionRevokedListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  notify(sessionId: string): void {
    if (!sessionId) return;
    for (const listener of this.listeners) {
      try {
        listener(sessionId);
      } catch {
        /* um listener com erro não pode derrubar logout/revogação */
      }
    }
  }
}
