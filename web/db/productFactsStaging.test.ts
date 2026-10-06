// Local-only round trip of the real extracted facts (#31) into PGlite. Reads the gitignored output of
// `python -m scripts.product_ingestion.facts.db_records` and skips when it is absent (CI, fresh clones).
// Nothing is written anywhere except the in-process database.
import { existsSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import { createDatabase } from "./testDatabase.ts";
import { type RecordsDocument, asServiceRole, loadRecords, readJson } from "./productFactsLoader.ts";

const PATH = "data/staging/product-facts/db-records.json";
const available = existsSync(new URL(`../../${PATH}`, import.meta.url));

describe.skipIf(!available)("staging facts round-trip (local only)", () => {
  let db: PGlite;
  let records: RecordsDocument;
  let loaded: { facts: number; evidence: number };
  const query = <T>(statement: string, params: unknown[] = []) =>
    asServiceRole(db, async (tx) => (await tx.query<T>(statement, params)).rows);

  beforeAll(async () => {
    records = readJson<RecordsDocument>(PATH);
    db = await createDatabase(false, { withSeed: false });
    loaded = await loadRecords(db, records);
  }, 120_000);

  it("represents every extracted fact: nothing unrepresentable", () => {
    expect(records.report.unrepresentable).toEqual([]);
    expect(records.report.facts_out).toBe(records.report.facts_in);
    console.info(`staging round-trip: ${loaded.facts} facts, ${loaded.evidence} evidence rows`);
  });

  it("inserts every fact and evidence row, each fact with evidence, none approved", async () => {
    const [counts] = await query<Record<string, number>>(
      `select (select count(*)::int from public.product_facts) as facts,
              (select count(*)::int from public.product_fact_evidence) as evidence,
              (select count(*)::int from public.product_facts f
                where not exists (select 1 from public.product_fact_evidence e where e.product_fact_id = f.id)) as without_evidence,
              (select count(*)::int from public.product_facts where review_status <> 'needs_review') as reviewed`,
    );
    expect(counts).toEqual({ facts: records.facts.length, evidence: records.report.evidence_rows, without_evidence: 0, reviewed: 0 });
  });

  it("round-trips values, conditions, shapes, aspects and confidence exactly", async () => {
    const stored = new Map(
      (await query<Record<string, unknown> & { id: string }>("select * from public.product_facts")).map((row) => [row.id, row]),
    );
    for (const fact of records.facts) {
      const row = stored.get(fact.id)!;
      expect(row.value_jsonb, `${fact.product_slug} ${fact.fact_type}`).toEqual(fact.value_jsonb);
      expect(row.conditions_jsonb, `${fact.product_slug} ${fact.fact_type}`).toEqual(fact.conditions_jsonb);
      expect([row.value_shape, row.fact_aspect, row.confidence, row.rule_scope, row.notes]).toEqual(
        [fact.value_shape, fact.fact_aspect, fact.confidence, fact.rule_scope, fact.notes],
      );
    }
    const low = records.facts.filter((fact) => fact.confidence === "low").length;
    const [stored_low] = await query<{ n: number }>("select count(*)::int as n from public.product_facts where confidence = 'low'");
    expect(stored_low.n).toBe(low);
  });

  it("keeps every conflict group side by side", async () => {
    const groups = await query<{ n: number }>(
      `select count(*)::int as n from public.product_facts
       group by product_version_id, fact_type, fact_aspect, conditions_jsonb having count(*) > 1`,
    );
    expect(groups.map((group) => group.n).sort()).toEqual(records.report.conflict_groups.map((group) => group.fact_ids.length).sort());
  });

  it("resolves every evidence row to a document of the fact's own product and version", async () => {
    const rows = await query<{ fact_product: string; document_product: string; document_type: string; n: number }>(
      `select pf.slug as fact_product, pd.slug as document_product, d.document_type, count(*)::int as n
       from public.product_fact_evidence e
       join public.product_facts f on f.id = e.product_fact_id
       join public.product_versions v on v.id = f.product_version_id
       join public.products pf on pf.id = v.product_id
       join public.product_documents d on d.id = e.product_document_id
       join public.products pd on pd.id = d.product_id
       group by 1, 2, 3 order by 1`,
    );
    expect(rows.every((row) => row.fact_product === row.document_product && row.document_type === "product_brochure")).toBe(true);
    expect(rows.reduce((sum, row) => sum + row.n, 0)).toBe(records.report.evidence_rows);
    const perProduct = await query<{ slug: string; facts: number }>(
      `select p.slug, count(*)::int as facts from public.product_facts f
       join public.product_versions v on v.id = f.product_version_id join public.products p on p.id = v.product_id group by 1 order by 1`,
    );
    const expected = Object.entries((records.report as unknown as { products: Record<string, { facts: number }> }).products)
      .map(([slug, counts]) => ({ slug, facts: counts.facts }));
    expect(perProduct).toEqual(expected);
  });

  it("resolves every fact type and every condition key against the active vocabulary", async () => {
    const [types] = await query<{ facts: number; resolved: number; distinct_types: number }>(
      `select count(*)::int as facts, count(t.fact_type)::int as resolved, count(distinct f.fact_type)::int as distinct_types
       from public.product_facts f left join public.product_fact_types t on t.fact_type = f.fact_type and t.category = f.category and t.active`,
    );
    expect(types.resolved).toBe(types.facts);
    const keys = await query<{ key: string; uses: number; resolved: boolean }>(
      `select k.key, count(*)::int as uses,
         bool_and(exists (select 1 from public.product_condition_keys c where c.condition_key = k.key and c.active and c.business_condition)) as resolved
       from public.product_facts f cross join lateral jsonb_object_keys(f.conditions_jsonb) as k(key) group by 1 order by 1`,
    );
    expect(keys.every((key) => key.resolved)).toBe(true);
    const used = keys.map((key) => key.key);
    for (const retired of ["aspect", "source_table", "applies_to"]) expect(used).not.toContain(retired);
    expect(used).toContain("person_role");
    expect(used).toContain("benefit_scope");
    const [scope] = await query<{ entries: number; coded: number; labelled_only: number }>(
      `select count(*)::int as entries, count(*) filter (where s ->> 'code' is not null)::int as coded,
         count(*) filter (where s ->> 'code' is null and s ->> 'label_zh_hk' is not null)::int as labelled_only
       from public.product_facts f cross join lateral jsonb_array_elements(f.conditions_jsonb -> 'benefit_scope') s
       where f.conditions_jsonb ? 'benefit_scope'`,
    );
    expect(scope.coded + scope.labelled_only).toBe(scope.entries);
    const [aspects] = await query<{ n: number }>("select count(*)::int as n from public.product_facts where fact_aspect is not null");
    console.info(`staging vocabulary: ${types.distinct_types} fact types, ${keys.length} condition keys ` +
      `(${used.join(", ")}); benefit_scope ${scope.coded} coded / ${scope.labelled_only} label-only; ${aspects.n} facts with an aspect`);
  });

  it("counts review states: everything needs review", async () => {
    const rows = await query<{ review_status: string; n: number }>(
      "select review_status, count(*)::int as n from public.product_facts group by 1 order by 1",
    );
    expect(rows).toEqual([{ review_status: "needs_review", n: records.facts.length }]);
    console.info(`staging round-trip: ${loaded.facts} facts, ${loaded.evidence} evidence rows, ` +
      `${records.report.conflict_groups.length} conflict groups, review states ${JSON.stringify(rows)}`);
  });

  it("brochure-only facts are product_summary and blocked from recommendation until reviewed", async () => {
    const [summary] = await query<{ authorities: string[]; usable: number }>(
      `select array_agg(distinct f.source_authority) as authorities,
         count(*) filter (where public.product_fact_recommendation_gate(f.review_status, t.recommendation_use,
           t.requires_human_review, t.requires_policy_confirmation, f.source_authority) <> 'blocked')::int as usable
       from public.product_facts f join public.product_fact_types t on t.fact_type = f.fact_type`,
    );
    expect(summary).toEqual({ authorities: ["product_summary"], usable: 0 });
  });
});
