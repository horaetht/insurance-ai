// Server-only. Product Fact human review API (#33): a fixed set of routes over a fixed set of database
// functions (supabase/migrations/20261008120000_product_fact_review_functions.sql). There is no generic SQL
// route and no route that updates a fact's content. The browser never sees a database credential, and the
// reviewer identity comes from server configuration (PRODUCT_FACT_REVIEWER_ID), never from the request:
// login does not exist yet, so the admin running this server is the reviewer.
//
//   GET  /api/product-facts/review/queue?mode=&product_slug=&category=&fact_type=&confidence=&review_status=
//                                       &recommendation_use=&requires_policy_confirmation=&limit=&offset=
//   GET  /api/product-facts/review/facts/<id>
//   POST /api/product-facts/review/facts/<id>/approve   {note?}
//   POST /api/product-facts/review/facts/<id>/reject    {note}
//   POST /api/product-facts/review/facts/<id>/correct   {note, value_jsonb, conditions_jsonb, fact_aspect?, approve?}
//   POST /api/product-facts/review/products/<id>/status {status, note, evidence_url?, evidence_checked_on?, plan?}  (#66)
//   POST /api/product-facts/review/versions/<id>/publish {note, effective_from?, plan?}                            (#66)
//   POST /api/product-facts/review/versions/<id>/archive {note}                                                    (#66)
//
// The #66 routes are the human publish gate (supabase/migrations/20261012120000_product_catalog_review_functions.sql):
// the database requires the reviewer to be an active admin or manager in agent_profiles and audits every apply.
// `plan: true` returns the change without writing.
//
// Mounted only by the local Vite dev/preview server (vitePlugin.ts), for loopback clients only. It is not a
// Vercel function: it must not be deployed before authentication exists.
import { developmentProjectRef, isDevelopmentRef, secretKeyHeaders } from "./supabaseEnv.ts";

export { developmentProjectRef };

export const REVIEW_PREFIX = "/api/product-facts/review";
export const MAX_REVIEW_BODY_BYTES = 64 * 1024;

export const REVIEW_FUNCTIONS = [
  "product_fact_review_queue",
  "product_fact_review_detail",
  "product_fact_review_approve",
  "product_fact_review_reject",
  "product_fact_review_correct",
  "product_status_plan",
  "product_status_apply",
  "product_version_publish_plan",
  "product_version_publish_apply",
  "product_version_archive_apply",
] as const;
export type ReviewFunction = (typeof REVIEW_FUNCTIONS)[number];
export type ReviewRpc = (fn: ReviewFunction, request: Record<string, unknown>) => Promise<unknown>;

export type ReviewErrorCode =
  | "invalid_request" | "not_found" | "invalid_state" | "note_required" | "no_change" | "duplicate_fact"
  | "reviewer_not_authorized" | "evidence_required" | "evidence_not_official" | "another_version_published";
const DATABASE_CODES: ReadonlySet<string> = new Set<ReviewErrorCode>([
  "invalid_request", "not_found", "invalid_state", "note_required", "no_change", "duplicate_fact",
  "reviewer_not_authorized", "evidence_required", "evidence_not_official", "another_version_published",
]);

