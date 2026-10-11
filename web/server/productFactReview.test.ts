// Product Fact review API (#33): routes, input validation, reviewer identity, Development guard, transport
// and middleware. Route tests run end to end against PGlite (the real review functions, as service_role).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDatabase } from "../db/testDatabase.ts";
import { loadRecords, readSyntheticRecords } from "../db/productFactsLoader.ts";
import {
  REVIEW_FUNCTIONS, REVIEW_PREFIX, ReviewRpcError, createReviewServiceFromEnv, handleProductFactReviewRequest,
  reviewErrorFrom, type ReviewFunction, type ReviewRpc, type ReviewService,
} from "./productFactReview.ts";
import { createProductFactReviewMiddleware } from "./vitePlugin.ts";

const REVIEWER = "00000000-0000-4000-8000-0000000000c3";
const DEV_REF = JSON.parse(readFileSync(new URL("../../supabase/development-project.json", import.meta.url), "utf8")).project_ref as string;
const SECRET = "sb_secret_TEST_ONLY_not_a_real_key_0123456789";
const synthetic = readSyntheticRecords();
const idOf = (type: string) => synthetic.facts.find((f) => f.fact_type === type)!.id;

let db: PGlite;
const calls: ReviewFunction[] = [];
const allCalls: string[] = []; // never reset: every function any route reached during this file

const pgliteRpc: ReviewRpc = async (fn, request) => {
  calls.push(fn);
  allCalls.push(fn);
  await db.exec("set role service_role");
  try {
    const { rows } = await db.query<{ r: unknown }>(`select public.${fn}($1::jsonb) as r`, [JSON.stringify(request)]);
    return rows[0].r;
  } catch (error) {
    const failure = error as { message?: string; detail?: string };
    throw reviewErrorFrom(failure.message, failure.detail);
  } finally {
    await db.exec("reset role");
  }
};
const service: ReviewService = { rpc: pgliteRpc, reviewerId: REVIEWER };

function send(path: string, init: RequestInit & { json?: unknown } = {}, using: ReviewService = service) {
  const { json, ...rest } = init;
  const request = new Request(`http://localhost${REVIEW_PREFIX}${path}`, json === undefined ? rest : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(json), ...rest,
  });
  return handleProductFactReviewRequest(request, using);
}
const body = async (response: Response) => (await response.json()) as { status: string; result?: any; error?: string; detail?: string }; // eslint-disable-line @typescript-eslint/no-explicit-any

beforeAll(async () => {
  db = await createDatabase(false, { withSeed: false });
  await loadRecords(db, synthetic);
}, 60_000);
afterEach(() => vi.restoreAllMocks());

