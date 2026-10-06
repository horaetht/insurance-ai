// Policy provisions next to the brochure (#34), PGlite only: several documents per product version through the catalog
// import functions, and how contractual evidence relates to brochure facts. Synthetic data; no Supabase project.
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "./testDatabase.ts";
import { type FactRecord, asServiceRole, importCatalog, insertFact, loadRecords, readSyntheticRecords } from "./productFactsLoader.ts";

const synthetic = readSyntheticRecords();
const SLUG = "synthetic-protector";
const VERSION = "MKTPP901C (02/2026)";
const POLICY = (plan: string, deductible: number) => ({
  document_type: "policy_provisions",
  title: null,
  language: "zh-HK",
  source_url: `https://www.manulife.com.hk/synthetic/${plan}-${deductible}-ded-policy-provision.pdf`,
  sha256: (plan === "a" ? "a" : "b").repeat(32) + String(deductible).padStart(32, "0"),
});

/** The synthetic catalog batch with policy provisions documents added to one product (same version label). */
function batchWithPolicies(...policies: Array<ReturnType<typeof POLICY>>) {
  const batch = structuredClone(synthetic.catalog_batch) as { products: Array<{ slug: string; documents: unknown[] }> };
  batch.products.find((product) => product.slug === SLUG)!.documents.push(...policies);
  return batch;
}

let db: PGlite;
const service = <T>(statement: string, params: unknown[] = []) =>
  asServiceRole(db, async (tx) => (await tx.query<T>(statement, params)).rows);
const plan = async (batch: unknown) =>
  (await service<{ plan: Record<string, Array<Record<string, unknown>>> }>("select public.product_catalog_plan_import($1::jsonb) as plan", [
    JSON.stringify(batch),
  ]))[0].plan;
const documentsOf = () =>
  service<{ document_type: string; source_url: string; sha256: string; version_label: string | null }>(
    `select d.document_type, d.source_url, d.sha256, v.version_label from public.product_documents d
     join public.products p on p.id = d.product_id left join public.product_versions v on v.id = d.product_version_id
     where p.slug = $1 order by d.document_type, d.source_url`,
    [SLUG],
  );

async function sqlError(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  throw new Error("expected the statement to fail");
}

beforeEach(async () => {
  db = await createDatabase(true);
  await loadRecords(db, synthetic);
}, 60_000);

describe("several documents per product version", () => {
  it("plans policy provisions beside the existing brochure: no new product or version, documents created", async () => {
    const policies = [POLICY("a", 0), POLICY("a", 22800), POLICY("b", 0)];
    const planned = await plan(batchWithPolicies(...policies));
    const mine = (key: string) => planned[key].filter((item) => (item.slug ?? item.product) === SLUG);
    expect(mine("products").map((item) => item.action)).toEqual(["unchanged"]);
    expect(mine("versions")).toEqual([expect.objectContaining({ version_label: VERSION, action: "exists" })]);
    expect(mine("documents").map((item) => [item.document_type, item.action])).toEqual([
      ["product_brochure", "exists"], ["policy_provisions", "create"], ["policy_provisions", "create"], ["policy_provisions", "create"],
    ]);
    expect(mine("sources").filter((item) => item.action === "create")).toHaveLength(3);
    expect(planned.blockers).toEqual([]);
  });

  it("applies them to the product's one version and leaves the brochure row as it was", async () => {
    const before = await documentsOf();
    await importCatalog(db, batchWithPolicies(POLICY("a", 0), POLICY("a", 22800)));
    const after = await documentsOf();
    expect(after.filter((row) => row.document_type === "product_brochure")).toEqual(before);
    expect(after.filter((row) => row.document_type === "policy_provisions").map((row) => row.version_label)).toEqual([VERSION, VERSION]);
    expect((await service<{ n: number }>("select count(*)::int as n from public.product_versions v join public.products p on p.id = v.product_id where p.slug = $1", [SLUG]))[0].n).toBe(1);
    // a second identical import changes nothing
    await importCatalog(db, batchWithPolicies(POLICY("a", 0), POLICY("a", 22800)));
    expect(await documentsOf()).toEqual(after);
  });
});