/** A refusal from the review functions (P0001 'product_fact_review:<code>' or 'product_catalog_review:<code>'), or a failed database call. */
export class ReviewRpcError extends Error {
  readonly code: ReviewErrorCode | "database_error";
  readonly detail?: string;
  constructor(code: ReviewErrorCode | "database_error", detail?: string) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

/** Maps a database error message to a ReviewRpcError; anything unexpected is a generic database_error. */
export function reviewErrorFrom(message: unknown, detail?: unknown): ReviewRpcError {
  const match = typeof message === "string" ? /^product_(?:fact|catalog)_review:([a-z_]+)$/.exec(message) : null;
  if (match && DATABASE_CODES.has(match[1])) {
    return new ReviewRpcError(match[1] as ReviewErrorCode, typeof detail === "string" && detail ? detail : undefined);
  }
  return new ReviewRpcError("database_error");
}

export type ReviewApiError =
  | ReviewErrorCode
  | "bad_request"
  | "route_not_found"
  | "method_not_allowed"
  | "payload_too_large"
  | "not_configured"
  | "forbidden"
  | "database_error";

const STATUS: Record<ReviewApiError, number> = {
  invalid_request: 400,
  note_required: 400,
  evidence_required: 400,
  evidence_not_official: 400,
  reviewer_not_authorized: 403,
  another_version_published: 409,
  bad_request: 400,
  forbidden: 403,
  not_found: 404,
  route_not_found: 404,
  method_not_allowed: 405,
  invalid_state: 409,
  no_change: 409,
  duplicate_fact: 409,
  payload_too_large: 413,
  database_error: 502,
  not_configured: 503,
};

export type ReviewResponse = { status: "ok"; result: unknown } | { status: "error"; error: ReviewApiError; detail?: string };

const json = (body: ReviewResponse, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
export const reviewError = (error: ReviewApiError, detail?: string) =>
  json(detail ? { status: "error", error, detail } : { status: "error", error }, STATUS[error]);

export interface ReviewService {
  rpc: ReviewRpc | null;
  /** The reviewer recorded on every decision. Null: decisions are switched off (reads still work). */
  reviewerId: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const QUEUE_TEXT = ["mode", "product_slug", "category", "fact_type", "confidence", "review_status", "recommendation_use"] as const;
const QUEUE_ENUMS: Partial<Record<(typeof QUEUE_TEXT)[number], readonly string[]>> = {
  mode: ["default", "hard_filter"],
  confidence: ["high", "medium", "low"],
  review_status: ["needs_review", "approved", "rejected", "superseded", "all"],
  recommendation_use: ["hard_filter", "comparison", "explanation_only", "human_review_required", "policy_confirmation_required"],
};
const SLUG = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const ACTION_FIELDS = {
  approve: ["note"],
  reject: ["note"],
  correct: ["note", "value_jsonb", "conditions_jsonb", "fact_aspect", "approve"],
} as const;
type Action = keyof typeof ACTION_FIELDS;

type Parsed<T> = { ok: true; value: T } | { ok: false; detail: string };

/** Queue query string → database request. Unknown or malformed parameters are refused, not ignored. */
export function parseQueueQuery(params: URLSearchParams): Parsed<Record<string, unknown>> {
  const request: Record<string, unknown> = {};
  const allowed = new Set<string>([...QUEUE_TEXT, "requires_policy_confirmation", "limit", "offset"]);
  for (const key of new Set(params.keys())) {
    if (!allowed.has(key)) return { ok: false, detail: `unknown parameter ${key}` };
    if (params.getAll(key).length > 1) return { ok: false, detail: `${key} given twice` };
  }
  for (const key of QUEUE_TEXT) {
    const value = params.get(key);
    if (value === null || value === "") continue;
    const options = QUEUE_ENUMS[key];
    if (options ? !options.includes(value) : !SLUG.test(value) || value.length > 80) return { ok: false, detail: key };
    request[key] = value;
  }
  const policy = params.get("requires_policy_confirmation");
  if (policy !== null && policy !== "") {
    if (policy !== "true" && policy !== "false") return { ok: false, detail: "requires_policy_confirmation" };
    request.requires_policy_confirmation = policy === "true";
  }
  for (const key of ["limit", "offset"] as const) {
    const value = params.get(key);
    if (value === null || value === "") continue;
    if (!/^\d{1,4}$/.test(value)) return { ok: false, detail: key };
    request[key] = Number(value);
  }
  return { ok: true, value: request };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Decision body → database request (without fact_id / reviewer_id, which the server adds). */
export function parseActionBody(action: Action, body: unknown): Parsed<Record<string, unknown>> {
  if (!isObject(body)) return { ok: false, detail: "body must be a JSON object" };
  const allowed: readonly string[] = ACTION_FIELDS[action];
  for (const key of Object.keys(body)) {
    // The reviewer is never taken from the browser.
    if (!allowed.includes(key)) return { ok: false, detail: `unknown field ${key}` };
  }
  const note = body.note;
  if (note !== undefined && note !== null && (typeof note !== "string" || note.length > 2000)) {
    return { ok: false, detail: "note must be text up to 2000 characters" };
  }
  const hasNote = typeof note === "string" && note.trim() !== "";
  if ((action === "reject" || action === "correct") && !hasNote) return { ok: false, detail: "note_required" };
  if (action === "correct") {
    const value = body.value_jsonb;
    const valid = (isObject(value) && Object.keys(value).length > 0) || (Array.isArray(value) && value.length > 0);
    if (!valid) return { ok: false, detail: "value_jsonb must be a non-empty object or array" };
    if (!isObject(body.conditions_jsonb)) return { ok: false, detail: "conditions_jsonb must be an object" };
    if (body.fact_aspect !== undefined && body.fact_aspect !== null && typeof body.fact_aspect !== "string") {
      return { ok: false, detail: "fact_aspect must be text or null" };
    }
    if (body.approve !== undefined && typeof body.approve !== "boolean") return { ok: false, detail: "approve must be boolean" };
  }
  const request: Record<string, unknown> = {};
  for (const key of allowed) if (body[key] !== undefined) request[key] = body[key];
  return { ok: true, value: request };
}

// #66: publish-gate bodies → database request (without the target id / reviewer_id, which the server adds).
type CatalogAction = "status" | "publish" | "archive";
const CATALOG_FIELDS: Record<CatalogAction, readonly string[]> = {
  status: ["status", "note", "evidence_url", "evidence_checked_on", "decision_basis", "plan"],
  publish: ["note", "effective_from", "decision_basis", "plan"],
  archive: ["note", "decision_basis"],
};
// recorded_via is not accepted here: a reviewer using this local API enters the decision themself (#70).
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function parseCatalogBody(action: CatalogAction, body: unknown): Parsed<{ plan: boolean; request: Record<string, unknown> }> {
  if (!isObject(body)) return { ok: false, detail: "body must be a JSON object" };
  for (const key of Object.keys(body)) {
    // The reviewer is never taken from the browser.
    if (!CATALOG_FIELDS[action].includes(key)) return { ok: false, detail: `unknown field ${key}` };
  }
  if (typeof body.note !== "string" || body.note.trim() === "") return { ok: false, detail: "note_required" };
  if (body.note.length > 2000) return { ok: false, detail: "note must be text up to 2000 characters" };
  if (body.plan !== undefined && typeof body.plan !== "boolean") return { ok: false, detail: "plan must be boolean" };
  for (const key of ["evidence_checked_on", "effective_from"]) {
    if (body[key] !== undefined && body[key] !== null && (typeof body[key] !== "string" || !DATE.test(body[key] as string))) {
      return { ok: false, detail: `${key} must be a YYYY-MM-DD date` };
    }
  }
  if (body.evidence_url !== undefined && body.evidence_url !== null && typeof body.evidence_url !== "string") {
    return { ok: false, detail: "evidence_url must be text" };
  }
  if (action === "status" && typeof body.status !== "string") return { ok: false, detail: "status must be text" };
  if (body.decision_basis !== undefined && body.decision_basis !== "official_page_checked" && body.decision_basis !== "reviewer_attestation") {
    return { ok: false, detail: "decision_basis must be official_page_checked or reviewer_attestation" };
  }
  const request: Record<string, unknown> = {};
  for (const key of CATALOG_FIELDS[action]) if (key !== "plan" && body[key] !== undefined) request[key] = body[key];
  return { ok: true, value: { plan: body.plan === true, request } };
}

async function readJsonBody(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; error: ReviewApiError }> {
  if (!request.headers.get("content-type")?.includes("application/json")) return { ok: false, error: "bad_request" };
  if (Number(request.headers.get("content-length")) > MAX_REVIEW_BODY_BYTES) return { ok: false, error: "payload_too_large" };
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_REVIEW_BODY_BYTES) return { ok: false, error: "payload_too_large" };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, error: "bad_request" };
  }
}

async function call(rpc: ReviewRpc, fn: ReviewFunction, request: Record<string, unknown>): Promise<Response> {
  try {
    return json({ status: "ok", result: await rpc(fn, request) }, 200);
  } catch (error) {
    const failure = error instanceof ReviewRpcError ? error : new ReviewRpcError("database_error");
    // Fixed codes only in the log: no fact content, notes or database messages.
    console.error(`product-fact-review error=${failure.code} fn=${fn}`);
    return reviewError(failure.code, failure.code === "invalid_request" ? failure.detail : undefined);
  }
}

// Web-standard handler shared by the Vite middleware and the tests.
export async function handleProductFactReviewRequest(request: Request, service: ReviewService): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.startsWith(REVIEW_PREFIX) ? url.pathname.slice(REVIEW_PREFIX.length) : null;
  if (path === null) return reviewError("route_not_found");
  const factRoute = /^\/facts\/([^/]+)(?:\/(approve|reject|correct))?$/.exec(path);
  const catalogRoute = /^\/(?:products\/([^/]+)\/(status)|versions\/([^/]+)\/(publish|archive))$/.exec(path);
  if (catalogRoute) return handleCatalogAction(request, service, catalogRoute);
  if (path !== "/queue" && !factRoute) return reviewError("route_not_found");
  const action = factRoute?.[2] as Action | undefined;
  const expected = action ? "POST" : "GET";
  if (request.method !== expected) return reviewError("method_not_allowed");
  if (!service.rpc) return reviewError("not_configured");

