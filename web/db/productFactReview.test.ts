// Product Fact human review functions (#33) in PGlite, on the synthetic fixture loaded through the real
// writer path. Nothing here touches a Supabase project.
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import { asRole, createDatabase } from "./testDatabase.ts";
import { loadRecords, readSyntheticRecords } from "./productFactsLoader.ts";

const REVIEWER = "00000000-0000-4000-8000-0000000000a1";
const OTHER_REVIEWER = "00000000-0000-4000-8000-0000000000b2";
const synthetic = readSyntheticRecords();
const factId = (type: string, index = 0) => synthetic.facts.filter((f) => f.fact_type === type)[index].id;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type Outcome = { ok: true; result: Json } | { ok: false; code: string; message: string };

let db: PGlite;

async function call(fn: string, request: Record<string, unknown>, role = "service_role"): Promise<Outcome> {
  await db.exec(`set role ${role}`);
  try {
    const { rows } = await db.query<{ r: Json }>(`select public.${fn}($1::jsonb) as r`, [JSON.stringify(request)]);
    return { ok: true, result: rows[0].r };
  } catch (error) {
    const failure = error as { code?: string; message?: string };
    return { ok: false, code: failure.code ?? "", message: failure.message ?? "" };
  } finally {
    await db.exec("reset role");
  }
}
const ok = async (fn: string, request: Record<string, unknown>) => {
  const outcome = await call(fn, request);
  if (!outcome.ok) throw new Error(`${fn} failed: ${outcome.message}`);
  return outcome.result;
};
const refusal = async (fn: string, request: Record<string, unknown>) => {
  const outcome = await call(fn, request);
  return outcome.ok ? "accepted" : outcome.message;
};
const row = async (id: string) => (await db.query<Json>("select * from public.product_facts where id = $1", [id])).rows[0];
const events = async (id: string) =>
  (await db.query<Json>("select action, reviewer_id, note, related_fact_id from public.product_fact_review_events where product_fact_id = $1 order by seq", [id])).rows;

beforeEach(async () => {
  db = await createDatabase(true);
  await loadRecords(db, synthetic);
}, 60_000);

describe("approve and reject", () => {
  it("approves a needs_review fact with reviewer, time, note and an audit event", async () => {
    const id = factId("income_start");
    const detail = await ok("product_fact_review_approve", { fact_id: id, reviewer_id: REVIEWER, note: "核對冊子第 3 頁" });
    expect(detail.fact).toMatchObject({ id, review_status: "approved", reviewed_by: REVIEWER, review_note: "核對冊子第 3 頁" });
    expect(detail.fact.reviewed_at).toBeTruthy();
    expect(await events(id)).toEqual([{ action: "approve", reviewer_id: REVIEWER, note: "核對冊子第 3 頁", related_fact_id: null }]);
  });

  it("cannot decide an approved, rejected or superseded fact again", async () => {
    const approved = factId("income_start");
    const rejected = factId("income_frequency");
    await ok("product_fact_review_approve", { fact_id: approved, reviewer_id: REVIEWER });
    await ok("product_fact_review_reject", { fact_id: rejected, reviewer_id: REVIEWER, note: "數字讀錯" });
    const superseded = factId("income_guarantee");
    await ok("product_fact_review_correct", { fact_id: superseded, reviewer_id: REVIEWER, note: "更正",
      value_jsonb: { guaranteed: true, level: "fixed" }, conditions_jsonb: {} });
    for (const id of [approved, rejected, superseded]) {
      expect(await refusal("product_fact_review_approve", { fact_id: id, reviewer_id: REVIEWER })).toBe("product_fact_review:invalid_state");
      expect(await refusal("product_fact_review_reject", { fact_id: id, reviewer_id: REVIEWER, note: "x" })).toBe("product_fact_review:invalid_state");
    }
    expect((await row(approved)).reviewed_by).toBe(REVIEWER);
  });

  it("reject needs a note; every decision needs a valid reviewer and known fields", async () => {
    const id = factId("income_start");
    for (const note of [undefined, "", "   "]) {
      expect(await refusal("product_fact_review_reject", { fact_id: id, reviewer_id: REVIEWER, ...(note === undefined ? {} : { note }) }))
        .toBe("product_fact_review:note_required");
    }
    expect(await refusal("product_fact_review_approve", { fact_id: id })).toBe("product_fact_review:invalid_request");
    expect(await refusal("product_fact_review_approve", { fact_id: id, reviewer_id: "admin" })).toBe("product_fact_review:invalid_request");
    expect(await refusal("product_fact_review_approve", { fact_id: id, reviewer_id: REVIEWER, review_status: "approved" }))
      .toBe("product_fact_review:invalid_request");
    expect(await refusal("product_fact_review_approve", { fact_id: "00000000-0000-4000-8000-00000000ffff", reviewer_id: REVIEWER }))
      .toBe("product_fact_review:not_found");
    expect((await row(id)).review_status).toBe("needs_review");
    expect(await events(id)).toEqual([]);
  });
});

