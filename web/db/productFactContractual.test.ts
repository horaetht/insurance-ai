// Contractual confirmation, fact relations and authority audit (#34.2), PGlite only, synthetic data.
// No Supabase project is touched.
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import { asRole, createDatabase } from "./testDatabase.ts";
import { type FactRecord, asServiceRole, importCatalog, insertFact, loadRecords, readSyntheticRecords } from "./productFactsLoader.ts";

const REVIEWER = "00000000-0000-4000-8000-000000000002";
const synthetic = readSyntheticRecords();
const SLUG = "synthetic-protector";
const policyUrl = (name: string) => `https://www.manulife.com.hk/synthetic/${name}-policy-provision.pdf`;
const POLICY = (name: string) => ({ document_type: "policy_provisions", title: null, language: "zh-HK", source_url: policyUrl(name),
  sha256: name.padEnd(64, "0").replace(/[^0-9a-f]/g, "0").slice(0, 64) });

let db: PGlite;
const service = <T>(statement: string, params: unknown[] = []) => asServiceRole(db, async (tx) => (await tx.query<T>(statement, params)).rows);
const one = async <T>(statement: string, params: unknown[] = []) => (await service<T>(statement, params))[0];

/** Calls an RPC as service_role; returns its result, or the error code ("product_fact_review:<code>" → code, else SQLSTATE). */
async function rpc(name: string, request: unknown): Promise<Record<string, unknown> | string> {
  try {
    return (await one<{ r: Record<string, unknown> }>(`select public.${name}($1::jsonb) as r`, [JSON.stringify(request)])).r;
  } catch (error) {
    const { message, code } = error as { message?: string; code?: string };
    return message?.startsWith("product_fact_review:") ? message.slice("product_fact_review:".length) : code ?? String(error);
  }
}
async function sqlError(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  throw new Error("expected the statement to fail");
}

const brochureFact = (type: string, plan?: string) =>
  synthetic.facts.find((f) => f.product_slug === SLUG && f.fact_type === type && (plan === undefined || f.conditions_jsonb.plan_option === plan))!;
const documentId = async (url: string) => (await one<{ id: string }>("select id from public.product_documents where source_url = $1", [url])).id;
const factRow = (id: string) =>
  one<{ review_status: string; source_authority: string; reviewed_by: string | null; reviewed_at: string | null; review_note: string | null;
    semantic_fingerprint: string; value_jsonb: unknown; conditions_jsonb: unknown; updated_at: string; supersedes_fact_id: string | null }>(
    `select review_status, source_authority, reviewed_by, reviewed_at::text, review_note, semantic_fingerprint, value_jsonb, conditions_jsonb,
            updated_at::text, supersedes_fact_id from public.product_facts where id = $1`, [id]);
const expected = async (id: string) =>
  one<Record<string, unknown>>("select fact_type, category, fact_aspect, value_jsonb, conditions_jsonb from public.product_facts where id = $1", [id]);
const evidenceOf = (id: string) =>
  service<{ id: string; document_type: string; page_number: number; evidence_text: string }>(
    `select e.id, d.document_type, e.page_number, e.evidence_text from public.product_fact_evidence e
     join public.product_documents d on d.id = e.product_document_id where e.product_fact_id = $1 order by d.document_type, e.page_number, e.id`, [id]);
const authorityEvents = (id: string) =>
  service<{ event_type: string; old_authority: string; new_authority: string; actor_kind: string; actor_id: string | null;
    product_document_id: string | null; evidence_ids: string[] }>(
    `select event_type, old_authority, new_authority, actor_kind, actor_id, product_document_id, evidence_ids
     from public.product_fact_authority_events where product_fact_id = $1 order by seq`, [id]);
const count = async (table: string) => (await one<{ n: number }>(`select count(*)::int as n from public.${table}`)).n;

let policyDoc: string;
const confirm = async (factId: string, overrides: Record<string, unknown> = {}) =>
  rpc("product_fact_confirm_contractual", {
    fact_id: factId, product_document_id: policyDoc, actor_id: REVIEWER, reason: "policy provisions say the same",
    expected: await expected(factId), evidence: [{ page_number: 10, evidence_text: "合成條款：寬限期三十一（31）日", source_section: "保費條文" }],
    ...overrides,
  });

