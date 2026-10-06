// Product Facts writer (#32) in PGlite: public.product_facts_plan_import / _apply_import with the batch the
// Python CLI builds (tests/fixtures/product-facts/writer-batch.json, from tests/product_facts_synthetic.py via
// write_facts.build_payload). The real 362-fact batch is used when the local, gitignored staging file exists.
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asRole, createDatabase } from "./testDatabase.ts";
import { type RecordsDocument, importCatalog, loadVocabulary, readJson, readSyntheticRecords } from "./productFactsLoader.ts";
import { decide } from "./reviewPath.ts";

type BatchEvidence = { document: { product_slug: string; source_url: string; sha256: string }; page_number: number;
  source_section: string | null; evidence_text: string; extraction_metadata: Record<string, unknown> };
type BatchFact = Record<string, unknown> & { id: string; product_slug: string; fact_type: string;
  value_jsonb: Record<string, unknown>; conditions_jsonb: Record<string, unknown>; evidence: BatchEvidence[] };
type Batch = { schema_version: number; insurer_slug: string; facts: BatchFact[] };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Plan = Record<string, any>;

const synthetic = { records: readSyntheticRecords(), batch: readJson<Batch>("tests/fixtures/product-facts/writer-batch.json") };
const REVIEWER = "00000000-0000-4000-8000-000000000003";
const FACT_TABLES = ["product_facts", "product_fact_evidence"];

async function setup(records: RecordsDocument): Promise<PGlite> {
  const db = await createDatabase(false, { withSeed: false });
  await loadVocabulary(db);
  await importCatalog(db, records.catalog_batch);
  return db;
}

function rpc(db: PGlite, fn: "plan" | "apply", batch: Batch, role = "service_role"): Promise<Plan | string> {
  return asRole<Array<{ r: Plan }>>(db, role, `select public.product_facts_${fn}_import($1::jsonb) as r`, [JSON.stringify(batch)])
    .then((result) => (typeof result === "string" ? result : result[0].r));
}
const plan = async (db: PGlite, batch: Batch) => (await rpc(db, "plan", batch)) as Plan;

async function counts(db: PGlite) {
  const { rows } = await db.query<Record<string, number>>(
    `select (select count(*)::int from public.product_facts) as facts,
            (select count(*)::int from public.product_fact_evidence) as evidence,
            (select count(*)::int from public.products) as products,
            (select count(*)::int from public.product_documents) as documents,
            (select count(*)::int from public.product_fact_types) as fact_types`,
  );
  return rows[0];
}

const clone = () => structuredClone(synthetic.batch);
const evidenceTotal = (batch: Batch) => batch.facts.reduce((n, f) => n + f.evidence.length, 0);
const blockers = (result: Plan) => (result.blockers as Array<{ blocker: string; detail: string | null }>).map((b) => b.blocker);

