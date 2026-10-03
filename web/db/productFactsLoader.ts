// Test-only loader for Product Facts records (#31): the vocabulary seed file and the records that
// scripts/product_ingestion/facts/db_records.py writes. Everything runs as service_role, in PGlite only.
// Natural keys (product slug + version label, product slug + source URL) are resolved to row ids inside the
// same transaction, so a record that does not match the catalog fails the whole load.
import { readFileSync } from "node:fs";
import { PGlite, type Transaction } from "@electric-sql/pglite";

export type Evidence = {
  document: { product_slug: string; source_url: string };
  page_number: number;
  source_section: string | null;
  evidence_text: string;
  extraction_metadata: Record<string, unknown>;
};
export type FactRecord = {
  id: string;
  product_slug: string;
  version_label: string;
  fact_type: string;
  category: string;
  fact_aspect: string | null;
  value_jsonb: unknown;
  conditions_jsonb: Record<string, unknown>;
  value_shape: string;
  confidence: string;
  review_status: string;
  extraction_method: string;
  rule_scope: string | null;
  notes: string | null;
  source_authority: string;
  evidence: Evidence[];
};
export type RecordsDocument = {
  catalog_batch: unknown;
  facts: FactRecord[];
  report: { facts_in: number; facts_out: number; evidence_rows: number; conflict_groups: Array<{ fact_ids: string[] }>; unrepresentable: unknown[] };
};
export type Vocabulary = {
  fact_types: Array<Record<string, unknown> & { fact_type: string }>;
  condition_keys: Array<Record<string, unknown> & { condition_key: string }>;
};

const repo = new URL("../../", import.meta.url);
export const readJson = <T>(path: string | URL): T => JSON.parse(readFileSync(new URL(path, repo), "utf8")) as T;
export const readVocabulary = () => readJson<Vocabulary>("data/catalog/product-fact-vocabulary.json");
export const readSyntheticRecords = () => readJson<RecordsDocument>("tests/fixtures/product-facts/db-records.json");

async function asServiceRole<T>(db: PGlite, work: (tx: Transaction) => Promise<T>): Promise<T> {
  await db.exec("set role service_role");
  try {
    return await db.transaction(work);
  } finally {
    await db.exec("reset role");
  }
}

export async function loadVocabulary(db: PGlite, vocabulary: Vocabulary = readVocabulary()): Promise<void> {
  await asServiceRole(db, async (tx) => {
    for (const row of vocabulary.fact_types) {
      await tx.query(
        `insert into public.product_fact_types (fact_type, category, display_name_zh_hk, display_name_en, classification,
           default_value_shape, recommendation_use, requires_human_review, requires_policy_confirmation, active)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [row.fact_type, row.category, row.display_name_zh_hk, row.display_name_en, row.classification,
          row.default_value_shape, row.recommendation_use, row.requires_human_review, row.requires_policy_confirmation, row.active],
      );
    }
    for (const row of vocabulary.condition_keys) {
      await tx.query(
        `insert into public.product_condition_keys (condition_key, description, value_kind, business_condition, active)
         values ($1, $2, $3, $4, $5)`,
        [row.condition_key, row.description, row.value_kind, row.business_condition, row.active],
      );
    }
  });
}

export async function importCatalog(db: PGlite, batch: unknown): Promise<void> {
  await asServiceRole(db, (tx) => tx.query("select public.product_catalog_apply_import($1::jsonb)", [JSON.stringify(batch)]));
}

export async function insertFact(tx: Transaction, record: FactRecord): Promise<number> {
  const version = await tx.query<{ id: string }>(
    `select v.id from public.product_versions v join public.products p on p.id = v.product_id
     where p.slug = $1 and v.version_label = $2`,
    [record.product_slug, record.version_label],
  );
  if (version.rows.length !== 1) throw new Error(`no version ${record.product_slug} ${record.version_label}`);
  await tx.query(
    `insert into public.product_facts (id, product_version_id, fact_type, category, fact_aspect, value_jsonb,
       conditions_jsonb, value_shape, confidence, review_status, extraction_method, rule_scope, notes, source_authority)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $12, $13, $14)`,
    [record.id, version.rows[0].id, record.fact_type, record.category, record.fact_aspect, JSON.stringify(record.value_jsonb),
      JSON.stringify(record.conditions_jsonb), record.value_shape, record.confidence, record.review_status,
      record.extraction_method, record.rule_scope, record.notes, record.source_authority],
  );
  for (const evidence of record.evidence) {
    const document = await tx.query<{ id: string }>(
      `select d.id from public.product_documents d join public.products p on p.id = d.product_id
       where p.slug = $1 and d.source_url = $2 and d.active`,
      [evidence.document.product_slug, evidence.document.source_url],
    );
    if (document.rows.length !== 1) throw new Error(`no document ${evidence.document.source_url}`);
    await tx.query(
      `insert into public.product_fact_evidence (product_fact_id, product_document_id, page_number, source_section,
         evidence_text, extraction_metadata)
       values ($1, $2, $3, $4, $5, $6::jsonb)`,
      [record.id, document.rows[0].id, evidence.page_number, evidence.source_section, evidence.evidence_text,
        JSON.stringify(evidence.extraction_metadata)],
    );
  }
  return record.evidence.length;
}

/** Loads catalog, vocabulary (unless already loaded) and facts. Facts and evidence go in one transaction. */
export async function loadRecords(db: PGlite, document: RecordsDocument, { vocabulary = true } = {}): Promise<{ facts: number; evidence: number }> {
  if (vocabulary) await loadVocabulary(db);
  await importCatalog(db, document.catalog_batch);
  let evidence = 0;
  await asServiceRole(db, async (tx) => {
    for (const record of document.facts) evidence += await insertFact(tx, record);
  });
  return { facts: document.facts.length, evidence };
}

export { asServiceRole };
