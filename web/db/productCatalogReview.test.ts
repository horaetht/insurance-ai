// Product catalogue review functions (#66), PGlite only, synthetic ids and products. The publish gate is a human
// decision: the reviewer must be an active admin or manager in agent_profiles, every apply is audited in the same
// transaction, and nothing here touches product facts.
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "./testDatabase.ts";
import { makeEntryAgeUsable } from "./readyVersion.ts";

const ADMIN = "00000000-0000-4000-8000-0000000000a1";
const MANAGER = "00000000-0000-4000-8000-0000000000b1";
const AGENT = "00000000-0000-4000-8000-0000000000c1";
const DISABLED = "00000000-0000-4000-8000-0000000000d1";
const STRANGER = "00000000-0000-4000-8000-0000000000e1"; // an auth user without a profile
const MACHINE = "00000000-0000-4000-8000-0000000000ff"; // not even an auth user
const OFFICIAL = "https://www.manulife.com.hk/zh-hk/individual/products/synthetic.html";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
let db: PGlite;
let productId: string;
let versionId: string;
let otherVersionId: string;

async function call(fn: string, request: Record<string, unknown>, role = "service_role"): Promise<{ ok: true; r: Json } | { ok: false; code: string }> {
  await db.exec(`set role ${role}`);
  try {
    const rows = await db.transaction(async (tx) => (await tx.query<{ r: Json }>(`select public.${fn}($1::jsonb) as r`, [JSON.stringify(request)])).rows);
    return { ok: true, r: rows[0].r };
  } catch (error) {
    const message = (error as { message?: string }).message ?? "";
    const match = /^product_catalog_review:([a-z_]+)$/.exec(message);
    return { ok: false, code: match ? match[1] : (error as { code?: string }).code ?? message };
  } finally {
    await db.exec("reset role");
  }
}
const ok = async (fn: string, request: Record<string, unknown>) => {
  const result = await call(fn, request);
  if (!result.ok) throw new Error(`${fn}: ${result.code}`);
  return result.r;
};
const refused = async (fn: string, request: Record<string, unknown>) => {
  const result = await call(fn, request);
  return result.ok ? "accepted" : result.code;
};
const events = async () => (await db.query<Json>("select action, product_id, product_version_id, reviewer_id, old_value, new_value, note, evidence_url, evidence_checked_on::text as checked from public.product_catalog_review_events order by seq")).rows;
const productStatus = async () => (await db.query<{ status: string }>("select status from public.products where id = $1", [productId])).rows[0].status;
const version = async (id = versionId) =>
  (await db.query<Json>("select status, approved_by, approved_at is not null as approved, effective_from::text as effective_from from public.product_versions where id = $1", [id])).rows[0];

const statusRequest = (extra: Record<string, unknown> = {}) => ({
  product_id: productId, reviewer_id: ADMIN, status: "active", note: "官方產品頁列出此產品（合成測試）",
  evidence_url: OFFICIAL, evidence_checked_on: "2026-10-01", ...extra,
});
const publishRequest = (extra: Record<string, unknown> = {}) => ({ product_version_id: versionId, reviewer_id: ADMIN, note: "版本已人工核對（合成測試）", ...extra });

beforeEach(async () => {
  db = await createDatabase(false);
  for (const id of [ADMIN, MANAGER, AGENT, DISABLED, STRANGER]) await db.query("insert into auth.users (id) values ($1)", [id]);
  const rpc = (fn: string, request: Record<string, unknown>) => db.query(`select public.${fn}($1::jsonb)`, [JSON.stringify(request)]);
  await rpc("agent_profile_bootstrap_admin", { user_id: ADMIN, display_name: "Synthetic admin" });
  await rpc("agent_profile_create", { actor_id: ADMIN, user_id: MANAGER, display_name: "Synthetic manager", role: "manager" });
  await rpc("agent_profile_create", { actor_id: ADMIN, user_id: AGENT, display_name: "Synthetic agent", role: "agent" });
  await rpc("agent_profile_create", { actor_id: ADMIN, user_id: DISABLED, display_name: "Synthetic disabled", role: "admin" });
  await rpc("agent_profile_set_status", { actor_id: ADMIN, user_id: DISABLED, status: "disabled", reason: "synthetic" });
  const insurer = (await db.query<{ id: string }>("select id from public.insurers where slug = 'manulife-hk'")).rows[0].id;
  productId = (await db.query<{ id: string }>("insert into public.products (insurer_id, slug, name_zh_hk) values ($1, 'synthetic-term', '合成定期') returning id", [insurer])).rows[0].id;
  versionId = (await db.query<{ id: string }>("insert into public.product_versions (product_id, version_label, status) values ($1, 'SYN-1', 'needs_review') returning id", [productId])).rows[0].id;
  otherVersionId = (await db.query<{ id: string }>("insert into public.product_versions (product_id, version_label, status) values ($1, 'SYN-2', 'needs_review') returning id", [productId])).rows[0].id;
  // #73: publishing needs a usable entry age (here machine-verified) and an active product (set directly where a test publishes).
  await makeEntryAgeUsable(db, versionId);
  await makeEntryAgeUsable(db, otherVersionId);
});
const activate = () => db.query("update public.products set status = 'active' where id = $1", [productId]);