beforeEach(async () => {
  db = await createDatabase(true);
  await loadRecords(db, synthetic);
  const batch = structuredClone(synthetic.catalog_batch) as { products: Array<{ slug: string; documents: unknown[] }> };
  batch.products.find((p) => p.slug === SLUG)!.documents.push(POLICY("a0"));
  batch.products.find((p) => p.slug === "synthetic-saver")!.documents.push(POLICY("b0"));
  await importCatalog(db, batch);
  policyDoc = await documentId(policyUrl("a0"));
}, 60_000);

describe("CONFIRMS: one fact, brochure and policy evidence, contractual authority", () => {
  it("adds the policy evidence, raises the authority and records one event; nothing else about the fact changes", async () => {
    const fact = brochureFact("grace_period");
    const before = await factRow(fact.id);
    const brochureEvidence = await evidenceOf(fact.id);
    const result = await confirm(fact.id) as Record<string, unknown>;
    expect(result).toMatchObject({ result: "confirmed", old_authority: "product_summary", source_authority: "contractual", review_status: "needs_review" });
    const after = await factRow(fact.id);
    expect(after.source_authority).toBe("contractual");
    expect([after.review_status, after.reviewed_by, after.semantic_fingerprint, after.value_jsonb, after.conditions_jsonb, after.supersedes_fact_id])
      .toEqual([before.review_status, before.reviewed_by, before.semantic_fingerprint, before.value_jsonb, before.conditions_jsonb, null]);
    const evidence = await evidenceOf(fact.id);
    expect(evidence.filter((e) => e.document_type === "product_brochure")).toEqual(brochureEvidence);
    expect(evidence.filter((e) => e.document_type === "policy_provisions").map((e) => e.page_number)).toEqual([10]);
    expect(await authorityEvents(fact.id)).toEqual([{ event_type: "contractual_evidence_attached", old_authority: "product_summary",
      new_authority: "contractual", actor_kind: "reviewer", actor_id: REVIEWER, product_document_id: policyDoc,
      evidence_ids: result.evidence_ids }]);
    expect(await count("product_fact_review_events")).toBe(0); // not a review decision
  });

  it("final audit guard: one confirmation is exactly one event; a direct change is still audited as a system event", async () => {
    const all = () => service<Record<string, unknown>>(
      `select product_fact_id, event_type, old_authority, new_authority, product_document_id, evidence_ids, actor_kind, actor_id,
              correlation_id, transaction_id from public.product_fact_authority_events order by seq`);
    // A. the RPC: product_summary / needs_review → contractual, one canonical event, no authority_changed beside it
    const fact = brochureFact("grace_period");
    expect(await factRow(fact.id)).toMatchObject({ source_authority: "product_summary", review_status: "needs_review" });
    const correlation = randomUUID();
    const result = await confirm(fact.id, { correlation_id: correlation }) as { evidence_ids: string[] };
    const policyRows = (await evidenceOf(fact.id)).filter((e) => e.document_type === "policy_provisions");
    expect(policyRows).toHaveLength(1);
    expect(result.evidence_ids).toEqual([policyRows[0].id]);
    expect((await factRow(fact.id)).source_authority).toBe("contractual");
    const events = await all();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ product_fact_id: fact.id, event_type: "contractual_evidence_attached", old_authority: "product_summary",
      new_authority: "contractual", product_document_id: policyDoc, evidence_ids: [policyRows[0].id], actor_kind: "reviewer",
      actor_id: REVIEWER, correlation_id: correlation });
    expect(Number(events[0].transaction_id)).toBeGreaterThan(0);

    // B. a direct authority change outside the RPC, in a controlled transaction: one system event
    const other = brochureFact("annual_benefit_limit", "甲");
    await asServiceRole(db, async (tx) => {
      await tx.query(`insert into public.product_fact_evidence (product_fact_id, product_document_id, page_number, evidence_text)
                      values ($1, $2, 52, '合成保障表')`, [other.id, policyDoc]);
      await tx.query("update public.product_facts set source_authority = 'contractual' where id = $1", [other.id]);
    });
    const after = await all();
    expect(after).toHaveLength(2);
    expect(after[1]).toMatchObject({ product_fact_id: other.id, event_type: "authority_changed", old_authority: "product_summary",
      new_authority: "contractual", actor_kind: "system", actor_id: null, product_document_id: null });
    expect(after.filter((e) => e.product_fact_id === fact.id)).toHaveLength(1); // still one for the confirmed fact
  });

  it("an approved fact stays approved with the same reviewer, time and note", async () => {
    const fact = brochureFact("grace_period");
    await rpc("product_fact_review_approve", { fact_id: fact.id, reviewer_id: REVIEWER, note: "核對冊子" });
    const before = await factRow(fact.id);
    expect(await confirm(fact.id)).toMatchObject({ result: "confirmed", review_status: "approved" });
    const after = await factRow(fact.id);
    expect([after.review_status, after.reviewed_by, after.reviewed_at, after.review_note, after.semantic_fingerprint])
      .toEqual(["approved", before.reviewed_by, before.reviewed_at, before.review_note, before.semantic_fingerprint]);
    expect(after.source_authority).toBe("contractual");
    expect(await count("product_fact_review_events")).toBe(1); // only the approval itself
  });

  it("is idempotent: the same confirmation again changes nothing, not even updated_at", async () => {
    const fact = brochureFact("grace_period");
    await confirm(fact.id);
    const [row, evidence, events] = [await factRow(fact.id), await evidenceOf(fact.id), await authorityEvents(fact.id)];
    expect(await confirm(fact.id)).toMatchObject({ result: "already_confirmed", source_authority: "contractual", evidence_ids: [] });
    expect([await factRow(fact.id), await evidenceOf(fact.id), await authorityEvents(fact.id)]).toEqual([row, evidence, events]);
  });

  it("more contractual evidence for an already contractual fact is added and audited, without an authority change", async () => {
    const fact = brochureFact("grace_period");
    await confirm(fact.id);
    const updated = (await factRow(fact.id)).updated_at;
    expect(await confirm(fact.id, { evidence: [{ page_number: 11, evidence_text: "合成條款：寬限期內保單仍然生效" }] }))
      .toMatchObject({ result: "evidence_added", old_authority: "contractual" });
    expect((await factRow(fact.id)).updated_at).toBe(updated);
    expect((await authorityEvents(fact.id)).map((e) => [e.event_type, e.old_authority, e.new_authority]))
      .toEqual([["contractual_evidence_attached", "product_summary", "contractual"], ["contractual_evidence_attached", "contractual", "contractual"]]);
  });

  it("is atomic: a failure later in the same transaction leaves no evidence, authority or event behind", async () => {
    const fact = brochureFact("grace_period");
    const request = { fact_id: fact.id, product_document_id: policyDoc, expected: await expected(fact.id),
      evidence: [{ page_number: 10, evidence_text: "合成條款：寬限期三十一（31）日" }] };
    await expect(asServiceRole(db, async (tx) => {
      await tx.query("select public.product_fact_confirm_contractual($1::jsonb)", [JSON.stringify(request)]);
      await tx.query("select 1 / 0");
    })).rejects.toThrow();
    expect((await factRow(fact.id)).source_authority).toBe("product_summary");
    expect((await evidenceOf(fact.id)).some((e) => e.document_type === "policy_provisions")).toBe(false);
    expect(await count("product_fact_authority_events")).toBe(0);
  });

  it("refuses invalid confirmations with fixed codes", async () => {
    const fact = brochureFact("grace_period");
    const brochureDoc = await documentId(fact.evidence[0].document.source_url);
    const otherProductDoc = await documentId(policyUrl("b0"));
    const otherVersionDoc = (await one<{ id: string }>(
      `with v as (insert into public.product_versions (product_id, version_label, status)
                  select id, 'MKTPP999C (01/2027)', 'needs_review' from public.products where slug = $1 returning id, product_id)
       insert into public.product_documents (product_id, product_version_id, document_type, source_url, sha256)
       select product_id, id, 'policy_provisions', $2, $3 from v returning id`,
      [SLUG, policyUrl("other-version"), "c".repeat(64)])).id;
    const base = await expected(fact.id);
    const cases: Array<[string, Record<string, unknown>]> = [
      ["not_contractual", { product_document_id: brochureDoc }],
      ["wrong_product", { product_document_id: otherProductDoc }],
      ["wrong_version", { product_document_id: otherVersionDoc }],
      ["not_found", { product_document_id: randomUUID() }],
      ["semantic_mismatch", { expected: { ...base, value_jsonb: { value: 30, unit: "days" } } }],
      ["semantic_mismatch", { expected: { ...base, conditions_jsonb: { plan_option: "甲" } } }],
      ["invalid_request", { evidence: [] }],
      ["invalid_request", { evidence: [{ page_number: 10, evidence_text: "   " }] }],
      ["invalid_request", { evidence: [{ evidence_text: "沒有頁碼" }] }],
      ["invalid_request", { evidence: [{ page_number: 0, evidence_text: "第零頁" }] }],
      ["invalid_request", { evidence: [{ page_number: 10, evidence_text: "重複" }, { page_number: 10, evidence_text: "重複" }] }],
      ["invalid_request", { source_authority: "contractual" }],
      ["invalid_request", { fact_id: "not-a-uuid" }],
      ["invalid_request", { expected: { value_jsonb: base.value_jsonb } }],
    ];
    for (const [code, overrides] of cases) expect(await confirm(fact.id, overrides), JSON.stringify(overrides)).toBe(code);
    await service("update public.product_documents set active = false where id = $1", [policyDoc]);
    expect(await confirm(fact.id)).toBe("document_inactive");
    expect((await factRow(fact.id)).source_authority).toBe("product_summary");
    expect(await count("product_fact_authority_events")).toBe(0);
  });

  it("refuses rejected and superseded facts", async () => {
    const rejected = brochureFact("annual_benefit_limit", "甲");
    await rpc("product_fact_review_reject", { fact_id: rejected.id, reviewer_id: REVIEWER, note: "測試" });
    expect(await confirm(rejected.id)).toBe("invalid_state");
    const original = brochureFact("annual_benefit_limit", "乙");
    await rpc("product_fact_review_correct", { fact_id: original.id, reviewer_id: REVIEWER, note: "更正",
      value_jsonb: { amount: 3500000, currency: "HKD", per: "policy_year" }, conditions_jsonb: original.conditions_jsonb });
    expect(await confirm(original.id)).toBe("invalid_state");
  });

  it("never allows contractual authority without contractual evidence, and audits direct changes", async () => {
    const fact = brochureFact("grace_period");
    expect(await sqlError(service("update public.product_facts set source_authority = 'contractual' where id = $1", [fact.id]))).toBe("23514");
    // A direct (non-RPC) change with valid evidence still leaves an audit row, as a system event.
    await asServiceRole(db, async (tx) => {
      await tx.query(`insert into public.product_fact_evidence (product_fact_id, product_document_id, page_number, evidence_text)
                      values ($1, $2, 10, '合成條款')`, [fact.id, policyDoc]);
      await tx.query("update public.product_facts set source_authority = 'contractual' where id = $1", [fact.id]);
    });
    expect((await authorityEvents(fact.id)).map((e) => [e.event_type, e.old_authority, e.new_authority, e.actor_kind]))
      .toEqual([["authority_changed", "product_summary", "contractual", "system"]]);
  });
});