describe("writer on the synthetic batch", () => {
  let db: PGlite;
  beforeEach(async () => {
    db = await setup(synthetic.records);
  }, 60_000);

  it("plans every fact and evidence row as create, resolves every reference, and writes nothing", async () => {
    const before = await counts(db);
    const result = await plan(db, synthetic.batch);
    expect(result.blockers).toEqual([]);
    expect(result.facts).toMatchObject({ create: synthetic.batch.facts.length, exists: 0 });
    expect(result.evidence).toEqual({ create: evidenceTotal(synthetic.batch), exists: 0 });
    expect([result.products_resolved, result.versions_resolved, result.documents_resolved]).toEqual([2, 2, 2]);
    expect(await counts(db)).toEqual(before);
  });

  it("applies in one call; a second identical plan and apply change nothing", async () => {
    const applied = await rpc(db, "apply", synthetic.batch) as Plan;
    expect([applied.applied, applied.facts.create, applied.evidence.create]).toEqual([true, 28, 31]);
    const after = await counts(db);
    expect([after.facts, after.evidence]).toEqual([28, 31]);
    const again = await plan(db, synthetic.batch);
    expect([again.facts.create, again.facts.exists, again.evidence.create, again.evidence.exists, again.blockers]).toEqual([0, 28, 0, 31, []]);
    await rpc(db, "apply", synthetic.batch);
    expect(await counts(db)).toEqual(after);
  });

  it("writes needs_review facts with no reviewer, note or supersedes link, and touches no other table", async () => {
    const before = await counts(db);
    await rpc(db, "apply", synthetic.batch);
    const { rows } = await db.query<{ n: number }>(
      `select count(*)::int as n from public.product_facts where review_status <> 'needs_review' or reviewed_by is not null
       or reviewed_at is not null or review_note is not null or supersedes_fact_id is not null`,
    );
    expect(rows[0].n).toBe(0);
    const after = await counts(db);
    expect([after.products, after.documents, after.fact_types]).toEqual([before.products, before.documents, before.fact_types]);
  });

  it("keeps a human decision: an approved fact stays approved after re-import", async () => {
    await rpc(db, "apply", synthetic.batch);
    const id = synthetic.batch.facts[0].id;
    await db.transaction((tx) => decide(tx, "update public.product_facts set review_status = 'approved', reviewed_by = $2, reviewed_at = now() where id = $1",
      [id, REVIEWER], id, "approved", REVIEWER, null));
    const before = (await db.query("select review_status, reviewed_by, reviewed_at, updated_at from public.product_facts where id = $1", [id])).rows;
    const again = await plan(db, synthetic.batch);
    expect(again.facts.exists_by_review_status).toEqual({ approved: 1, needs_review: 27 });
    await rpc(db, "apply", synthetic.batch);
    expect((await db.query("select review_status, reviewed_by, reviewed_at, updated_at from public.product_facts where id = $1", [id])).rows).toEqual(before);
  });

  it("a semantic change is a new needs_review fact; the old one is untouched and nothing is superseded", async () => {
    await rpc(db, "apply", synthetic.batch);
    const changed = clone();
    const fact = changed.facts.find((f) => f.fact_type === "income_start")!;
    const oldId = fact.id;
    fact.id = randomUUID();
    fact.value_jsonb = { from_policy_monthiversary: 2 };
    const result = await plan(db, changed);
    expect([result.facts.create, result.facts.exists, result.evidence.create]).toEqual([1, 27, 1]);
    await rpc(db, "apply", changed);
    const { rows } = await db.query<{ id: string; value_jsonb: object; review_status: string; supersedes_fact_id: string | null }>(
      "select id, value_jsonb, review_status, supersedes_fact_id from public.product_facts where fact_type = 'income_start' order by value_jsonb::text",
    );
    expect(rows).toEqual([
      { id: oldId, value_jsonb: { from_policy_monthiversary: 1 }, review_status: "needs_review", supersedes_fact_id: null },
      { id: fact.id, value_jsonb: { from_policy_monthiversary: 2 }, review_status: "needs_review", supersedes_fact_id: null },
    ]);
  });

  it("keeps conflicts, aspects and same-page fragments as separate rows", async () => {
    await rpc(db, "apply", synthetic.batch);
    const conflicts = (await db.query<{ fact_type: string }>(
      `select fact_type from public.product_facts group by product_version_id, fact_type, fact_aspect, conditions_jsonb
       having count(*) > 1 order by 1`,
    )).rows.map((r) => r.fact_type);
    expect(conflicts).toEqual(["death_benefit", "premium_payment_term"]);
    const aspects = (await db.query<{ fact_aspect: string }>(
      "select fact_aspect from public.product_facts where fact_type = 'multiple_claims' order by 1",
    )).rows.map((r) => r.fact_aspect);
    expect(aspects).toEqual(["per_claim", "total"]);
    const pageSeven = (await db.query<{ n: number }>(
      `select count(*)::int as n from public.product_fact_evidence e join public.product_facts f on f.id = e.product_fact_id
       where f.fact_type = 'grace_period' and e.page_number = 7`,
    )).rows[0].n;
    expect(pageSeven).toBe(2);
  });

  it("adds only the missing evidence of an existing fact", async () => {
    const partial = clone();
    const grace = partial.facts.find((f) => f.fact_type === "grace_period")!;
    const full = grace.evidence;
    grace.evidence = full.slice(0, 1);
    await rpc(db, "apply", partial);
    grace.evidence = full;
    const result = await plan(db, partial);
    expect([result.facts.create, result.evidence.create, result.evidence.exists]).toEqual([0, full.length - 1, evidenceTotal(partial) - (full.length - 1)]);
    await rpc(db, "apply", partial);
    expect((await counts(db)).evidence).toBe(31);
  });

  it("treats JSON key order as the same fact but array order as meaningful", async () => {
    await rpc(db, "apply", synthetic.batch);
    const reordered = clone();
    const reverse = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).reverse());
    for (const fact of reordered.facts) {
      fact.value_jsonb = reverse(fact.value_jsonb);
      fact.conditions_jsonb = reverse(fact.conditions_jsonb);
    }
    const result = await plan(db, reordered);
    expect([result.facts.create, result.facts.exists]).toEqual([0, 28]);
    const { rows } = await db.query<Record<string, boolean>>(
      `select public.product_fact_fingerprint('t', 'c', null, '{"a": 1, "b": 2}', '{}') = public.product_fact_fingerprint('t', 'c', null, '{"b": 2, "a": 1}', '{}') as key_order,
              public.product_fact_fingerprint('t', 'c', null, '{"o": [1, 2]}', '{}') = public.product_fact_fingerprint('t', 'c', null, '{"o": [2, 1]}', '{}') as array_order,
              public.product_fact_fingerprint('t', 'c', null, '{"a": 1}', '{}') = public.product_fact_fingerprint('t', 'c', 'cap', '{"a": 1}', '{}') as aspect,
              public.product_fact_fingerprint('t', 'c', null, '{"a": 1}', '{}') = public.product_fact_fingerprint('t', 'c', null, '{"a": 1}', '{"plan_option": "甲"}') as conditions`,
    );
    expect(rows[0]).toEqual({ key_order: true, array_order: false, aspect: false, conditions: false });
  });

  it("never trusts a caller's fingerprint", async () => {
    await rpc(db, "apply", synthetic.batch);
    const { rows } = await db.query<{ ok: boolean }>(
      `select bool_and(semantic_fingerprint = public.product_fact_fingerprint(fact_type, category, fact_aspect, value_jsonb, conditions_jsonb)) as ok
       from public.product_facts`,
    );
    expect(rows[0].ok).toBe(true);
    await db.query("update public.product_facts set semantic_fingerprint = 'forged' where id = $1", [synthetic.batch.facts[0].id]);
    const { rows: after } = await db.query<{ f: string }>("select semantic_fingerprint as f from public.product_facts where id = $1", [synthetic.batch.facts[0].id]);
    expect(after[0].f).not.toBe("forged");
  });

  describe("blockers stop the whole batch", () => {
    const cases: Array<[string, (batch: Batch) => void, string]> = [
      ["unresolved product", (b) => { b.facts[3].product_slug = "no-such-product"; }, "unresolved_product"],
      ["unresolved version", (b) => { b.facts[3].version_label = "MKTPP000C (01/2000)"; }, "unresolved_version"],
      ["unresolved document", (b) => { b.facts[3].evidence[0].document.source_url = "https://www.manulife.com.hk/missing.pdf"; }, "unresolved_document"],
      ["document with another file hash", (b) => { b.facts[3].evidence[0].document.sha256 = "f".repeat(64); }, "unresolved_document"],
      ["document of another product", (b) => { b.facts[3].evidence[0].document = structuredClone(b.facts.find((f) => f.product_slug !== b.facts[3].product_slug)!.evidence[0].document); }, "document_product_mismatch"],
      ["unknown fact type", (b) => { b.facts[3].fact_type = "premium_estimate"; }, "unknown_fact_type"],
      ["inactive condition key", (b) => { b.facts[3].conditions_jsonb = { ...b.facts[3].conditions_jsonb, aspect: "cap" }; }, "invalid_condition_key"],
      ["unknown condition key", (b) => { b.facts[3].conditions_jsonb = { made_up: "x" }; }, "invalid_condition_key"],
      ["approved request", (b) => { b.facts[3].review_status = "approved"; }, "invalid_review_state"],
      ["reviewer supplied", (b) => { b.facts[3].reviewed_by = REVIEWER; }, "invalid_review_state"],
      ["supersedes supplied", (b) => { b.facts[3].supersedes_fact_id = b.facts[4].id; }, "invalid_review_state"],
      ["authority above the evidence", (b) => { b.facts[3].source_authority = "contractual"; }, "authority_mismatch"],
      ["invalid evidence page", (b) => { b.facts[3].evidence[0].page_number = 0; }, "invalid_evidence"],
      ["repeated evidence fragment", (b) => { b.facts[3].evidence.push(structuredClone(b.facts[3].evidence[0])); }, "invalid_evidence"],
      ["no evidence", (b) => { b.facts[3].evidence = []; }, "no_evidence"],
      ["the same fact twice", (b) => { b.facts.push({ ...structuredClone(b.facts[3]), id: randomUUID() }); }, "duplicate_fact_in_batch"],
      ["invalid shape", (b) => { b.facts[3].value_shape = "blob"; }, "invalid_fact"],
    ];

    it.each(cases)("%s", async (_name, mutate, expected) => {
      const batch = clone();
      mutate(batch);
      const result = await plan(db, batch);
      expect(blockers(result)).toContain(expected);
      expect(await rpc(db, "apply", batch)).toBe("P0001");
      expect((await counts(db)).facts).toBe(0);
    });

    it("an id reused for a different fact", async () => {
      await rpc(db, "apply", synthetic.batch);
      const batch = clone();
      batch.facts[3].value_jsonb = { ...batch.facts[3].value_jsonb, changed: true };
      expect(blockers(await plan(db, batch))).toEqual(["fact_id_conflict"]);
    });

    it("an unknown insurer", async () => {
      const batch = clone();
      batch.insurer_slug = "someone-else";
      expect(blockers(await plan(db, batch))).toEqual(["unresolved_insurer"]);
    });
  });

  describe("rollback", () => {
    it("an evidence failure on the last row rolls back every fact and evidence row", async () => {
      const last = synthetic.batch.facts.at(-1)!;
      await db.exec(`
        create function test_fail_evidence() returns trigger language plpgsql as $$
        begin
          if new.product_fact_id = '${last.id}' then raise exception 'synthetic evidence failure'; end if;
          return new;
        end $$;
        create trigger test_fail_evidence before insert on public.product_fact_evidence for each row execute function test_fail_evidence();`);
      expect(typeof (await rpc(db, "apply", synthetic.batch))).toBe("string");
      expect(await counts(db)).toMatchObject({ facts: 0, evidence: 0 });
    });

    it("a failure inserting the final fact rolls back the whole batch", async () => {
      const last = synthetic.batch.facts.at(-1)!;
      await db.exec(`
        create function test_fail_fact() returns trigger language plpgsql as $$
        begin
          if new.id = '${last.id}' then raise exception 'synthetic fact failure'; end if;
          return new;
        end $$;
        create trigger test_fail_fact before insert on public.product_facts for each row execute function test_fail_fact();`);
      expect(typeof (await rpc(db, "apply", synthetic.batch))).toBe("string");
      expect(await counts(db)).toMatchObject({ facts: 0, evidence: 0 });
    });
  });
});

