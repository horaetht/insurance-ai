// Browser side of POST /api/recommendation (#81). Sends the interview profile (and nothing else) through the auth
// controller's authorizedFetch. The reply is accepted only when its catalogue passes the catalogue contract and the
// shared, deterministic rules give exactly the same outcome and fingerprint from that catalogue and the profile sent:
// the browser can refuse a reply, never change one. There is no fallback catalogue, demo result or retry.
import { canonicalJson, buildRecommendationReply, type RecommendationReply } from "../domain/recommendation";
import type { ClientProfile } from "../domain/client";
import { parseCatalogSnapshot } from "../domain/catalog";
import type { AuthorizedFetch } from "./needsAnalysis";

export type RecommendationFailure = "not_configured" | "unavailable" | "malformed" | "inconsistent" | "rejected_input" | "session_expired" | "account_blocked";

export type RecommendationResponse = { ok: true; reply: RecommendationReply } | { ok: false; error: RecommendationFailure };

export const RECOMMENDATION_FAILURE_MESSAGES: Record<RecommendationFailure, string> = {
  not_configured: "此環境未設定產品目錄連線，未能產生推薦。",
  unavailable: "暫時未能讀取產品目錄或產生推薦，請稍後再試。",
  malformed: "推薦回應格式不符合要求，結果未被採用。",
  inconsistent: "推薦結果與伺服器提供的目錄不一致，結果未被採用。",
  rejected_input: "伺服器未接受本次客戶資料格式（例如文字過長），未產生推薦。請檢查輸入後再試。",
  session_expired: "登入已過期，請重新登入。",
  account_blocked: "帳戶目前無法使用，請聯絡管理員。",
};

const SERVER_ERRORS: Partial<Record<string, RecommendationFailure>> = {
  not_configured: "not_configured",
  auth_not_configured: "not_configured",
  bad_request: "rejected_input",
  payload_too_large: "rejected_input",
  unauthenticated: "session_expired",
  no_profile: "account_blocked",
  account_disabled: "account_blocked",
  forbidden: "account_blocked",
};

export async function requestRecommendation(client: ClientProfile, send: AuthorizedFetch, signal?: AbortSignal): Promise<RecommendationResponse> {
  let body: unknown;
  try {
    const response = await send("/api/recommendation", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client }),
      signal,
    });
    if (!response) return { ok: false, error: "session_expired" }; // no session: nothing was sent
    body = await response.json();
  } catch (error) {
    if (signal?.aborted) throw error;
    return { ok: false, error: "unavailable" };
  }
  const reply = body as { status?: unknown; error?: unknown; result?: unknown } | null;
  if (reply?.status === "error") {
    return { ok: false, error: (typeof reply.error === "string" && SERVER_ERRORS[reply.error]) || "unavailable" };
  }
  if (reply?.status !== "ok" || typeof reply.result !== "object" || reply.result === null) return { ok: false, error: "unavailable" };
  const result = reply.result as Partial<RecommendationReply>;
  const snapshot = parseCatalogSnapshot(result.snapshot);
  if (!snapshot.ok || typeof result.fingerprint !== "string" || typeof result.rules_version !== "string") return { ok: false, error: "malformed" };
  const expected = await buildRecommendationReply(snapshot.value, client);
  return canonicalJson(expected) === canonicalJson(result) ? { ok: true, reply: expected } : { ok: false, error: "inconsistent" };
}