describe("REFINES and CONFLICTS relations", () => {
  const contractualFact = async (base: FactRecord, value: Record<string, unknown>) => {
    const record: FactRecord = { ...structuredClone(base), id: randomUUID(), value_jsonb: value, source_authority: "contractual",
      evidence: [{ document: { product_slug: SLUG, source_url: policyUrl("a0") }, page_number: 12, source_section: "保障表",
        evidence_text: `合成條款 ${JSON.stringify(value)}`, extraction_metadata: { role: "primary" } }] };
    await asServiceRole(db, (tx) => insertFact(tx, record));
    return record.id;
  };
  const relate = (relation_type: string, source: string, target: string, extra: Record<string, unknown> = {}) =>
    rpc("product_fact_relate", { relation_type, source_fact_id: source, target_fact_id: target, actor_id: REVIEWER, ...extra });
  const gate = async (id: string) => (await one<{ g: string }>("select public.product_fact_contractual_gate($1) as g", [id])).g;

  it("REFINES: source is the new contractual fact, target the existing one; neither fact changes", async () => {
    const brochure = brochureFact("grace_period");
    const refining = await contractualFact(brochure, { value: 31, unit: "days", from: "premium_due_date" });
    const [before, beforeNew] = [await factRow(brochure.id), await factRow(refining)];
    const result = await relate("refines", refining, brochure.id) as { relation: Record<string, string> };
    expect(result.relation).toMatchObject({ relation_type: "refines", source_fact_id: refining, target_fact_id: brochure.id });
    expect([await factRow(brochure.id), await factRow(refining)]).toEqual([before, beforeNew]);
    expect(beforeNew.supersedes_fact_id).toBeNull();
    expect(await relate("refines", refining, brochure.id)).toBe("duplicate_relation");
    expect(await relate("refines", brochure.id, refining)).toBe("invalid_relation"); // a refinement comes from the contractual fact
    expect(await relate("refines", refining, refining)).toBe("invalid_relation");
    expect(await gate(brochure.id)).toBe("clear");
  });

  it("CONFLICTS: one relation per pair in canonical order, a gate for both facts until one is resolved", async () => {
    const brochure = brochureFact("grace_period");
    const conflicting = await contractualFact(brochure, { value: 30, unit: "days" });
    const [a, b] = [brochure.id, conflicting].sort();
    const result = await relate("conflicts", b, a) as { relation: Record<string, string>; contractual_gate: Record<string, string> };
    expect(result.relation).toMatchObject({ relation_type: "conflicts", source_fact_id: a, target_fact_id: b });
    expect(result.contractual_gate).toEqual({ [a]: "contractual_conflict", [b]: "contractual_conflict" });
    expect(await relate("conflicts", a, b)).toBe("duplicate_relation");
    expect(await relate("refines", conflicting, brochure.id)).toBe("duplicate_relation");
    expect([(await factRow(a)).review_status, (await factRow(b)).review_status]).toEqual(["needs_review", "needs_review"]);
    const open = await rpc("product_fact_contractual_conflicts", { product_slug: SLUG }) as { items: Array<{ facts: Array<{ id: string }> }> };
    expect(open.items.map((item) => item.facts.map((f) => f.id))).toEqual([[a, b]]);
    const detail = await rpc("product_fact_review_detail", { fact_id: brochure.id }) as {
      metadata: { contractual_gate: string }; relations: Array<{ relation_type: string; direction: string; other_fact: { id: string } }> };
    expect(detail.metadata.contractual_gate).toBe("contractual_conflict");
    expect(detail.relations).toMatchObject([{ relation_type: "conflicts", direction: "mutual", other_fact: { id: conflicting } }]);
    // resolving one side (here: rejecting the contractual fact) clears the gate; the relation itself stays
    await rpc("product_fact_review_reject", { fact_id: conflicting, reviewer_id: REVIEWER, note: "條款理解錯誤" });
    expect([await gate(a), await gate(b)]).toEqual(["clear", "clear"]);
    expect(await rpc("product_fact_contractual_conflicts", {})).toEqual({ items: [] });
    expect(await count("product_fact_relations")).toBe(1);
  });

  it("refuses cross-version pairs, a conflict without a contractual fact, unknown types and settled facts", async () => {
    const brochure = brochureFact("grace_period");
    const other = synthetic.facts.find((f) => f.product_slug === "synthetic-saver")!;
    const contractual = await contractualFact(brochure, { value: 30, unit: "days" });
    expect(await relate("conflicts", contractual, other.id)).toBe("wrong_version");
    expect(await relate("conflicts", brochure.id, brochureFact("annual_benefit_limit", "甲").id)).toBe("invalid_relation");
    expect(await relate("confirms", contractual, brochure.id)).toBe("invalid_request");
    expect(await relate("conflicts", contractual, brochure.id, { extra: true })).toBe("invalid_request");
    await rpc("product_fact_review_reject", { fact_id: contractual, reviewer_id: REVIEWER, note: "測試" });
    expect(await relate("conflicts", contractual, brochure.id)).toBe("invalid_state");
    // the table itself also refuses a cross-version row
    expect(await sqlError(service(`insert into public.product_fact_relations (relation_type, source_fact_id, target_fact_id, product_version_id)
      select 'refines', $1, $2, product_version_id from public.product_facts where id = $1`, [contractual, other.id]))).toBe("23514");
  });
});