describe("routes", () => {
  it("GET queue: Hard Filter Review by default from the page, validated filters", async () => {
    const response = await send("/queue?mode=hard_filter&limit=10");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { result } = await body(response);
    expect(result.mode).toBe("hard_filter");
    expect(result.items.every((i: { recommendation_use: string }) => i.recommendation_use === "hard_filter")).toBe(true);
  });

  it("GET fact detail returns fact, evidence and metadata", async () => {
    const { result } = await body(await send(`/facts/${idOf("death_benefit")}`));
    expect(result.metadata.policy_confirmation_pending).toBe(true);
    expect(result.evidence[0]).toMatchObject({ document_filename: "synthetic-protector.pdf" });
  });

  it("POST approve / reject / correct record the server's reviewer, never the browser's", async () => {
    const approved = await body(await send(`/facts/${idOf("income_start")}/approve`, { json: { note: "ok" } }));
    expect(approved.result.fact).toMatchObject({ review_status: "approved", reviewed_by: REVIEWER });
    const rejected = await body(await send(`/facts/${idOf("income_frequency")}/reject`, { json: { note: "讀錯" } }));
    expect(rejected.result.fact.review_status).toBe("rejected");
    const corrected = await body(await send(`/facts/${idOf("income_guarantee")}/correct`, {
      json: { note: "更正", value_jsonb: { guaranteed: true }, conditions_jsonb: {}, approve: false },
    }));
    expect(corrected.result.fact.review_status).toBe("needs_review");
    expect(corrected.result.history.supersedes.review_status).toBe("superseded");
    const spoofed = await send(`/facts/${idOf("grace_period")}/approve`, { json: { reviewer_id: "00000000-0000-4000-8000-000000000666" } });
    expect([spoofed.status, (await body(spoofed)).detail]).toEqual([400, "unknown field reviewer_id"]);
  });

  it("maps database refusals to stable HTTP errors", async () => {
    const again = await send(`/facts/${idOf("income_start")}/approve`, { json: {} });
    expect([again.status, (await body(again)).error]).toEqual([409, "invalid_state"]);
    const missing = await send("/facts/00000000-0000-4000-8000-00000000ffff");
    expect([missing.status, (await body(missing)).error]).toEqual([404, "not_found"]);
    const entryAge = synthetic.facts.find((f) => f.fact_type === "entry_age")!;
    const noChange = await send(`/facts/${entryAge.id}/correct`, {
      json: { note: "x", value_jsonb: entryAge.value_jsonb, conditions_jsonb: entryAge.conditions_jsonb },
    });
    expect([noChange.status, (await body(noChange)).error]).toEqual([409, "no_change"]);
  });

  it("validates every input before calling the database", async () => {
    calls.length = 0;
    const cases: Array<[string, RequestInit & { json?: unknown }, number, string]> = [
      ["/queue?mode=everything", {}, 400, "bad_request"],
      ["/queue?confidence=certain", {}, 400, "bad_request"],
      ["/queue?select=*", {}, 400, "bad_request"],
      ["/queue?limit=-1", {}, 400, "bad_request"],
      ["/queue?fact_type=a&fact_type=b", {}, 400, "bad_request"],
      ["/queue?product_slug=x%27%3B%20drop%20table", {}, 400, "bad_request"],
      ["/facts/not-a-uuid", {}, 400, "bad_request"],
      [`/facts/${idOf("grace_period")}?x=1`, {}, 400, "bad_request"],
      [`/facts/${idOf("grace_period")}/reject`, { json: {} }, 400, "note_required"],
      [`/facts/${idOf("grace_period")}/reject`, { json: { note: "   " } }, 400, "note_required"],
      [`/facts/${idOf("grace_period")}/approve`, { json: [] }, 400, "bad_request"],
      [`/facts/${idOf("grace_period")}/approve`, { json: { note: 5 } }, 400, "bad_request"],
      [`/facts/${idOf("grace_period")}/correct`, { json: { note: "x", value_jsonb: {}, conditions_jsonb: {} } }, 400, "bad_request"],
      [`/facts/${idOf("grace_period")}/correct`, { json: { note: "x", value_jsonb: { a: 1 }, conditions_jsonb: [] } }, 400, "bad_request"],
      [`/facts/${idOf("grace_period")}/correct`, { json: { note: "x", value_jsonb: { a: 1 }, conditions_jsonb: {}, approve: "yes" } }, 400, "bad_request"],
      [`/facts/${idOf("grace_period")}/correct`, { json: { note: "x", value_jsonb: { a: 1 }, conditions_jsonb: {}, review_status: "approved" } }, 400, "bad_request"],
      [`/facts/${idOf("grace_period")}/approve`, { method: "POST", body: "note=x", headers: { "content-type": "text/plain" } }, 400, "bad_request"],
      [`/facts/${idOf("grace_period")}/approve`, { method: "POST", body: "{", headers: { "content-type": "application/json" } }, 400, "bad_request"],
      [`/facts/${idOf("grace_period")}/approve`, { json: { note: "x".repeat(70_000) } }, 413, "payload_too_large"],
    ];
    for (const [path, init, status, error] of cases) {
      const response = await send(path, init);
      expect([path, response.status, (await body(response)).error]).toEqual([path, status, error]);
    }
    expect(calls).toEqual([]);
  });

  it("has no generic or update route: other paths and methods are refused", async () => {
    calls.length = 0;
    const id = idOf("grace_period");
    for (const [path, method, status] of [
      [`/facts/${id}`, "PATCH", 405], [`/facts/${id}`, "PUT", 405], [`/facts/${id}`, "DELETE", 405],
      [`/facts/${id}/approve`, "GET", 405], ["/queue", "POST", 405], [`/facts/${id}/update`, "POST", 404],
      ["/sql", "POST", 404], ["/facts", "GET", 404], ["", "GET", 404],
    ] as const) {
      const response = await send(path, { method, ...(method === "GET" ? {} : { body: "{}", headers: { "content-type": "application/json" } }) });
      expect([path, method, response.status]).toEqual([path, method, status]);
    }
    expect(calls).toEqual([]);
  });

  it("only ever calls the five review functions (runs after the route tests above)", () => {
    expect(allCalls.length).toBeGreaterThan(0);
    for (const fn of allCalls) expect(REVIEW_FUNCTIONS).toContain(fn);
  });

  it("answers not_configured without a database, and refuses decisions without a reviewer", async () => {
    const off = await send("/queue", {}, { rpc: null, reviewerId: null });
    expect([off.status, (await body(off)).error]).toEqual([503, "not_configured"]);
    const readOnly = { rpc: pgliteRpc, reviewerId: null };
    expect((await send("/queue", {}, readOnly)).status).toBe(200);
    const decision = await send(`/facts/${idOf("grace_period")}/approve`, { json: {} }, readOnly);
    expect([decision.status, (await body(decision)).error]).toEqual([503, "not_configured"]);
  });
});

