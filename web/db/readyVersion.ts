// Test-only (#73): give a synthetic product version a usable entry age, the shared minimum for publishing. A synthetic
// official document, one entry-age fact with evidence, and a machine verification recorded through the real function.
import type { PGlite } from "@electric-sql/pglite";
import { loadVocabulary } from "./productFactsLoader.ts";

const docUrl = (versionId: string) => `https://www.manulife.com.hk/synthetic/${versionId}.pdf`;
const SHA = "e".repeat(64);
const VALUE = { min: { value: 18, unit: "years" }, max: { value: 60, unit: "years" } };

export async function makeEntryAgeUsable(db: PGlite, versionId: string): Promise<string> {
  const vocabulary = await db.query<{ n: number }>("select count(*)::int as n from public.product_fact_types");
  if (vocabulary.rows[0].n === 0) await loadVocabulary(db);
  const factId = await db.transaction(async (tx) => {
    const [{ product_id }] = (await tx.query<{ product_id: string }>("select product_id from public.product_versions where id = $1", [versionId])).rows;
    const doc = (await tx.query<{ id: string }>(
      "insert into public.product_documents (product_id, product_version_id, document_type, language, source_url, sha256) values ($1, $2, 'product_brochure', 'zh-HK', $3, $4) returning id",
      [product_id, versionId, docUrl(versionId), SHA],
    )).rows[0].id;
    const fact = (await tx.query<{ id: string }>(
      `insert into public.product_facts (product_version_id, fact_type, category, value_jsonb, conditions_jsonb, value_shape, confidence, extraction_method, source_authority)
       values ($1, 'entry_age', 'eligibility', $2, '{}', 'range', 'high', 'deterministic', 'product_summary') returning id`,
      [versionId, JSON.stringify(VALUE)],
    )).rows[0].id;
    await tx.query("insert into public.product_fact_evidence (product_fact_id, product_document_id, page_number, evidence_text) values ($1, $2, 1, '合成證據：投保年齡18-60歲')", [fact, doc]);
    return fact;
  });
  await db.exec("set role service_role");
  try {
    await db.query("select public.product_fact_machine_verify_record($1::jsonb)", [JSON.stringify({
      fact_id: factId, policy_version: "mv-1", verifier_version: "mv-1.0", method: "test", result: "verified", reasons: [], locations: [],
      checked: { fact_type: "entry_age", fact_aspect: null, value: VALUE, conditions: {} }, documents: [{ source_url: docUrl(versionId), sha256: SHA }],
    })]);
  } finally {
    await db.exec("reset role");
  }
  return factId;
}