describe("reviewer identity", () => {
  it("accepts only an active admin or manager", async () => {
    expect((await ok("product_status_plan", statusRequest({ reviewer_id: MANAGER }))).would_change).toBe(true);
    for (const reviewer of [AGENT, DISABLED, STRANGER, MACHINE]) {
      expect(await refused("product_status_apply", statusRequest({ reviewer_id: reviewer }))).toBe("reviewer_not_authorized");
      expect(await refused("product_version_publish_apply", publishRequest({ reviewer_id: reviewer }))).toBe("reviewer_not_authorized");
    }
    expect(await productStatus()).toBe("draft");
    expect(await events()).toEqual([]);
  });
});

describe("product status", () => {
  it("plans without writing, applies once with an audit event, and refuses a re-run", async () => {
    const plan = await ok("product_status_plan", statusRequest());
    expect(plan).toMatchObject({ from: "draft", to: "active", would_change: true, evidence_checked_on: "2026-10-01" });
    expect(await productStatus()).toBe("draft");
    expect(await events()).toEqual([]);

    expect(await ok("product_status_apply", statusRequest())).toMatchObject({ from: "draft", to: "active", event_seq: expect.any(Number) });
    expect(await productStatus()).toBe("active");
    expect(await events()).toEqual([
      { action: "set_product_status", product_id: productId, product_version_id: null, reviewer_id: ADMIN, old_value: "draft", new_value: "active",
        note: "官方產品頁列出此產品（合成測試）", evidence_url: OFFICIAL, checked: "2026-10-01" },
    ]);
    expect(await refused("product_status_apply", statusRequest())).toBe("no_change");
    expect(await events()).toHaveLength(1);
  });

  it("requires a note and official, dated evidence for anything but draft; never a future date", async () => {
    expect(await refused("product_status_apply", statusRequest({ note: " " }))).toBe("note_required");
    expect(await refused("product_status_apply", statusRequest({ evidence_url: null, evidence_checked_on: null }))).toBe("evidence_required");
    expect(await refused("product_status_apply", statusRequest({ evidence_checked_on: null }))).toBe("evidence_required");
    expect(await refused("product_status_apply", statusRequest({ evidence_url: "https://www.example.test/manulife.html" }))).toBe("evidence_not_official");
    expect(await refused("product_status_apply", statusRequest({ evidence_url: "https://www.manulife.com.hk.evil.test/a" }))).toBe("evidence_not_official");
    expect(await refused("product_status_apply", statusRequest({ evidence_url: "https://user@www.manulife.com.hk/a" }))).toBe("evidence_not_official");
    expect(await refused("product_status_apply", statusRequest({ evidence_url: "http://www.manulife.com.hk/a" }))).toBe("evidence_not_official");
    expect(await refused("product_status_apply", statusRequest({ evidence_checked_on: "2999-01-01" }))).toBe("invalid_request");
    expect(await refused("product_status_apply", statusRequest({ evidence_checked_on: "2026-02-30" }))).toBe("invalid_request");
    expect(await refused("product_status_apply", statusRequest({ evidence_checked_on: "01/10/2026" }))).toBe("invalid_request");
    expect(await refused("product_status_apply", statusRequest({ status: "live" }))).toBe("invalid_request");
    expect(await refused("product_status_apply", statusRequest({ approved: true }))).toBe("invalid_request");
    expect(await refused("product_status_apply", statusRequest({ product_id: MACHINE }))).toBe("not_found");
    expect(await ok("product_status_plan", statusRequest({ evidence_url: "https://manulife.com.hk/x" }))).toMatchObject({ to: "active" });
    expect(await events()).toEqual([]);
  });

  it("rolls back to draft (unconfirmed) without evidence, audited", async () => {
    await ok("product_status_apply", statusRequest());
    await ok("product_status_apply", { product_id: productId, reviewer_id: ADMIN, status: "draft", note: "撤回：在售狀態需重新確認" });
    expect(await productStatus()).toBe("draft");
    expect((await events()).map((e: Json) => [e.old_value, e.new_value, e.evidence_url])).toEqual([["draft", "active", OFFICIAL], ["active", "draft", null]]);
  });
});

