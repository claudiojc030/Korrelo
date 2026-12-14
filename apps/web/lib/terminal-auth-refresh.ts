import { API_URL } from "./api-client";

/**
 * Renova o access token via refresh cookie httpOnly antes de reconectar um
 * terminal. Se a sessão foi revogada, /auth/refresh responde 401 e o cliente
 * não deve insistir. A renovação nunca cria sessão nova: mantém o mesmo sid.
 */
export async function refreshTerminalAccessToken(): Promise<boolean> {
  try {
    const res = await fetch(`${API_URL}/auth/refresh`, {
      method: "POST",
      credentials: "include",
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function isTerminalAuthErrorMessage(message: unknown): boolean {
  const text = String(message ?? "").toLowerCase();
  return text.includes("autentic") || text.includes("sessão") || text.includes("sessao") || text.includes("revogad");
}