  if (path === "/queue") {
    const parsed = parseQueueQuery(url.searchParams);
    return parsed.ok ? call(service.rpc, "product_fact_review_queue", parsed.value) : reviewError("bad_request", parsed.detail);
  }
  const factId = factRoute![1];
  if (!UUID.test(factId)) return reviewError("bad_request", "fact id must be a lowercase uuid");
  if (!action) {
    if (url.search) return reviewError("bad_request", "no query parameters");
    return call(service.rpc, "product_fact_review_detail", { fact_id: factId });
  }
  if (!service.reviewerId) return reviewError("not_configured");
  const body = await readJsonBody(request);
  if (!body.ok) return reviewError(body.error);
  const parsed = parseActionBody(action, body.value);
  if (!parsed.ok) return parsed.detail === "note_required" ? reviewError("note_required") : reviewError("bad_request", parsed.detail);
  return call(service.rpc, `product_fact_review_${action}`, { ...parsed.value, fact_id: factId, reviewer_id: service.reviewerId });
}

const CATALOG_FUNCTIONS: Record<CatalogAction, { plan?: ReviewFunction; apply: ReviewFunction; id: string }> = {
  status: { plan: "product_status_plan", apply: "product_status_apply", id: "product_id" },
  publish: { plan: "product_version_publish_plan", apply: "product_version_publish_apply", id: "product_version_id" },
  archive: { apply: "product_version_archive_apply", id: "product_version_id" },
};