describe("decision basis and entry channel (#70)", () => {
  const basis = async () =>
    (await db.query<Json>("select decision_basis, recorded_via, evidence_checked_on::text as checked from public.product_catalog_review_events order by seq")).rows;

  it("defaults to a page check entered by the reviewer, as in #66", async () => {
    expect(await ok("product_status_plan", statusRequest())).toMatchObject({ decision_basis: "official_page_checked", recorded_via: "reviewer" });
    await ok("product_status_apply", statusRequest());
    expect(await basis()).toEqual([{ decision_basis: "official_page_checked", recorded_via: "reviewer", checked: "2026-10-01" }]);
  });

  it("records a reviewer attestation entered by an operator, with every other rule unchanged", async () => {
    const attested = statusRequest({
      decision_basis: "reviewer_attestation", recorded_via: "operator_on_reviewer_instruction",
      note: "Reviewer attestation (synthetic); entered by an operator on the reviewer's instruction; site not checked by the operator",
    });
    expect(await ok("product_status_plan", attested)).toMatchObject({ to: "active", decision_basis: "reviewer_attestation", recorded_via: "operator_on_reviewer_instruction" });
    await ok("product_status_apply", attested);
    expect(await basis()).toEqual([{ decision_basis: "reviewer_attestation", recorded_via: "operator_on_reviewer_instruction", checked: "2026-10-01" }]);
    // Still a human reviewer, still evidence, still no future date.
    await ok("product_status_apply", { product_id: productId, reviewer_id: ADMIN, status: "draft", note: "reset" });
    expect(await refused("product_status_apply", { ...attested, reviewer_id: AGENT })).toBe("reviewer_not_authorized");
    expect(await refused("product_status_apply", { ...attested, evidence_url: null, evidence_checked_on: null })).toBe("evidence_required");
    expect(await refused("product_status_apply", { ...attested, evidence_checked_on: "2999-01-01" })).toBe("invalid_request");
  });

  it("refuses an unknown basis or channel, and records them on publish and archive too", async () => {
    await activate();
    expect(await refused("product_status_apply", statusRequest({ decision_basis: "ai_checked" }))).toBe("invalid_request");
    expect(await refused("product_status_apply", statusRequest({ recorded_via: "claude" }))).toBe("invalid_request");
    expect(await refused("product_status_apply", statusRequest({ decision_basis: 1 }))).toBe("invalid_request");
    await ok("product_version_publish_apply", publishRequest({ decision_basis: "reviewer_attestation", recorded_via: "operator_on_reviewer_instruction" }));
    await ok("product_version_archive_apply", { product_version_id: versionId, reviewer_id: ADMIN, note: "rollback", recorded_via: "operator_on_reviewer_instruction" });
    expect((await basis()).map((r: Json) => [r.decision_basis, r.recorded_via])).toEqual([
      ["reviewer_attestation", "operator_on_reviewer_instruction"],
      ["official_page_checked", "operator_on_reviewer_instruction"],
    ]);
  });
});

