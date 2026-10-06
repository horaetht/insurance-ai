// Review decisions are always audited (#46), PGlite only, synthetic data. No Supabase project is touched.
// A review_status change (or a replacement insert) needs exactly one matching review event in the same transaction,
// and a review event needs the matching change; a lone UPDATE or INSERT through the Data API is refused at commit.
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "./testDatabase.ts";
import { asServiceRole, importCatalog, loadRecords, readSyntheticRecords } from "./productFactsLoader.ts";

const REVIEWER = "00000000-0000-4000-8000-0000000000a1";
const OTHER = "00000000-0000-4000-8000-0000000000b2";
const synthetic = readSyntheticRecords();
const SLUG = "synthetic-protector";
const POLICY_URL = "https://www.manulife.com.hk/synthetic/a0-policy-provision.pdf";
const factOf = (type: string, index = 0) => synthetic.facts.filter((f) => f.product_slug === SLUG && f.fact_type === type)[index].id;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
let db: PGlite;

/** Statements run as service_role in ONE transaction (one Data API request is one of these); SQLSTATE on failure. */
async function asService(...statements: Array<[string, unknown[]?]>): Promise<Json[] | string> {
  try {
    return await asServiceRole(db, async (tx) => {
      const results: Json[] = [];
      for (const [sql, params] of statements) results.push((await tx.query<Json>(sql, params ?? [])).rows);
      return results;
    });
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
}
const rpc = (fn: string, request: Record<string, unknown>) => asService([`select public.${fn}($1::jsonb) as r`, [JSON.stringify(request)]]);
const ok = async (fn: string, request: Record<string, unknown>) => {
  const result = await rpc(fn, request);
  if (typeof result === "string") throw new Error(`${fn} failed: ${result}`);
  return result[0][0].r;
};
const fact = async (id: string) =>
  (await db.query<Json>("select review_status, reviewed_by, reviewed_at, review_note, source_authority, supersedes_fact_id from public.product_facts where id = $1", [id])).rows[0];
const events = async (id?: string) =>
  (await db.query<Json>(
    `select product_fact_id, action, reviewer_id, note, related_fact_id from public.product_fact_review_events
     ${id ? "where product_fact_id = $1" : ""} order by seq`, id ? [id] : [])).rows;
const snapshot = async () => ({
  facts: (await db.query("select id, review_status, reviewed_by, reviewed_at, review_note, source_authority from public.product_facts order by id")).rows,
  events: (await db.query("select * from public.product_fact_review_events order by seq")).rows,
  count: (await db.query("select count(*)::int as n from public.product_facts")).rows,
});
const approveSql = "update public.product_facts set review_status = 'approved', reviewed_by = $2, reviewed_at = now() where id = $1";
const rejectSql = "update public.product_facts set review_status = 'rejected', reviewed_by = $2, reviewed_at = now(), review_note = 'x' where id = $1";
const eventSql = "insert into public.product_fact_review_events (product_fact_id, action, reviewer_id, note, related_fact_id) values ($1, $2, $3, $4, $5)";

beforeEach(async () => {
  db = await createDatabase(true);
  await loadRecords(db, synthetic);
}, 60_000);

describe("a direct service_role write cannot make or fake a review decision", () => {
  it("1. needs_review → approved by UPDATE is refused; nothing changes", async () => {
    const id = factOf("grace_period");
    const before = await snapshot();
    expect(await asService([approveSql, [id, REVIEWER]])).toBe("23514");
    expect(await snapshot()).toEqual(before);
  });

  it("2. needs_review → rejected by UPDATE is refused; nothing changes", async () => {
    const id = factOf("grace_period");
    const before = await snapshot();
    expect(await asService([rejectSql, [id, REVIEWER]])).toBe("23514");
    expect(await snapshot()).toEqual(before);
  });

  it("3. approved → superseded, needs_review → superseded and a replacement insert are refused without their events", async () => {
    const approved = factOf("grace_period");
    await ok("product_fact_review_approve", { fact_id: approved, reviewer_id: REVIEWER });
    const before = await snapshot();
    // approved → superseded, even with a real replacement inserted in the same request
    expect(await asService(["update public.product_facts set review_status = 'superseded' where id = $1", [approved]])).toBe("23514");
    expect(await asService(
      [`insert into public.product_facts (id, product_version_id, fact_type, category, fact_aspect, value_jsonb, conditions_jsonb, value_shape,
          confidence, extraction_method, source_authority, supersedes_fact_id)
        select $2, product_version_id, fact_type, category, fact_aspect, '{"days": 99}', conditions_jsonb, value_shape, 'high', 'manual',
          source_authority, id from public.product_facts where id = $1`, [approved, randomUUID()]],
      [`insert into public.product_fact_evidence (product_fact_id, product_document_id, page_number, evidence_text)
        select f.id, e.product_document_id, e.page_number, e.evidence_text from public.product_facts f
        join public.product_fact_evidence e on e.product_fact_id = f.supersedes_fact_id where f.supersedes_fact_id = $1`, [approved]],
      ["update public.product_facts set review_status = 'superseded' where id = $1", [approved]],
    )).toBe("23514");
    // needs_review → superseded with a note (the #31 note-only path): no review event exists for it
    const open = factOf("covered_condition_count");
    expect(await asService(["update public.product_facts set review_status = 'superseded', reviewed_by = $2, reviewed_at = now(), review_note = 'dup' where id = $1",
      [open, REVIEWER]])).toBe("23514");
    expect(await snapshot()).toEqual(before);
  });

  it("an event alone is refused: no approve / reject / supersede record without the change it describes", async () => {
    const open = factOf("grace_period");
    const approved = factOf("covered_condition_count");
    await ok("product_fact_review_approve", { fact_id: approved, reviewer_id: REVIEWER });
    const before = await snapshot();
    expect(await asService([eventSql, [open, "approve", REVIEWER, null, null]])).toBe("23514");
    expect(await asService([eventSql, [open, "reject", REVIEWER, "x", null]])).toBe("23514");
    // a second 'approve' record for a fact approved in an earlier transaction
    expect(await asService([eventSql, [approved, "approve", REVIEWER, null, null]])).toBe("23514");
    expect(await asService([eventSql, [approved, "supersede", REVIEWER, "x", open]])).toBe("23514");
    expect(await snapshot()).toEqual(before);
  });

  it("a change with a mismatched or duplicated event is refused as a whole", async () => {
    const id = factOf("grace_period");
    const before = await snapshot();
    // wrong reviewer on the event
    expect(await asService([approveSql, [id, REVIEWER]], [eventSql, [id, "approve", OTHER, null, null]])).toBe("23514");
    // wrong action
    expect(await asService([approveSql, [id, REVIEWER]], [eventSql, [id, "reject", REVIEWER, "x", null]])).toBe("23514");
    // two events for one decision
    expect(await asService([approveSql, [id, REVIEWER]], [eventSql, [id, "approve", REVIEWER, null, null]],
      [eventSql, [id, "approve", REVIEWER, null, null]])).toBe("23514");
    expect(await snapshot()).toEqual(before);
  });

  it("fails closed inside a subtransaction (savepoint), where the change carries a subtransaction id", async () => {
    const id = factOf("grace_period");
    const before = await snapshot();
    expect(await asService(["savepoint s"], ["select public.product_fact_review_approve($1::jsonb)",
      [JSON.stringify({ fact_id: id, reviewer_id: REVIEWER })]], ["release savepoint s"])).toBe("23514");
    expect(await snapshot()).toEqual(before);
  });
});

describe("the review functions still work and write exactly one event per decision", () => {
  it("4. approve: approved with reviewer, time and note, exactly one 'approve' event", async () => {
    const id = factOf("grace_period");
    await ok("product_fact_review_approve", { fact_id: id, reviewer_id: REVIEWER, note: "核對冊子" });
    expect(await fact(id)).toMatchObject({ review_status: "approved", reviewed_by: REVIEWER, review_note: "核對冊子" });
    expect(await events()).toEqual([{ product_fact_id: id, action: "approve", reviewer_id: REVIEWER, note: "核對冊子", related_fact_id: null }]);
  });

  it("5. reject: rejected with reviewer and note, exactly one 'reject' event", async () => {
    const id = factOf("grace_period");
    await ok("product_fact_review_reject", { fact_id: id, reviewer_id: REVIEWER, note: "數字讀錯" });
    expect(await fact(id)).toMatchObject({ review_status: "rejected", reviewed_by: REVIEWER, review_note: "數字讀錯" });
    expect(await events()).toEqual([{ product_fact_id: id, action: "reject", reviewer_id: REVIEWER, note: "數字讀錯", related_fact_id: null }]);
  });

  it("6. correct: replacement + supersession unchanged, for needs_review and approved originals, with and without approve", async () => {
    // needs_review original, replacement left for review
    const open = factOf("grace_period");
    const first = await ok("product_fact_review_correct", { fact_id: open, reviewer_id: REVIEWER, note: "更正日數",
      value_jsonb: { days: 60 }, conditions_jsonb: {} });
    const replacement = first.fact.id;
    expect(await fact(open)).toMatchObject({ review_status: "superseded", reviewed_by: REVIEWER, review_note: "更正日數" });
    expect(await fact(replacement)).toMatchObject({ review_status: "needs_review", reviewed_by: null, supersedes_fact_id: open });
    expect(await events()).toEqual([
      { product_fact_id: replacement, action: "create_replacement", reviewer_id: REVIEWER, note: "更正日數", related_fact_id: open },
      { product_fact_id: open, action: "supersede", reviewer_id: REVIEWER, note: "更正日數", related_fact_id: replacement },
    ]);
    // approved original (approver kept), replacement approved in the same action
    const approved = factOf("covered_condition_count");
    await ok("product_fact_review_approve", { fact_id: approved, reviewer_id: REVIEWER });
    const second = await ok("product_fact_review_correct", { fact_id: approved, reviewer_id: OTHER, note: "條款更正",
      value_jsonb: { days: 120 }, conditions_jsonb: {}, approve: true });
    const approvedReplacement = second.fact.id;
    expect(await fact(approved)).toMatchObject({ review_status: "superseded", reviewed_by: REVIEWER });
    expect(await fact(approvedReplacement)).toMatchObject({ review_status: "approved", reviewed_by: OTHER, supersedes_fact_id: approved });
    expect((await events(approved)).map((e: Json) => [e.action, e.reviewer_id])).toEqual([["approve", REVIEWER], ["supersede", OTHER]]);
    expect((await events(approvedReplacement)).map((e: Json) => [e.action, e.reviewer_id]))
      .toEqual([["create_replacement", OTHER], ["approve", OTHER]]);
    expect(await events()).toHaveLength(6);
  });

  it("7. rollback: a review function in a transaction that fails later leaves neither the decision nor its event", async () => {
    const id = factOf("grace_period");
    const before = await snapshot();
    expect(await asService(
      ["select public.product_fact_review_approve($1::jsonb)", [JSON.stringify({ fact_id: id, reviewer_id: REVIEWER })]],
      ["select 1 / 0"],
    )).toBe("22012");
    const corrected = factOf("covered_condition_count");
    expect(await asService(
      ["select public.product_fact_review_correct($1::jsonb)", [JSON.stringify({ fact_id: corrected, reviewer_id: REVIEWER, note: "x",
        value_jsonb: { days: 7 }, conditions_jsonb: {}, approve: true })]],
      ["select 1 / 0"],
    )).toBe("22012");
    expect(await snapshot()).toEqual(before);
  });
});

describe("unaffected workflows", () => {
  it("8. contractual confirmation still raises authority on needs_review and approved facts, with no review event", async () => {
    const batch = structuredClone(synthetic.catalog_batch) as { products: Array<{ slug: string; documents: unknown[] }> };
    batch.products.find((p) => p.slug === SLUG)!.documents.push({ document_type: "policy_provisions", title: null, language: "zh-HK",
      source_url: POLICY_URL, sha256: "a".repeat(64) });
    await importCatalog(db, batch);
    const document = (await db.query<Json>("select id from public.product_documents where source_url = $1", [POLICY_URL])).rows[0].id;
    const approved = factOf("covered_condition_count");
    await ok("product_fact_review_approve", { fact_id: approved, reviewer_id: REVIEWER });
    for (const [index, id] of [factOf("grace_period"), approved].entries()) {
      const expected = (await db.query<Json>(
        "select fact_type, category, fact_aspect, value_jsonb, conditions_jsonb from public.product_facts where id = $1", [id])).rows[0];
      const result = await ok("product_fact_confirm_contractual", { fact_id: id, product_document_id: document, actor_id: REVIEWER,
        expected, evidence: [{ page_number: 3 + index, evidence_text: `合成條款 ${index}` }] });
      expect(result).toMatchObject({ result: "confirmed", source_authority: "contractual" });
    }
    expect(await fact(factOf("grace_period"))).toMatchObject({ review_status: "needs_review", source_authority: "contractual" });
    expect(await fact(approved)).toMatchObject({ review_status: "approved", reviewed_by: REVIEWER, source_authority: "contractual" });
    expect((await events()).map((e: Json) => e.action)).toEqual(["approve"]); // only the approval above
    expect((await db.query<Json>("select count(*)::int as n from public.product_fact_authority_events")).rows[0].n).toBe(2);
  });
});

describe.each([true, false])("access with Supabase default grants = %s", (defaultGrants) => {
  it("the new trigger functions are callable by nobody; browser roles still have no table access", async () => {
    const fresh = await createDatabase(defaultGrants, { withSeed: false });
    const { rows } = await fresh.query<Json>(
      `select p.proname, r.rolname, has_function_privilege(r.rolname, p.oid, 'execute') as can
       from pg_proc p cross join (values ('anon'), ('authenticated'), ('service_role')) as r(rolname)
       where p.pronamespace = 'public'::regnamespace and p.proname in ('product_facts_review_audit', 'product_fact_review_events_match_fact')`);
    expect(rows).toHaveLength(6);
    expect(rows.filter((r: Json) => r.can)).toEqual([]);
    const tables = await fresh.query<Json>(
      `select c.relname, has_table_privilege('anon', c.oid, 'select,insert,update,delete') as anon,
              has_table_privilege('authenticated', c.oid, 'select,insert,update,delete') as authenticated
       from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname in ('product_facts', 'product_fact_review_events')`);
    expect(tables.rows.every((r: Json) => !r.anon && !r.authenticated)).toBe(true);
    await fresh.close();
  }, 60_000);
});
