// Server-only. Provider-independent needs analysis: a provider turns text into raw JSON, and this
// module decides whether that output may be used. The browser only ever sees NeedsAnalysisResult.
import { MAX_INPUT_LENGTH, parseNeedsAnalysis, type NeedsAnalysisResult } from "../src/domain/needsAnalysis.ts";
import { AGENT_ROLES, authErrorCode, authErrorResponse, type AgentAuth, type AuthErrorCode } from "./auth.ts";

export interface NeedsAnalysisProvider {
  readonly name: string;
  // Returns the model's raw structured output. It is untrusted until parseNeedsAnalysis accepts it.
  analyze(text: string, signal?: AbortSignal): Promise<unknown>;
}

// Thrown by providers for transport, quota, refusal or truncation problems (not for bad JSON).
export class ProviderError extends Error {}

export type AnalysisErrorCode = "empty_input" | "too_long" | "provider_error" | "malformed" | "non_canonical_goal";

export type AnalysisOutcome = { ok: true; result: NeedsAnalysisResult } | { ok: false; error: AnalysisErrorCode };

export async function analyzeInsuranceNeeds(
  text: string,
  provider: NeedsAnalysisProvider,
  signal?: AbortSignal,
): Promise<AnalysisOutcome> {
  const input = text.trim();
  if (!input) return { ok: false, error: "empty_input" };
  if (input.length > MAX_INPUT_LENGTH) return { ok: false, error: "too_long" };
  let raw: unknown;
  try {
    raw = await provider.analyze(input, signal);
  } catch {
    logFailure("provider_error");
    return { ok: false, error: "provider_error" };
  }
  const parsed = parseNeedsAnalysis(raw);
  if (!parsed.ok) {
    logFailure(parsed.error);
    return { ok: false, error: parsed.error };
  }
  return { ok: true, result: parsed.value };
}

// Logs a fixed error code only: never the client's text, model output, provider messages or
// validation details, any of which can echo what the advisor typed.
function logFailure(code: AnalysisErrorCode) {
  console.error(`needs-analysis error=${code}`);
}

export type ApiErrorCode = AnalysisErrorCode | "bad_request" | "method_not_allowed" | "not_configured" | "payload_too_large";

// Wire format of POST /api/needs-analysis. Auth failures (auth.ts) use the same error shape.
export type NeedsAnalysisResponse = { status: "ok"; result: NeedsAnalysisResult } | { status: "error"; error: ApiErrorCode | AuthErrorCode };

export const MAX_BODY_BYTES = 16 * 1024;

const STATUS: Record<ApiErrorCode, number> = {
  empty_input: 400,
  too_long: 400,
  bad_request: 400,
  method_not_allowed: 405,
  payload_too_large: 413,
  provider_error: 502,
  malformed: 502,
  non_canonical_goal: 502,
  not_configured: 503,
};

const json = (body: NeedsAnalysisResponse, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

export const errorResponse = (error: ApiErrorCode) => json({ status: "error", error }, STATUS[error]);

// Reads at most `limit` bytes (default MAX_BODY_BYTES). A larger declared length is refused unread; otherwise reading stops
// as soon as the stream passes the limit, so an oversized body is never held in full here.
// The stream is released, not cancelled: Vercel's runtime closes the request stream itself when the
// upload ends, and closing an already-cancelled stream throws an uncaught error that kills the
// function instance (seen on the PR #19 Preview). The platform's own body limit bounds what remains.
export async function readLimitedBody(request: Request, limit = MAX_BODY_BYTES): Promise<string | null> {
  const declared = Number(request.headers.get("content-length"));
  if (declared > limit) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      reader.releaseLock();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

// Web-standard handler shared by the Vercel function and the Vite dev/preview middleware.
// A null provider means AI analysis is switched off for this deployment.
// Agents only (#52): any active agent, manager or admin. The caller is checked before the body is read, so an
// unauthenticated, unknown or disabled caller never reaches the provider.
export async function handleNeedsAnalysisRequest(
  request: Request,
  provider: NeedsAnalysisProvider | null,
  auth: AgentAuth,
): Promise<Response> {
  if (request.method !== "POST") return errorResponse("method_not_allowed");
  try {
    await auth.requireAgent(request, { roles: AGENT_ROLES });
  } catch (error) {
    const code = authErrorCode(error);
    return authErrorResponse(code, { status: "error", error: code });
  }
  if (!request.headers.get("content-type")?.includes("application/json")) return errorResponse("bad_request");
  const body = await readLimitedBody(request);
  if (body === null) return errorResponse("payload_too_large");
  let text: unknown;
  try {
    text = (JSON.parse(body) as { text?: unknown })?.text;
  } catch {
    return errorResponse("bad_request");
  }
  if (typeof text !== "string") return errorResponse("bad_request");
  if (!provider) return text.trim() ? errorResponse("not_configured") : errorResponse("empty_input");
  const outcome = await analyzeInsuranceNeeds(text, provider, request.signal);
  return outcome.ok ? json({ status: "ok", result: outcome.result }, 200) : errorResponse(outcome.error);
}