describe("local only (#60): Production shares the Development ref, so the ref alone cannot keep the review API out", () => {
  const good = { SUPABASE_PROJECT_REF: DEV_REF, EXPECTED_SUPABASE_PROJECT_REF: DEV_REF, SUPABASE_SECRET_KEY: "sb_secret_synthetic_review", PRODUCT_FACT_REVIEWER_ID: "00000000-0000-4000-8000-0000000000a1" };

  it("is refused in Vercel Production with the correct shared ref, and in every other Vercel environment", () => {
    for (const vercel of [
      { VERCEL: "1", VERCEL_ENV: "production" }, { VERCEL_ENV: "production" }, { VERCEL: "1", VERCEL_ENV: "preview" },
      { VERCEL: "1", VERCEL_ENV: "development" }, { VERCEL: "1" }, { VERCEL_ENV: "staging" },
    ]) {
      const fetchImpl = vi.fn();
      const { service: built, problems } = createReviewServiceFromEnv({ ...good, ...vercel }, { fetchImpl });
      expect([built.rpc, built.reviewerId, problems], JSON.stringify(vercel)).toEqual([null, null, ["not_local"]]);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
    // Locally, with the same shared ref, it is configured as before.
    expect(createReviewServiceFromEnv(good, { fetchImpl: vi.fn() }).problems).toEqual([]);
  });

  it("has no Vercel Function: the only deployed API routes are /api/me, /api/needs-analysis and the read-only /api/product-catalog (#64) and /api/recommendation (#81)", () => {
    const apiDir = new URL("../../api/", import.meta.url);
    const routes = readdirSync(apiDir).filter((name) => /\.(ts|js|mjs|cjs)$/.test(name)).sort();
    expect(routes).toEqual(["me.ts", "needs-analysis.ts", "product-catalog.ts", "recommendation.ts"]);
    for (const route of routes) expect(readFileSync(new URL(route, apiDir), "utf8")).not.toMatch(/productFactReview|product-fact-review/);
    const vercel = JSON.parse(readFileSync(new URL("../../vercel.json", import.meta.url), "utf8")) as { functions?: Record<string, unknown>; rewrites?: unknown };
    expect(Object.keys(vercel.functions ?? {})).toEqual(["api/needs-analysis.ts"]);
    expect(vercel.rewrites).toBeUndefined();
  });
});

describe("Development transport and guard", () => {
  const good = { SUPABASE_PROJECT_REF: DEV_REF, EXPECTED_SUPABASE_PROJECT_REF: DEV_REF, SUPABASE_SECRET_KEY: SECRET, PRODUCT_FACT_REVIEWER_ID: REVIEWER };

  it("refuses anything but the committed Development project, and a missing secret", () => {
    for (const env of [{}, { ...good, SUPABASE_PROJECT_REF: "abcdefghijklmnopqrst" }, { ...good, EXPECTED_SUPABASE_PROJECT_REF: "abcdefghijklmnopqrst" }]) {
      const { service: built, problems } = createReviewServiceFromEnv(env, { fetchImpl: vi.fn() });
      expect(built.rpc).toBeNull();
      expect(problems).toContain("not_development");
    }
    // #56 lets agent auth use a Production project; the review API stays Development-only in every deployment.
    const prod = "prodprojectref000000";
    for (const [env, expected] of [
      [{ ...good, SUPABASE_PROJECT_REF: prod, EXPECTED_SUPABASE_PROJECT_REF: prod, VERCEL: "1", VERCEL_ENV: "production" }, ["not_local", "not_development"]],
      [{ ...good, SUPABASE_PROJECT_REF: prod, EXPECTED_SUPABASE_PROJECT_REF: prod }, ["not_development"]],
    ] as const) {
      const { service: built, problems } = createReviewServiceFromEnv(env, { fetchImpl: vi.fn() });
      expect([built.rpc, problems]).toEqual([null, expected]);
    }
    const { service: noSecret, problems } = createReviewServiceFromEnv({ ...good, SUPABASE_SECRET_KEY: "" }, { fetchImpl: vi.fn() });
    expect([noSecret.rpc, problems]).toEqual([null, ["missing_secret"]]);
    const { service: badReviewer, problems: reviewerProblems } = createReviewServiceFromEnv({ ...good, PRODUCT_FACT_REVIEWER_ID: "admin" }, { fetchImpl: vi.fn() });
    expect([badReviewer.reviewerId, reviewerProblems]).toEqual([null, ["invalid_reviewer"]]);
    expect(badReviewer.rpc).not.toBeNull();
  });

  it("calls only the Development project's RPC endpoint and keeps the key out of errors and logs", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 }));
    const { service: built } = createReviewServiceFromEnv(good, { fetchImpl: fetchImpl as unknown as typeof fetch });
    await built.rpc!("product_fact_review_queue", { mode: "hard_filter" });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://${DEV_REF}.supabase.co/rest/v1/rpc/product_fact_review_queue`);
    expect(JSON.parse(String(init.body))).toEqual({ p_request: { mode: "hard_filter" } });
    expect((init.headers as Record<string, string>).apikey).toBe(SECRET);

    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const refuse = vi.fn(async () => new Response(JSON.stringify({ code: "P0001", message: "product_fact_review:invalid_state", details: "approved" }), { status: 400 }));
    const { service: refusing } = createReviewServiceFromEnv(good, { fetchImpl: refuse as unknown as typeof fetch });
    await expect(refusing.rpc!("product_fact_review_approve", {})).rejects.toMatchObject({ code: "invalid_state" });
    const response = await handleProductFactReviewRequest(
      new Request(`http://localhost${REVIEW_PREFIX}/facts/${idOf("grace_period")}/approve`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
      refusing);
    expect([response.status, (await body(response)).error]).toEqual([409, "invalid_state"]);
    const unexpected = vi.fn(async () => new Response(JSON.stringify({ message: `permission denied ${SECRET}` }), { status: 401 }));
    const { service: failing } = createReviewServiceFromEnv(good, { fetchImpl: unexpected as unknown as typeof fetch });
    const failed = await handleProductFactReviewRequest(new Request(`http://localhost${REVIEW_PREFIX}/queue`), failing);
    const text = await failed.text();
    expect([failed.status, text.includes(SECRET)]).toEqual([502, false]);
    expect(logged.mock.calls.flat().join(" ")).not.toContain(SECRET);
    expect(reviewErrorFrom("product_fact_review:made_up")).toEqual(new ReviewRpcError("database_error"));
  });
});

