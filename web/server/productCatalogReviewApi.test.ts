// Publish-gate routes of the local review API (#66), end to end against PGlite with the real functions as
// service_role. Synthetic accounts and product only. The reviewer comes from server configuration, never the request.
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabase } from "../db/testDatabase.ts";
import { makeEntryAgeUsable } from "../db/readyVersion.ts";
import { REVIEW_PREFIX, handleProductFactReviewRequest, reviewErrorFrom, type ReviewRpc, type ReviewService } from "./productFactReview.ts";

const ADMIN = "00000000-0000-4000-8000-0000000000a1";
const AGENT = "00000000-0000-4000-8000-0000000000c1";
const OFFICIAL = "https://www.manulife.com.hk/zh-hk/individual/products/synthetic.html";

let db: PGlite;
let productId: string;
let versionId: string;
const calls: string[] = [];

const rpc: ReviewRpc = async (fn, request) => {
  calls.push(fn);
  await db.exec("set role service_role");
  try {
    return (await db.query<{ r: unknown }>(`select public.${fn}($1::jsonb) as r`, [JSON.stringify(request)])).rows[0].r;
  } catch (error) {
    const failure = error as { message?: string; detail?: string };
    throw reviewErrorFrom(failure.message, failure.detail);
  } finally {
    await db.exec("reset role");
  }
};
const asAdmin: ReviewService = { rpc, reviewerId: ADMIN };
const asAgent: ReviewService = { rpc, reviewerId: AGENT };

const post = (path: string, json: unknown, service: ReviewService = asAdmin, method = "POST") =>
  handleProductFactReviewRequest(
    new Request(`http://localhost${REVIEW_PREFIX}${path}`, method === "POST" ? { method, headers: { "content-type": "application/json" }, body: JSON.stringify(json) } : { method }),
    service,
  );
const read = async (response: Response) => ({ status: response.status, body: (await response.json()) as { status: string; error?: string; result?: Record<string, unknown> } });
const status = async () => (await db.query<{ status: string }>("select status from public.products where id = $1", [productId])).rows[0].status;

beforeEach(async () => {
  calls.length = 0;
  db = await createDatabase(false);
  for (const id of [ADMIN, AGENT]) await db.query("insert into auth.users (id) values ($1)", [id]);
  await db.query("select public.agent_profile_bootstrap_admin($1::jsonb)", [JSON.stringify({ user_id: ADMIN, display_name: "Synthetic admin" })]);
  await db.query("select public.agent_profile_create($1::jsonb)", [JSON.stringify({ actor_id: ADMIN, user_id: AGENT, display_name: "Synthetic agent", role: "agent" })]);
  const insurer = (await db.query<{ id: string }>("select id from public.insurers where slug = 'manulife-hk'")).rows[0].id;
  productId = (await db.query<{ id: string }>("insert into public.products (insurer_id, slug) values ($1, 'synthetic-term') returning id", [insurer])).rows[0].id;
  versionId = (await db.query<{ id: string }>("insert into public.product_versions (product_id, version_label, status) values ($1, 'SYN-1', 'needs_review') returning id", [productId])).rows[0].id;
  vi.spyOn(console, "error").mockImplementation(() => {});
}, 60_000);

describe("publish-gate routes (#66)", () => {
  const statusBody = { status: "active", note: "合成測試", evidence_url: OFFICIAL, evidence_checked_on: "2026-10-01" };

  it("plans without writing, then applies with the configured reviewer", async () => {
    const plan = await read(await post(`/products/${productId}/status`, { ...statusBody, plan: true }));
    expect(plan).toMatchObject({ status: 200, body: { status: "ok", result: { from: "draft", to: "active", would_change: true } } });
    expect(await status()).toBe("draft");
    expect(calls).toEqual(["product_status_plan"]);
    expect((await read(await post(`/products/${productId}/status`, statusBody))).status).toBe(200);
    expect(await status()).toBe("active");
    const event = (await db.query<{ reviewer_id: string }>("select reviewer_id from public.product_catalog_review_events")).rows;
    expect(event).toEqual([{ reviewer_id: ADMIN }]);
    expect(await read(await post(`/products/${productId}/status`, statusBody))).toMatchObject({ status: 409, body: { error: "no_change" } });
  });

  it("never takes the reviewer from the request, and refuses a reviewer who is not an admin or manager", async () => {
    expect(await read(await post(`/products/${productId}/status`, { ...statusBody, reviewer_id: ADMIN }, asAgent))).toMatchObject({ status: 400, body: { error: "bad_request" } });
    expect(await read(await post(`/products/${productId}/status`, statusBody, asAgent))).toMatchObject({ status: 403, body: { error: "reviewer_not_authorized" } });
    expect(await read(await post(`/products/${productId}/status`, statusBody, { rpc, reviewerId: null }))).toMatchObject({ status: 503, body: { error: "not_configured" } });
    expect(await status()).toBe("draft");
  });

  it("passes a decision basis but never an entry channel from the request (#70)", async () => {
    const plan = await read(await post(`/products/${productId}/status`, { ...statusBody, decision_basis: "reviewer_attestation", plan: true }));
    expect(plan.body.result).toMatchObject({ decision_basis: "reviewer_attestation", recorded_via: "reviewer" });
    expect((await read(await post(`/products/${productId}/status`, { ...statusBody, recorded_via: "operator_on_reviewer_instruction" }))).body.error).toBe("bad_request");
    expect((await read(await post(`/products/${productId}/status`, { ...statusBody, decision_basis: "guess" }))).body.error).toBe("bad_request");
  });

  it("maps evidence refusals to fixed codes", async () => {
    expect((await read(await post(`/products/${productId}/status`, { status: "active", note: "x" }))).body.error).toBe("evidence_required");
    expect((await read(await post(`/products/${productId}/status`, { ...statusBody, evidence_url: "https://example.test/a" }))).body.error).toBe("evidence_not_official");
    expect((await read(await post(`/products/${productId}/status`, { ...statusBody, note: "" }))).body.error).toBe("note_required");
    expect((await read(await post(`/products/${productId}/status`, { ...statusBody, evidence_checked_on: "1/10/2026" }))).body.error).toBe("bad_request");
  });

  it("publishes and archives a version", async () => {
    await db.query("update public.products set status = 'active' where id = $1", [productId]);
    await makeEntryAgeUsable(db, versionId);
    expect((await read(await post(`/versions/${versionId}/publish`, { note: "合成測試", plan: true }))).body.result).toMatchObject({ to: "published", effective_from: null });
    expect((await read(await post(`/versions/${versionId}/publish`, { note: "合成測試" }))).status).toBe(200);
    expect((await read(await post(`/versions/${versionId}/archive`, { note: "撤回" }))).status).toBe(200);
    expect((await read(await post(`/versions/${versionId}/archive`, { note: "撤回", plan: true }))).body.error).toBe("bad_request");
    expect(calls).toEqual(["product_version_publish_plan", "product_version_publish_apply", "product_version_archive_apply"]);
  });

  it("accepts POST only and lowercase ids", async () => {
    expect((await post(`/products/${productId}/status`, null, asAdmin, "GET")).status).toBe(405);
    expect((await post(`/products/${productId.toUpperCase()}/status`, statusBody)).status).toBe(400);
    expect((await post(`/versions/${versionId}/delete`, { note: "x" })).status).toBe(404);
    expect(calls).toEqual([]);
  });
});