describe("version publish and archive", () => {
  it("publishes with the reviewer as approver, never inventing a date, and audits it", async () => {
    await activate();
    expect(await ok("product_version_publish_plan", publishRequest())).toMatchObject({ from: "needs_review", to: "published", effective_from: null });
    expect((await version()).status).toBe("needs_review");
    await ok("product_version_publish_apply", publishRequest());
    expect(await version()).toEqual({ status: "published", approved_by: ADMIN, approved: true, effective_from: null });
    expect((await events()).map((e: Json) => [e.action, e.product_version_id, e.old_value, e.new_value])).toEqual([["publish_version", versionId, "needs_review", "published"]]);
    expect(await refused("product_version_publish_apply", publishRequest())).toBe("no_change");
  });

  it("keeps a date only when one is given from the evidence", async () => {
    await activate();
    await ok("product_version_publish_apply", publishRequest({ effective_from: "2026-02-01" }));
    expect((await version()).effective_from).toBe("2026-02-01");
    expect(await refused("product_version_publish_plan", { ...publishRequest(), product_version_id: otherVersionId, effective_from: "2026-2-1" })).toBe("invalid_request");
  });

  it("allows only one published version per product, and archive is the rollback", async () => {
    await activate();
    await ok("product_version_publish_apply", publishRequest());
    expect(await refused("product_version_publish_apply", publishRequest({ product_version_id: otherVersionId }))).toBe("another_version_published");
    expect(await refused("product_version_archive_apply", { product_version_id: otherVersionId, reviewer_id: ADMIN, note: "x" })).toBe("invalid_state");
    await ok("product_version_archive_apply", { product_version_id: versionId, reviewer_id: MANAGER, note: "撤回發佈" });
    expect((await version()).status).toBe("archived");
    expect(await refused("product_version_archive_apply", { product_version_id: versionId, reviewer_id: ADMIN, note: "again" })).toBe("no_change");
    expect(await refused("product_version_publish_apply", publishRequest())).toBe("invalid_state"); // archived is final for that row
    await ok("product_version_publish_apply", publishRequest({ product_version_id: otherVersionId }));
    expect((await events()).map((e: Json) => e.action)).toEqual(["publish_version", "archive_version", "publish_version"]);
  });

  it("requires a note and refuses unknown fields", async () => {
    expect(await refused("product_version_publish_apply", publishRequest({ note: "" }))).toBe("note_required");
    expect(await refused("product_version_publish_apply", publishRequest({ approved_by: ADMIN }))).toBe("invalid_request");
    expect(await refused("product_version_publish_apply", publishRequest({ product_version_id: "not-a-uuid" }))).toBe("invalid_request");
    expect(await refused("product_version_publish_apply", publishRequest({ product_version_id: MACHINE }))).toBe("not_found");
  });
});

describe("boundaries", () => {
  it("never touches facts", async () => {
    const before = (await db.query<Json>("select count(*)::int as n from public.product_facts")).rows[0].n;
    await ok("product_status_apply", statusRequest());
    await ok("product_version_publish_apply", publishRequest());
    expect((await db.query<Json>("select count(*)::int as n from public.product_facts")).rows[0].n).toBe(before);
  });

  it("is service_role only, and the audit log is append-only even for the owner", async () => {
    for (const role of ["anon", "authenticated"]) {
      const result = await call("product_status_plan", statusRequest(), role);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("42501");
    }
    await ok("product_status_apply", statusRequest());
    for (const statement of ["update public.product_catalog_review_events set note = 'x'", "delete from public.product_catalog_review_events", "truncate public.product_catalog_review_events"]) {
      await expect(db.query(statement)).rejects.toThrow(/append-only/);
    }
    await db.exec("set role service_role");
    try {
      await expect(db.query("delete from public.product_catalog_review_events")).rejects.toThrow();
      await expect(db.query("insert into public.product_catalog_review_events (action, product_id, reviewer_id, new_value, note) values ('publish_version', $1, $2, 'published', 'x')", [productId, ADMIN])).rejects.toThrow();
    } finally {
      await db.exec("reset role");
    }
  });

  it("refuses an audit row whose reviewer has no profile", async () => {
    await expect(
      db.query("insert into public.product_catalog_review_events (action, product_id, reviewer_id, new_value, note, evidence_url, evidence_checked_on) values ('set_product_status', $1, $2, 'active', 'x', $3, '2026-10-01')", [productId, MACHINE, OFFICIAL]),
    ).rejects.toThrow();
  });
});