describe("contractual evidence and brochure facts", () => {
  const brochureFact = (type: string, plan?: string) =>
    synthetic.facts.find((fact) => fact.product_slug === SLUG && fact.fact_type === type && (plan === undefined || fact.conditions_jsonb.plan_option === plan))!;
  const policyDocument = async () => {
    await importCatalog(db, batchWithPolicies(POLICY("a", 0)));
    return (await service<{ id: string }>("select id from public.product_documents where source_url = $1", [POLICY("a", 0).source_url]))[0].id;
  };
  const evidence = (id: string) =>
    service<{ id: string; document_type: string; page_number: number; evidence_text: string }>(
      `select e.id, d.document_type, e.page_number, e.evidence_text from public.product_fact_evidence e
       join public.product_documents d on d.id = e.product_document_id where e.product_fact_id = $1 order by d.document_type, e.page_number`,
      [id],
    );
  const factRow = async (id: string) =>
    (await service<{ review_status: string; source_authority: string; reviewed_by: string | null; supersedes_fact_id: string | null }>(
      "select review_status, source_authority, reviewed_by, supersedes_fact_id from public.product_facts where id = $1", [id],
    ))[0];

  it("CONFIRMS: policy evidence is added beside the brochure evidence and only then may the fact be contractual", async () => {
    const fact = brochureFact("grace_period");
    const document = await policyDocument();
    const brochureEvidence = await evidence(fact.id);
    const addPolicyEvidence = (raise: boolean) =>
      asServiceRole(db, async (tx) => {
        await tx.query(
          `insert into public.product_fact_evidence (product_fact_id, product_document_id, page_number, source_section, evidence_text,
             extraction_metadata) values ($1, $2, 10, '第三部分 保費條文', '合成條款：寬限期三十一（31）日', $3::jsonb)`,
          [fact.id, document, JSON.stringify({ role: "policy_confirmation", document_scope: { plan_option: "a" } })],
        );
        if (raise) await tx.query("update public.product_facts set source_authority = 'contractual' where id = $1", [fact.id]);
      });
    // the authority must follow the evidence in the same transaction (deferred check), never be left stale
    expect(await sqlError(addPolicyEvidence(false))).toBe("23514");
    await addPolicyEvidence(true);
    const rows = await evidence(fact.id);
    expect(rows.filter((row) => row.document_type === "product_brochure")).toEqual(brochureEvidence);
    expect(rows.filter((row) => row.document_type === "policy_provisions")).toHaveLength(1);
    // having contractual evidence is not a review decision
    expect(await factRow(fact.id)).toEqual({ review_status: "needs_review", source_authority: "contractual", reviewed_by: null, supersedes_fact_id: null });
  });

  it("a confirming fact cannot be inserted as a duplicate: the same meaning in one version is one fact", async () => {
    const fact = brochureFact("grace_period");
    const document = await policyDocument();
    const duplicate: FactRecord = {
      ...structuredClone(fact), id: "00000000-0000-4000-8000-0000000003a1", source_authority: "contractual",
      evidence: [{ ...fact.evidence[0], document: { ...fact.evidence[0].document, source_url: POLICY("a", 0).source_url } }],
    };
    expect(document).toBeTruthy();
    expect(await sqlError(asServiceRole(db, (tx) => insertFact(tx, duplicate)))).toBe("23505");
  });

  it("REFINES / NEW: a separate needs_review fact with plan and deductible conditions; the brochure fact is untouched", async () => {
    const brochure = brochureFact("annual_benefit_limit", "甲");
    await policyDocument();
    const before = await factRow(brochure.id);
    const refined: FactRecord = {
      ...structuredClone(brochure), id: "00000000-0000-4000-8000-0000000003b1",
      fact_type: "deductible_options", category: "health_benefits", value_shape: "conditional_matrix",
      value_jsonb: { amount: 0, currency: "HKD", applies_to_benefits_zh: "合成保障項目(a)–(l)" },
      conditions_jsonb: { plan_option: "甲", deductible_amount: 0, deductible_currency: "HKD" },
      source_authority: "contractual", supersedes_fact_id: null,
      evidence: [{ document: { product_slug: SLUG, source_url: POLICY("a", 0).source_url },
        page_number: 52, source_section: "保障表", evidence_text: "合成保障表：自付費0港元", extraction_metadata: { role: "primary" } }],
    } as FactRecord;
    await asServiceRole(db, (tx) => insertFact(tx, refined));
    expect(await factRow(refined.id)).toEqual({ review_status: "needs_review", source_authority: "contractual", reviewed_by: null, supersedes_fact_id: null });
    expect(await factRow(brochure.id)).toEqual(before);
  });

  it("accepts the deductible condition keys from the local vocabulary and refuses a key it does not list", async () => {
    await policyDocument();
    const base = brochureFact("annual_benefit_limit", "甲");
    const attempt = (conditions: Record<string, unknown>, id: string) =>
      asServiceRole(db, (tx) => insertFact(tx, { ...structuredClone(base), id, value_jsonb: { ...base.value_jsonb as object, variant: id }, conditions_jsonb: conditions }));
    await attempt({ plan_option: "甲", deductible_amount: 22800, deductible_currency: "HKD" }, "00000000-0000-4000-8000-0000000003c1");
    expect(await sqlError(attempt({ plan_option: "甲", deductible_hkd: 22800 }, "00000000-0000-4000-8000-0000000003c2"))).toBe("23514");
    // Value kinds (an integer amount) and the pairing of the two keys are checked by the Python normaliser
    // (vocabulary.normalise_conditions), not by the database: a string amount is stored as given.
    await attempt({ plan_option: "甲", deductible_amount: "22800", deductible_currency: "HKD" }, "00000000-0000-4000-8000-0000000003c3");
  });

  it("the semantic fingerprint separates deductible amounts and currencies, not key order (#34.1)", async () => {
    const fp = async (conditions: Record<string, unknown>, value: Record<string, unknown> = { amount: 22800, currency: "HKD" }) =>
      (await service<{ f: string }>("select public.product_fact_fingerprint('deductible_options', 'health_benefits', null, $1::jsonb, $2::jsonb) as f", [
        JSON.stringify(value), JSON.stringify(conditions),
      ]))[0].f;
    const scope = (amount: unknown, currency: unknown) => ({ plan_option: "精選", deductible_amount: amount, deductible_currency: currency });
    expect(await fp(scope(0, "HKD"))).not.toBe(await fp(scope(22800, "HKD")));
    expect(await fp(scope(22800, "HKD"))).not.toBe(await fp(scope(22800, "USD")));
    expect(await fp(scope(22800, "HKD"))).toBe(await fp({ deductible_currency: "HKD", plan_option: "精選", deductible_amount: 22800 }));
    expect(await fp(scope(22800, "HKD"), { currency: "HKD", amount: 22800 })).toBe(await fp(scope(22800, "HKD")));
    // jsonb keeps types apart, so a string amount would be a different fact: the Python normaliser refuses it first
    expect(await fp(scope("22800", "HKD"))).not.toBe(await fp(scope(22800, "HKD")));
  });

  it("nothing here approves: deciding still needs the review functions and a reviewer", async () => {
    const fact = brochureFact("grace_period");
    expect(await sqlError(service("update public.product_facts set review_status = 'approved' where id = $1", [fact.id]))).toBe("23514");
    expect((await factRow(fact.id)).reviewed_by).toBeNull();
  });
});
