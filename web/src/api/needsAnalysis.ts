// Browser side of POST /api/needs-analysis. Talks only to our own API, never to an AI provider,
// and re-checks the response against the same contract before the UI may show it.
// The route needs a signed-in agent (#52): the request goes through the auth controller's authorizedFetch, which adds
// the Bearer token and, on a 401 / 403, also moves the app back to login or to the blocked screen (#54).
import { MAX_INPUT_LENGTH, parseNeedsAnalysis, type NeedsAnalysisResult } from "../domain/needsAnalysis";

export type AnalysisFailure =
  | "empty_input"
  | "too_long"
  | "not_configured"
  | "unavailable"
  | "malformed"
  | "non_canonical_goal"
  | "session_expired"
  | "account_blocked";

export type AnalysisResponse = { ok: true; result: NeedsAnalysisResult } | { ok: false; error: AnalysisFailure };

export const FAILURE_MESSAGES: Record<AnalysisFailure, string> = {
  empty_input: "請先輸入客戶的情況或希望保險解決的問題。",
  too_long: `內容過長，請精簡至 ${MAX_INPUT_LENGTH} 字以內。`,
  not_configured: "此環境未啟用 AI 分析，請直接在上方選擇目標。",
  unavailable: "AI 分析暫時未能完成，請稍後再試，或直接在上方選擇目標。",
  malformed: "AI 回應格式不符合要求，結果未被採用。請重試，或直接在上方選擇目標。",
  non_canonical_goal: "AI 回應包含不在選項內的目標，結果未被採用。請重試，或直接在上方選擇目標。",
  session_expired: "登入已過期，請重新登入。",
  account_blocked: "帳戶目前無法使用，請聯絡管理員。",
};

const SERVER_ERRORS: Partial<Record<string, AnalysisFailure>> = {
  empty_input: "empty_input",
  too_long: "too_long",
  payload_too_large: "too_long",
  not_configured: "not_configured",
  malformed: "malformed",
  non_canonical_goal: "non_canonical_goal",
  unauthenticated: "session_expired",
  no_profile: "account_blocked",
  account_disabled: "account_blocked",
  forbidden: "account_blocked",
  // auth_not_configured and auth_unavailable are temporary for the user: "unavailable" (the default).
};

/** fetch() for protected /api/ routes: adds the Bearer token, or resolves to null without a request if signed out. */
export type AuthorizedFetch = (path: string, init?: RequestInit) => Promise<Response | null>;

export async function requestNeedsAnalysis(text: string, send: AuthorizedFetch, signal?: AbortSignal): Promise<AnalysisResponse> {
  if (!text.trim()) return { ok: false, error: "empty_input" };
  if (text.trim().length > MAX_INPUT_LENGTH) return { ok: false, error: "too_long" };
  let body: unknown;
  try {
    const response = await send("/api/needs-analysis", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      signal,
    });
    if (!response) return { ok: false, error: "session_expired" }; // no session: nothing was sent
    body = await response.json();
  } catch (error) {
    if (signal?.aborted) throw error;
    return { ok: false, error: "unavailable" }; // network failure or a non-JSON reply (e.g. no API here)
  }
  const reply = body as { status?: unknown; error?: unknown; result?: unknown } | null;
  if (reply?.status === "error") {
    return { ok: false, error: (typeof reply.error === "string" && SERVER_ERRORS[reply.error]) || "unavailable" };
  }
  if (reply?.status !== "ok") return { ok: false, error: "unavailable" };
  const parsed = parseNeedsAnalysis(reply.result);
  return parsed.ok ? { ok: true, result: parsed.value } : { ok: false, error: parsed.error };
}