describe("security", () => {
  const TABLES = ["product_fact_authority_events", "product_fact_relations"];
  const FUNCTIONS = ["product_fact_confirm_contractual", "product_fact_relate", "product_fact_contractual_conflicts",
    "product_fact_contractual_gate", "product_fact_review_detail"];

  it("browser roles cannot read, write or call anything", async () => {
    for (const role of ["anon", "authenticated"]) {
      for (const table of TABLES) {
        expect(await asRole(db, role, `select * from public.${table}`), `${role} ${table}`).toBe("42501");
        expect(await asRole(db, role, `insert into public.${table} default values`), `${role} ${table}`).toBe("42501");
      }
      expect(await asRole(db, role, "select public.product_fact_confirm_contractual('{}'::jsonb)")).toBe("42501");
      expect(await asRole(db, role, "select public.product_fact_relate('{}'::jsonb)")).toBe("42501");
      expect(await asRole(db, role, `select public.product_fact_contractual_gate('${REVIEWER}')`)).toBe("42501");
    }
  });

  it("the audit log and relations are append-only for service_role and for the owner", async () => {
    const fact = brochureFact("grace_period");
    await confirm(fact.id);
    // a row in each table, so the row triggers have something to refuse
    await asServiceRole(db, (tx) => tx.query(`insert into public.product_fact_relations (relation_type, source_fact_id, target_fact_id)
      values ('refines', $1, $2)`, [fact.id, brochureFact("annual_benefit_limit", "甲").id]));
    for (const table of TABLES) {
      for (const statement of [`update public.${table} set created_at = now()`, `delete from public.${table}`, `truncate public.${table}`]) {
        expect(await asRole(db, "service_role", statement), statement).toBe("42501");
        expect(await sqlError(db.query(statement)), `owner: ${statement}`).toBe("23514");
      }
    }
    expect([await count("product_fact_authority_events"), await count("product_fact_relations")]).toEqual([1, 1]);
  });

  it("only service_role executes the new functions; none is SECURITY DEFINER", async () => {
    const { rows } = await db.query<{ proname: string; pub: boolean; anon: boolean; svc: boolean; definer: boolean }>(
      `select p.proname, has_function_privilege('public', p.oid, 'execute') as pub, has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('service_role', p.oid, 'execute') as svc, p.prosecdef as definer
       from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any($1)`, [FUNCTIONS]);
    expect(rows.map((r) => r.proname).sort()).toEqual([...FUNCTIONS].sort());
    expect(rows.every((r) => !r.pub && !r.anon && r.svc && !r.definer)).toBe(true);
    const { rows: triggers } = await db.query<{ proname: string; pub: boolean; svc: boolean }>(
      `select p.proname, has_function_privilege('public', p.oid, 'execute') as pub, has_function_privilege('service_role', p.oid, 'execute') as svc
       from pg_proc p where p.pronamespace = 'public'::regnamespace
         and p.proname in ('product_fact_relations_guard', 'product_fact_contractual_append_only', 'product_facts_audit_authority')`);
    expect(triggers).toHaveLength(3);
    expect(triggers.every((r) => !r.pub && !r.svc)).toBe(true);
  });
});