describe.each([true, false])("writer function access with Supabase default grants = %s", (defaultGrants) => {
  let db: PGlite;
  beforeAll(async () => {
    db = await createDatabase(defaultGrants, { withSeed: false });
  }, 60_000);

  it.each(["anon", "authenticated"])("%s cannot plan, apply or resolve", async (role) => {
    for (const fn of ["plan", "apply", "resolve"]) {
      expect(await asRole(db, role, `select public.product_facts_${fn}_import('{}'::jsonb)`), fn).toBe("42501");
    }
    expect(await asRole(db, role, "select public.product_fact_fingerprint('t', 'c', null, '{}', '{}')")).toBe("42501");
  });

  it("service_role can plan but still cannot truncate", async () => {
    const result = await asRole<Array<{ r: Plan }>>(db, "service_role",
      "select public.product_facts_plan_import('{\"schema_version\": 1, \"insurer_slug\": \"nobody\", \"facts\": []}'::jsonb) as r");
    expect(typeof result).not.toBe("string");
    for (const table of FACT_TABLES) {
      expect(await asRole(db, "service_role", `truncate public.${table}`), table).toBe("42501");
    }
  });

  it("only service_role can execute the writer functions", async () => {
    const { rows } = await db.query<{ proname: string; pub: boolean; svc: boolean; definer: boolean }>(
      `select p.proname, has_function_privilege('public', p.oid, 'execute') as pub,
              has_function_privilege('service_role', p.oid, 'execute') as svc, p.prosecdef as definer
       from pg_proc p where p.pronamespace = 'public'::regnamespace
         and p.proname in ('product_facts_plan_import', 'product_facts_apply_import', 'product_facts_resolve_import',
                           'product_facts_summarise_import', 'product_fact_fingerprint', 'product_facts_import_blocker')`,
    );
    expect(rows).toHaveLength(6);
    expect(rows.every((r) => !r.pub && r.svc && !r.definer)).toBe(true);
  });
});

