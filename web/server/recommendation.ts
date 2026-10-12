// Server-only. POST /api/recommendation (#81, part of #5): the client profile in, needs analysis, matching and the
// reasons for each candidate out, all built here from the catalogue this server loads itself.
//
//   request   { "client": ClientProfile } and nothing else: exactly the profile keys (parseClientProfile). The browser
//             cannot send a catalogue, a product fact, a verification status or a matching result; any extra key is a
//             bad_request, never ignored.
//   steps     requireAgent (active agent / manager / admin, checked before the body is read) → strict body check →
//             loadCatalogSnapshot (the same loader and gate as GET /api/product-catalog) → matchCatalog (the same rules the
//             browser used before) → recommendation.ts → fingerprint.
//   reply     { status: "ok", result: RecommendationReply }, or { status: "error", error } with a fixed code.
//
// Nothing is stored, retried or replaced: an empty or unusable catalogue, a missing age and no candidate are results in
// their own right; a catalogue that cannot be read is 503 unavailable. Logs carry the error code only: never the profile,
// the body, the token or a database message.
import { parseClientProfile } from "../src/domain/client.ts";
import { buildRecommendationReply } from "../src/domain/recommendation.ts";
import { AGENT_ROLES, authErrorCode, authErrorResponse, type AgentAuth } from "./auth.ts";
import { readLimitedBody } from "./needsAnalysis.ts";
import { type CatalogRead, loadCatalogSnapshot } from "./productCatalog.ts";

export const RECOMMENDATION_PATH = "/api/recommendation";
// The largest profile parseClientProfile accepts (every text field, goal and cover item at its limit, in 3-byte UTF-8
// characters) is about 30 KB; anything larger cannot be a valid request and is refused unread.
export const MAX_RECOMMENDATION_BODY_BYTES = 64 * 1024;

export type RecommendationErrorCode = "method_not_allowed" | "bad_request" | "payload_too_large" | "not_configured" | "unavailable";
const STATUS: Record<RecommendationErrorCode, number> = {
  method_not_allowed: 405,
  bad_request: 400,
  payload_too_large: 413,
  not_configured: 503,
  unavailable: 503,
};

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

export const recommendationError = (error: RecommendationErrorCode) => json({ status: "error", error }, STATUS[error]);

function logFailure(code: RecommendationErrorCode) {
  console.error(`recommendation error=${code}`);
}

export async function handleRecommendationRequest(request: Request, read: CatalogRead | null, auth: AgentAuth, now: () => Date = () => new Date()): Promise<Response> {
  if (request.method !== "POST") return recommendationError("method_not_allowed");
  try {
    await auth.requireAgent(request, { roles: AGENT_ROLES });
  } catch (error) {
    const code = authErrorCode(error);
    return authErrorResponse(code, { status: "error", error: code });
  }
  if (!request.headers.get("content-type")?.includes("application/json")) return recommendationError("bad_request");
  const body = await readLimitedBody(request, MAX_RECOMMENDATION_BODY_BYTES);
  if (body === null) return recommendationError("payload_too_large");
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return recommendationError("bad_request");
  }
  const keys = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed) : null;
  if (!keys || keys.length !== 1 || keys[0] !== "client") return recommendationError("bad_request");
  const client = parseClientProfile((parsed as { client: unknown }).client);
  if (!client.ok) return recommendationError("bad_request");
  if (!read) return recommendationError("not_configured");
  let snapshot;
  try {
    snapshot = await loadCatalogSnapshot(read, now());
  } catch {
    logFailure("unavailable");
    return recommendationError("unavailable");
  }
  return json({ status: "ok", result: await buildRecommendationReply(snapshot, client.value) }, 200);
}
