// Policy provisions facts through the facts writer's database functions (#34.3), PGlite only. The batch is
// tests/fixtures/product-facts/policy-writer-batch.json: exactly what write_facts builds in policy mode for the
// synthetic REFINES + NEW_CONTRACTUAL_ONLY facts (tests/test_write_facts_policy.py checks that).
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "./testDatabase.ts";
import { asServiceRole, importCatalog, loadRecords, readJson, readSyntheticRecords } from "./productFactsLoader.ts";

type Payload = { facts: Array<{ id: string; source_authority: string; evidence: Array<{ document: Record<string, string> }> }> };
const fixture = readJson<{ catalog_batch: unknown; payload: Payload }>("tests/fixtures/product-facts/policy-writer-batch.json");
const payload = () => structuredClone(fixture.payload);

let db: PGlite;
const service = <T>(statement: string, params: unknown[] = []) => asServiceRole(db, async (tx) => (await tx.query<T>(statement, params)).rows);
const call = async (fn: "plan" | "apply", batch: unknown) =>
  (await service<{ r: Record<string, unknown> }>(`select public.product_facts_${fn}_import($1::jsonb) as r`, [JSON.stringify(batch)]))[0].r;
const snapshot = async () => (await service<{ facts: string; evidence: string }>(
  `select (select md5(string_agg(to_jsonb(f)::text, ',' order by id)) from public.product_facts f) as facts,
          (select md5(string_agg(to_jsonb(e)::text, ',' order by id)) from public.product_fact_evidence e) as evidence`))[0];
const count = async (table: string) => (await service<{ n: number }>(`select count(*)::int as n from public.${table}`))[0].n;

beforeEach(async () => {
  db = await createDatabase(true);
  await loadRecords(db, readSyntheticRecords());
  await importCatalog(db, fixture.catalog_batch);
}, 60_000);

describe("selected policy facts through product_facts_plan_import / _apply_import", () => {
  it("plans exactly the two selected facts and their evidence", async () => {
    const plan = await call("plan", payload());
    expect(plan).toMatchObject({ facts_in_batch: 2, products_resolved: 1, versions_resolved: 1, documents_resolved: 2,
      facts: { create: 2, exists: 0 }, evidence: { create: 4, exists: 0 }, blockers: [] });
  });

  it("creates contractual needs_review facts only; nothing else changes and nothing is related or reviewed", async () => {
    const before = await snapshot();
    const [facts, evidence] = [await count("product_facts"), await count("product_fact_evidence")];
    await call("apply", payload());
    const ids = fixture.payload.facts.map((f) => f.id);
    const rows = await service<{ id: string; source_authority: string; review_status: string; reviewed_by: string | null; supersedes_fact_id: string | null; types: string[] }>(
      `select f.id, f.source_authority, f.review_status, f.reviewed_by, f.supersedes_fact_id,
              array(select distinct d.document_type from public.product_fact_evidence e join public.product_documents d on d.id = e.product_document_id
                    where e.product_fact_id = f.id) as types
       from public.product_facts f where f.id = any($1) order by f.id`, [ids]);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({ source_authority: "contractual", review_status: "needs_review", reviewed_by: null, supersedes_fact_id: null, types: ["policy_provisions"] });
    }
    expect([await count("product_facts"), await count("product_fact_evidence")]).toEqual([facts + 2, evidence + 4]);
    expect([await count("product_fact_relations"), await count("product_fact_review_events"), await count("product_fact_authority_events")]).toEqual([0, 0, 0]);
    // every pre-existing fact and evidence row is untouched
    const after = await service<{ facts: string; evidence: string }>(
      `select (select md5(string_agg(to_jsonb(f)::text, ',' order by id)) from public.product_facts f where not f.id = any($1)) as facts,
              (select md5(string_agg(to_jsonb(e)::text, ',' order by id)) from public.product_fact_evidence e where not e.product_fact_id = any($1)) as evidence`, [ids]);
    expect(after[0]).toEqual(before);
    // re-applying the same batch creates nothing
    expect(await call("plan", payload())).toMatchObject({ facts: { create: 0, exists: 2 }, evidence: { create: 0, exists: 4 }, blockers: [] });
  });

  it("the database still refuses an authority its evidence does not support", async () => {
    const batch = payload();
    batch.facts[0].source_authority = "product_summary";
    expect((await call("plan", batch)).blockers).toEqual([expect.objectContaining({ blocker: "authority_mismatch" })]);
  });
});