describe("correction", () => {
  it("creates a new fact, supersedes the original, copies its evidence and keeps the original's content", async () => {
    const id = factId("grace_period");
    const before = await row(id);
    const detail = await ok("product_fact_review_correct", { fact_id: id, reviewer_id: REVIEWER, note: "寬限期應為 30 天",
      value_jsonb: { value: 30, unit: "days" }, conditions_jsonb: {} });
    const replacement = detail.fact.id;
    expect(replacement).not.toBe(id);
    expect(detail.fact).toMatchObject({ review_status: "needs_review", value_jsonb: { value: 30, unit: "days" },
      extraction_method: "manual", confidence: "high", source_authority: before.source_authority });
    expect(detail.history.supersedes).toMatchObject({ id, review_status: "superseded" });
    const original = await row(id);
    expect([original.value_jsonb, original.conditions_jsonb, original.semantic_fingerprint, original.fact_aspect])
      .toEqual([before.value_jsonb, before.conditions_jsonb, before.semantic_fingerprint, before.fact_aspect]);
    expect([original.review_status, original.reviewed_by, original.review_note]).toEqual(["superseded", REVIEWER, "寬限期應為 30 天"]);
    expect((await row(replacement)).supersedes_fact_id).toBe(id);
    const evidence = async (fact: string) => (await db.query<Json>(
      "select product_document_id, page_number, evidence_text from public.product_fact_evidence where product_fact_id = $1 order by page_number, evidence_text", [fact])).rows;
    expect(await evidence(replacement)).toEqual(await evidence(id));
    expect(await events(replacement)).toEqual([{ action: "create_replacement", reviewer_id: REVIEWER, note: "寬限期應為 30 天", related_fact_id: id }]);
    expect(await events(id)).toEqual([{ action: "supersede", reviewer_id: REVIEWER, note: "寬限期應為 30 天", related_fact_id: replacement }]);
    const reread = await ok("product_fact_review_detail", { fact_id: id });
    expect(reread.history.superseded_by).toMatchObject({ id: replacement, review_status: "needs_review" });
  });

  it("can approve the replacement in the same action, and keeps an approved original's approver", async () => {
    const id = factId("income_start");
    await ok("product_fact_review_approve", { fact_id: id, reviewer_id: REVIEWER });
    const detail = await ok("product_fact_review_correct", { fact_id: id, reviewer_id: OTHER_REVIEWER, note: "第 2 個月結日",
      value_jsonb: { from_policy_monthiversary: 2 }, conditions_jsonb: {}, approve: true });
    expect(detail.fact).toMatchObject({ review_status: "approved", reviewed_by: OTHER_REVIEWER });
    const original = await row(id);
    expect([original.review_status, original.reviewed_by]).toEqual(["superseded", REVIEWER]);
    expect((await events(id)).map((e: Json) => [e.action, e.reviewer_id])).toEqual([["approve", REVIEWER], ["supersede", OTHER_REVIEWER]]);
    expect((await events(detail.fact.id)).map((e: Json) => e.action)).toEqual(["create_replacement", "approve"]);
  });

  it("refuses no-op, duplicate, invalid and out-of-state corrections", async () => {
    const original = await row(factId("income_start"));
    const base = { fact_id: original.id, reviewer_id: REVIEWER, note: "更正" };
    expect(await refusal("product_fact_review_correct", { ...base, value_jsonb: original.value_jsonb, conditions_jsonb: original.conditions_jsonb }))
      .toBe("product_fact_review:no_change");
    const [first, second] = synthetic.facts.filter((f) => f.fact_type === "premium_payment_term");
    expect(await refusal("product_fact_review_correct", { fact_id: first.id, reviewer_id: REVIEWER, note: "x",
      value_jsonb: second.value_jsonb, conditions_jsonb: second.conditions_jsonb })).toBe("product_fact_review:duplicate_fact");
    expect(await refusal("product_fact_review_correct", { ...base, value_jsonb: { a: 1 }, conditions_jsonb: { aspect: "cap" } }))
      .toBe("product_fact_review:invalid_request");
    expect(await refusal("product_fact_review_correct", { ...base, value_jsonb: {}, conditions_jsonb: {} })).toBe("product_fact_review:invalid_request");
    expect(await refusal("product_fact_review_correct", { ...base, note: "", value_jsonb: { a: 1 }, conditions_jsonb: {} })).toBe("product_fact_review:note_required");
    expect(await refusal("product_fact_review_correct", { ...base, value_jsonb: { a: 1 }, conditions_jsonb: {}, fact_aspect: "Bad Aspect" }))
      .toBe("product_fact_review:invalid_request");
    await ok("product_fact_review_reject", { fact_id: original.id, reviewer_id: REVIEWER, note: "x" });
    expect(await refusal("product_fact_review_correct", { ...base, value_jsonb: { a: 1 }, conditions_jsonb: {} })).toBe("product_fact_review:invalid_state");
    const { rows } = await db.query<{ n: number }>("select count(*)::int as n from public.product_facts");
    expect(rows[0].n).toBe(synthetic.facts.length);
  });

  it("rolls the whole correction back when any step fails", async () => {
    const id = factId("grace_period");
    await db.exec(`
      create function test_fail_supersede() returns trigger language plpgsql as $$
      begin
        if new.action = 'supersede' then raise exception 'synthetic audit failure'; end if;
        return new;
      end $$;
      create trigger test_fail_supersede before insert on public.product_fact_review_events for each row execute function test_fail_supersede();`);
    expect(await refusal("product_fact_review_correct", { fact_id: id, reviewer_id: REVIEWER, note: "x",
      value_jsonb: { value: 30, unit: "days" }, conditions_jsonb: {} })).toContain("synthetic audit failure");
    expect((await row(id)).review_status).toBe("needs_review");
    const { rows } = await db.query<{ facts: number; events: number }>(
      "select (select count(*)::int from public.product_facts) as facts, (select count(*)::int from public.product_fact_review_events) as events");
    expect(rows[0]).toEqual({ facts: synthetic.facts.length, events: 0 });
  });

  it("rolls an approval back when its audit event cannot be written", async () => {
    const id = factId("income_start");
    await db.exec(`
      create function test_fail_event() returns trigger language plpgsql as $$
      begin raise exception 'synthetic audit failure'; end $$;
      create trigger test_fail_event before insert on public.product_fact_review_events for each row execute function test_fail_event();`);
    expect(await refusal("product_fact_review_approve", { fact_id: id, reviewer_id: REVIEWER })).toContain("synthetic audit failure");
    expect((await row(id)).review_status).toBe("needs_review");
  });
});

