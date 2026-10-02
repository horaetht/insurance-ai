// Server-only. Provider-independent needs analysis: a provider turns text into raw JSON, and this
// module decides whether that output may be used. The browser only ever sees NeedsAnalysisResult.
import { MAX_INPUT_LENGTH, parseNeedsAnalysis, type NeedsAnalysisResult } from "../src/domain/needsAnalysis.ts";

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
  } catch (error) {
    // Log the failure type only; the client's text never goes to logs.
    console.error(`needs-analysis: ${provider.name} failed: ${error instanceof Error ? error.name : "unknown error"}`);
    return { ok: false, error: "provider_error" };
  }
  const parsed = parseNeedsAnalysis(raw);
  if (!parsed.ok) {
    console.error(`needs-analysis: rejected ${provider.name} output (${parsed.error}): ${parsed.detail}`);
    return { ok: false, error: parsed.error };
  }
  return { ok: true, result: parsed.value };
}

export type ApiErrorCode = AnalysisErrorCode | "bad_request" | "method_not_allowed" | "not_configured";

// Wire format of POST /api/needs-analysis.
export type NeedsAnalysisResponse = { status: "ok"; result: NeedsAnalysisResult } | { status: "error"; error: ApiErrorCode };

const MAX_BODY_BYTES = 16 * 1024;

const STATUS: Record<ApiErrorCode, number> = {
  empty_input: 400,
  too_long: 400,
  bad_request: 400,
  method_not_allowed: 405,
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

const fail = (error: ApiErrorCode) => json({ status: "error", error }, STATUS[error]);

// Web-standard handler shared by the Vercel function and the Vite dev/preview middleware.
// A null provider means AI analysis is switched off for this deployment.
export async function handleNeedsAnalysisRequest(request: Request, provider: NeedsAnalysisProvider | null): Promise<Response> {
  if (request.method !== "POST") return fail("method_not_allowed");
  if (!request.headers.get("content-type")?.includes("application/json")) return fail("bad_request");
  const body = await request.text();
  if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) return fail("too_long");
  let text: unknown;
  try {
    text = (JSON.parse(body) as { text?: unknown })?.text;
  } catch {
    return fail("bad_request");
  }
  if (typeof text !== "string") return fail("bad_request");
  if (!provider) return text.trim() ? fail("not_configured") : fail("empty_input");
  const outcome = await analyzeInsuranceNeeds(text, provider, request.signal);
  return outcome.ok ? json({ status: "ok", result: outcome.result }, 200) : fail(outcome.error);
}