describe("local middleware", () => {
  const run = async (remoteAddress: string, url: string) => {
    const middleware = createProductFactReviewMiddleware({ rpc: null, reviewerId: null });
    const res = { statusCode: 0, headers: {} as Record<string, string>, body: "", setHeader(k: string, v: string) { this.headers[k] = v; }, end(b: string) { this.body = b; } };
    let nextCalled = false;
    await new Promise<void>((resolve) => {
      const end = res.end.bind(res);
      res.end = (b: string) => { end(b); resolve(); };
      middleware({ url, method: "GET", headers: {}, socket: { remoteAddress } } as never, res as never, () => { nextCalled = true; resolve(); });
    });
    return { res, nextCalled };
  };

  it("answers loopback clients only and ignores other paths", async () => {
    expect((await run("10.0.0.5", `${REVIEW_PREFIX}/queue`)).res.statusCode).toBe(403);
    expect((await run("127.0.0.1", `${REVIEW_PREFIX}/queue`)).res.statusCode).toBe(503);
    expect((await run("::1", `${REVIEW_PREFIX}/queue`)).res.statusCode).toBe(503);
    expect((await run("127.0.0.1", "/api/needs-analysis")).nextCalled).toBe(true);
  });
});

describe("browser bundle boundary", () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
  });

  it("no browser module reads a server secret or imports server code", () => {
    const src = new URL("../src/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
    for (const file of files(src)) {
      const text = readFileSync(file, "utf8");
      // VITE_* names only (Vite exposes nothing else to the browser), each read by name: the whole import.meta.env object
      // would inline every VITE_* build variable, including Vercel's git metadata (#68).
      expect(text, file).not.toMatch(/SUPABASE_SECRET_KEY|service_role|process\.env|import\.meta\.env\.(?!DEV|PROD|MODE|BASE_URL|VITE_)/);
      expect(text, file).not.toMatch(/import\.meta\.env(?![.\w])/);
      expect(text, file).not.toMatch(/from\s+["'][^"']*\/server\//);
    }
  });

  it("Vite exposes only VITE_* variables to the bundle and the review API is not a deployed function", () => {
    const config = readFileSync(new URL("../vite.config.ts", import.meta.url), "utf8");
    expect(config).not.toMatch(/envPrefix/);
    const api = new URL("../../api/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
    expect(readdirSync(api).filter((name) => /review|fact/i.test(name))).toEqual([]);
    const vercel = readFileSync(new URL("../../vercel.json", import.meta.url), "utf8");
    expect(vercel).not.toMatch(/review|product-facts/i);
  });
});