describe("queue and detail", () => {
  it("defaults to needs_review and returns only the requested status", async () => {
    await ok("product_fact_review_approve", { fact_id: factId("income_start"), reviewer_id: REVIEWER });
    const pending = await ok("product_fact_review_queue", { limit: 200 });
    expect(pending.total).toBe(synthetic.facts.length - 1);
    expect(pending.items.every((i: Json) => i.review_status === "needs_review")).toBe(true);
    const approved = await ok("product_fact_review_queue", { review_status: "approved" });
    expect(approved.items.map((i: Json) => i.id)).toEqual([factId("income_start")]);
    expect((await ok("product_fact_review_queue", { review_status: "all", limit: 200 })).total).toBe(synthetic.facts.length);
  });

  it("filters by product, category, fact type, confidence and policy confirmation", async () => {
    const saver = await ok("product_fact_review_queue", { product_slug: "synthetic-saver", limit: 200 });
    expect(saver.items.every((i: Json) => i.product_slug === "synthetic-saver")).toBe(true);
    expect(saver.total).toBe(synthetic.facts.filter((f) => f.product_slug === "synthetic-saver").length);
    const income = await ok("product_fact_review_queue", { category: "income", limit: 200 });
    expect(new Set(income.items.map((i: Json) => i.category))).toEqual(new Set(["income"]));
    const entry = await ok("product_fact_review_queue", { fact_type: "entry_age" });
    expect(entry.total).toBe(4);
    const low = await ok("product_fact_review_queue", { confidence: "low" });
    expect(low.items.every((i: Json) => i.confidence === "low")).toBe(true);
    const policy = await ok("product_fact_review_queue", { requires_policy_confirmation: true, limit: 200 });
    expect(policy.items.length).toBeGreaterThan(0);
    expect(policy.items.every((i: Json) => i.requires_policy_confirmation && i.policy_confirmation_pending)).toBe(true);
    expect(await refusal("product_fact_review_queue", { confidence: "certain" })).toBe("product_fact_review:invalid_request");
    expect(await refusal("product_fact_review_queue", { sql: "drop table" })).toBe("product_fact_review:invalid_request");
  });

  it("orders hard filters first, then low, medium, high confidence, then product and fact type", async () => {
    const queue = await ok("product_fact_review_queue", { limit: 200 });
    const confidence: Record<string, number> = { low: 0, medium: 1, high: 2 };
    const compare = (a: Json, b: Json) =>
      Number(b.recommendation_use === "hard_filter") - Number(a.recommendation_use === "hard_filter")
      || confidence[a.confidence] - confidence[b.confidence]
      || (a.product_slug < b.product_slug ? -1 : a.product_slug > b.product_slug ? 1 : 0)
      || (a.fact_type < b.fact_type ? -1 : a.fact_type > b.fact_type ? 1 : 0)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    expect(queue.items.map((i: Json) => i.id)).toEqual([...queue.items].sort(compare).map((i: Json) => i.id));
    expect(queue.items[0].recommendation_use).toBe("hard_filter");
    const again = await ok("product_fact_review_queue", { limit: 200 });
    expect(again.items.map((i: Json) => i.id)).toEqual(queue.items.map((i: Json) => i.id));
    const page = await ok("product_fact_review_queue", { limit: 5, offset: 5 });
    expect(page.items.map((i: Json) => i.id)).toEqual(queue.items.slice(5, 10).map((i: Json) => i.id));
  });

  it("Hard Filter Review is driven by the vocabulary table, not a fixed list", async () => {
    const { rows } = await db.query<{ fact_type: string }>("select fact_type from public.product_fact_types where recommendation_use = 'hard_filter'");
    const hard = new Set(rows.map((r) => r.fact_type));
    const queue = await ok("product_fact_review_queue", { mode: "hard_filter", limit: 200 });
    expect(queue.total).toBe(synthetic.facts.filter((f) => hard.has(f.fact_type)).length);
    expect(queue.items.every((i: Json) => hard.has(i.fact_type) && i.review_status === "needs_review")).toBe(true);
    // Change the vocabulary (test database only): the queue follows it.
    await db.query("update public.product_fact_types set recommendation_use = 'hard_filter' where fact_type = 'grace_period'");
    const after = await ok("product_fact_review_queue", { mode: "hard_filter", limit: 200 });
    expect(after.items.some((i: Json) => i.fact_type === "grace_period")).toBe(true);
    expect(await refusal("product_fact_review_queue", { mode: "hard_filter", review_status: "approved" })).toBe("product_fact_review:invalid_request");
  });

  it("returns evidence with document and page, and the policy-confirmation flag", async () => {
    const detail = await ok("product_fact_review_detail", { fact_id: factId("grace_period") });
    expect(detail.evidence.map((e: Json) => [e.document_filename, e.page_number])).toEqual([
      ["synthetic-protector.pdf", 7], ["synthetic-protector.pdf", 7], ["synthetic-protector.pdf", 8], ["synthetic-protector.pdf", 9],
    ]);
    expect(detail.evidence[0]).not.toHaveProperty("storage_path");
    expect(detail.metadata).toMatchObject({ requires_policy_confirmation: false, policy_confirmation_pending: false });
    const policy = await ok("product_fact_review_detail", { fact_id: factId("death_benefit") });
    expect(policy.metadata).toMatchObject({ recommendation_use: "policy_confirmation_required", requires_policy_confirmation: true,
      policy_confirmation_pending: true, recommendation_gate: "blocked" });
    expect(policy.fact.source_authority).toBe("product_summary");
  });
});

