// Browser side of GET /api/product-catalog (#64). Only our own API, through the auth controller's authorizedFetch;
// the reply is re-checked against the catalogue contract (domain/catalog.ts) before the UI may use it. A failure is
// reported as what it is; there is no fallback catalogue and no demo result.
import { parseCatalogSnapshot, type CatalogSnapshot } from "../domain/catalog";
import type { AuthorizedFetch } from "./needsAnalysis";

export type CatalogFailure = "not_configured" | "unavailable" | "malformed" | "session_expired" | "account_blocked";

export type CatalogResponse = { ok: true; snapshot: CatalogSnapshot } | { ok: false; error: CatalogFailure };

export const CATALOG_FAILURE_MESSAGES: Record<CatalogFailure, string> = {
  not_configured: "此環境未設定產品目錄連線，未能讀取產品資料。",
  unavailable: "暫時未能讀取產品目錄，請稍後再試。",
  malformed: "產品目錄回應格式不符合要求，結果未被採用。",
  session_expired: "登入已過期，請重新登入。",
  account_blocked: "帳戶目前無法使用，請聯絡管理員。",
};

const SERVER_ERRORS: Partial<Record<string, CatalogFailure>> = {
  not_configured: "not_configured",
  auth_not_configured: "not_configured",
  unauthenticated: "session_expired",
  no_profile: "account_blocked",
  account_disabled: "account_blocked",
  forbidden: "account_blocked",
};

export async function requestProductCatalog(send: AuthorizedFetch, signal?: AbortSignal): Promise<CatalogResponse> {
  let body: unknown;
  try {
    const response = await send("/api/product-catalog", { method: "GET", signal });
    if (!response) return { ok: false, error: "session_expired" }; // no session: nothing was sent
    body = await response.json();
  } catch (error) {
    if (signal?.aborted) throw error;
    return { ok: false, error: "unavailable" }; // network failure or a non-JSON reply
  }
  const reply = body as { status?: unknown; error?: unknown; result?: unknown } | null;
  if (reply?.status === "error") {
    return { ok: false, error: (typeof reply.error === "string" && SERVER_ERRORS[reply.error]) || "unavailable" };
  }
  if (reply?.status !== "ok") return { ok: false, error: "unavailable" };
  const parsed = parseCatalogSnapshot(reply.result);
  return parsed.ok ? { ok: true, snapshot: parsed.value } : { ok: false, error: "malformed" };
}