const STAGING_RECORDS = "data/staging/product-facts/db-records.json";
const STAGING_BATCH = "data/staging/product-facts/writer-batch.json";
const staging = existsSync(new URL(`../../${STAGING_RECORDS}`, import.meta.url)) && existsSync(new URL(`../../${STAGING_BATCH}`, import.meta.url));

describe.skipIf(!staging)("writer on the real staging batch (local only)", () => {
  let db: PGlite;
  let batch: Batch;
  beforeAll(async () => {
    batch = readJson<Batch>(STAGING_BATCH);
    db = await setup(readJson<RecordsDocument>(STAGING_RECORDS));
  }, 120_000);

  it("plans, applies and re-plans the full dataset", async () => {
    const first = await plan(db, batch);
    console.info(`staging writer plan: ${JSON.stringify({ facts: first.facts, evidence: first.evidence, products: first.products_resolved, versions: first.versions_resolved, documents: first.documents_resolved, blockers: first.blockers.length })}`);
    expect(first.blockers).toEqual([]);
    expect([first.products_resolved, first.versions_resolved, first.documents_resolved]).toEqual([7, 7, 7]);
    expect([first.facts.create, first.evidence.create]).toEqual([batch.facts.length, evidenceTotal(batch)]);
    expect((await counts(db)).facts).toBe(0);
    await rpc(db, "apply", batch);
    const after = await counts(db);
    expect([after.facts, after.evidence]).toEqual([batch.facts.length, evidenceTotal(batch)]);
    const again = await plan(db, batch);
    expect([again.facts.create, again.facts.exists, again.evidence.create, again.evidence.exists]).toEqual([0, batch.facts.length, 0, evidenceTotal(batch)]);
    await rpc(db, "apply", batch);
    expect(await counts(db)).toEqual(after);
    const { rows } = await db.query<{ status: string; authority: string; n: number }>(
      "select review_status as status, source_authority as authority, count(*)::int as n from public.product_facts group by 1, 2",
    );
    expect(rows).toEqual([{ status: "needs_review", authority: "product_summary", n: batch.facts.length }]);
    console.info(`staging writer apply: ${after.facts} facts, ${after.evidence} evidence rows`);
  });
});