describe.each([true, false])("access with Supabase default grants = %s", (defaultGrants) => {
  beforeEach(async () => {
    db = await createDatabase(defaultGrants, { withSeed: false });
  }, 60_000);

  const FUNCTIONS = ["product_fact_review_queue", "product_fact_review_detail", "product_fact_review_approve",
    "product_fact_review_reject", "product_fact_review_correct"];

  it.each(["anon", "authenticated"])("%s cannot call any review function or read the audit log", async (role) => {
    for (const fn of FUNCTIONS) {
      expect(await asRole(db, role, `select public.${fn}('{}'::jsonb)`), fn).toBe("42501");
    }
    expect(await asRole(db, role, "select * from public.product_fact_review_events")).toBe("42501");
    expect(await asRole(db, role, "select * from public.product_facts")).toBe("42501");
  });

  it("service_role can append to the audit log but never change or truncate it", async () => {
    expect(await asRole(db, "service_role", "select count(*) from public.product_fact_review_events")).not.toBe("42501");
    for (const statement of ["update public.product_fact_review_events set note = 'x'", "delete from public.product_fact_review_events",
      "truncate public.product_fact_review_events"]) {
      expect(await asRole(db, "service_role", statement), statement).toBe("42501");
    }
  });

  it("the audit log is append-only even for the table owner", async () => {
    const { rows } = await db.query<{ tgname: string }>(
      "select tgname from pg_trigger where tgrelid = 'public.product_fact_review_events'::regclass and not tgisinternal");
    // append-only, plus the #46 check that an event matches a review change made in the same transaction
    expect(rows.map((r) => r.tgname).sort()).toEqual(["product_fact_review_events_append_only", "product_fact_review_events_match_fact"]);
  });
});