async function handleCatalogAction(request: Request, service: ReviewService, route: RegExpExecArray): Promise<Response> {
  if (request.method !== "POST") return reviewError("method_not_allowed");
  if (!service.rpc) return reviewError("not_configured");
  const id = route[1] ?? route[3];
  const action = (route[2] ?? route[4]) as CatalogAction;
  if (!UUID.test(id)) return reviewError("bad_request", "id must be a lowercase uuid");
  if (new URL(request.url).search) return reviewError("bad_request", "no query parameters");
  if (!service.reviewerId) return reviewError("not_configured");
  const body = await readJsonBody(request);
  if (!body.ok) return reviewError(body.error);
  const parsed = parseCatalogBody(action, body.value);
  if (!parsed.ok) return parsed.detail === "note_required" ? reviewError("note_required") : reviewError("bad_request", parsed.detail);
  const functions = CATALOG_FUNCTIONS[action];
  const fn = parsed.value.plan ? functions.plan : functions.apply;
  if (!fn) return reviewError("bad_request", "plan is not available for this action");
  return call(service.rpc, fn, { ...parsed.value.request, [functions.id]: id, reviewer_id: service.reviewerId });
}

// ---------------------------------------------------------------------------------------------------
// Supabase Development transport. Same guard as the Python writers (supabaseEnv.ts): SUPABASE_PROJECT_REF and
// EXPECTED_SUPABASE_PROJECT_REF must both equal supabase/development-project.json; there is no Production
// configuration. The secret key is read from the server environment only and never logged or returned.
//
// Local only (#60): Production now shares the Development project, so the ref alone cannot keep this API out of a
// deployment. It is refused whenever the environment names a Vercel deployment (VERCEL or VERCEL_ENV set, including
// Production), whatever the ref; it has no Vercel Function, and the Vite middleware also answers loopback requests only.

export type ReviewConfigProblem = "not_local" | "not_development" | "missing_secret" | "invalid_reviewer";

export function createReviewServiceFromEnv(
  env: Record<string, string | undefined>,
  { fetchImpl = fetch, developmentRef = developmentProjectRef() }: { fetchImpl?: typeof fetch; developmentRef?: string | null } = {},
): { service: ReviewService; problems: ReviewConfigProblem[] } {
  const problems: ReviewConfigProblem[] = [];
  const ref = env.SUPABASE_PROJECT_REF;
  if (env.VERCEL || env.VERCEL_ENV) problems.push("not_local");
  if (!isDevelopmentRef(env, developmentRef)) problems.push("not_development");
  const secret = env.SUPABASE_SECRET_KEY;
  if (!secret) problems.push("missing_secret");
  const reviewer = env.PRODUCT_FACT_REVIEWER_ID ?? "";
  const reviewerId = UUID.test(reviewer) ? reviewer : null;
  if (reviewer && !reviewerId) problems.push("invalid_reviewer");
  if (problems.some((p) => p !== "invalid_reviewer") || !secret || !ref) return { service: { rpc: null, reviewerId: null }, problems };

  const rpc: ReviewRpc = async (fn, request) => {
    if (!REVIEW_FUNCTIONS.includes(fn)) throw new ReviewRpcError("database_error");
    const headers = { ...secretKeyHeaders(secret), "content-type": "application/json" };
    let response: Response;
    try {
      response = await fetchImpl(`https://${ref}.supabase.co/rest/v1/rpc/${fn}`, {
        method: "POST", headers, body: JSON.stringify({ p_request: request }), signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new ReviewRpcError("database_error");
    }
    const body = (await response.json().catch(() => null)) as { message?: unknown; details?: unknown } | null;
    if (!response.ok) throw reviewErrorFrom(body?.message, body?.details);
    return body;
  };
  return { service: { rpc, reviewerId }, problems };
}
