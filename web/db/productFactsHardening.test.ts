// Product Facts schema hardening (#31.5), PGlite only: evidence fragments, source authority, supersession
// regressions and the vocabulary plan / apply functions. Nothing here touches a Supabase project.
import { randomUUID } from "node:crypto";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asRole, createDatabase } from "./testDatabase.ts";
import { decide, replacementEvent, supersede } from "./reviewPath.ts";
import {
  type FactRecord, asServiceRole, insertFact, loadRecords, readSyntheticRecords, readVocabulary, vocabularyPayload,
} from "./productFactsLoader.ts";

const REVIEWER = "00000000-0000-4000-8000-000000000002";
const synthetic = readSyntheticRecords();

async function sqlError(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  throw new Error("expected the statement to fail");
}

describe("facts and evidence", () => {
  let db: PGlite;
  const service = <T>(statement: string, params: unknown[] = []) =>
    asServiceRole(db, async (tx) => (await tx.query<T>(statement, params)).rows);
  const template = (type: string) => synthetic.facts.find((fact) => fact.fact_type === type)!;
  const fresh = async (type = "income_start"): Promise<FactRecord> => {
    // a distinct value per copy: the semantic fingerprint (#32) refuses the same statement twice in one version
    const id = randomUUID();
    const fact = { ...structuredClone(template(type)), id, value_jsonb: { ...(template(type).value_jsonb as object), variant: id } };
    await asServiceRole(db, (tx) => insertFact(tx, fact));
    return fact;
  };
  const fragments = (id: string) =>
    service<{ page_number: number; evidence_text: string }>(
      "select page_number, evidence_text from public.product_fact_evidence where product_fact_id = $1 order by page_number, evidence_text",
      [id],
    );
  const addEvidence = (tx: Transaction, factId: string, page: number, text: string, documentId?: string) =>
    tx.query(
      `insert into public.product_fact_evidence (product_fact_id, product_document_id, page_number, evidence_text)
       select $1, coalesce($4::uuid, (select product_document_id from public.product_fact_evidence where product_fact_id = $1 limit 1)), $2, $3`,
      [factId, page, text, documentId ?? null],
    );
  /** A new document of the given type for the fact's product. */
  const documentFor = async (factId: string, documentType: string) =>
    (await service<{ id: string }>(
      `insert into public.product_documents (product_id, document_type, source_url)
       select v.product_id, $2, 'https://www.manulife.com.hk/synthetic-' || $2 || '-' || gen_random_uuid() || '.pdf'
       from public.product_facts f join public.product_versions v on v.id = f.product_version_id where f.id = $1 returning id`,
      [factId, documentType],
    ))[0].id;
  const authority = async (id: string) =>
    (await service<{ a: string }>("select source_authority as a from public.product_facts where id = $1", [id]))[0].a;

  beforeAll(async () => {
    db = await createDatabase(true);
    await loadRecords(db, synthetic);
  }, 60_000);

  describe("evidence fragments", () => {
    it("allows several different fragments for one fact on the same page", async () => {
      const fact = await fresh();
      const page = fact.evidence[0].page_number;
      await asServiceRole(db, (tx) => addEvidence(tx, fact.id, page, "另一段合成證據"));
      expect((await fragments(fact.id)).filter((f) => f.page_number === page)).toHaveLength(2);
    });

    it("refuses an exact repeat of a fragment", async () => {
      const fact = await fresh();
      const { page_number, evidence_text } = fact.evidence[0];
      expect(await sqlError(asServiceRole(db, (tx) => addEvidence(tx, fact.id, page_number, evidence_text)))).toBe("23505");
      expect(await fragments(fact.id)).toHaveLength(1);
    });

    it("compares exact wording: a whitespace variant or the same text on another page is a new fragment", async () => {
      const fact = await fresh();
      const { page_number, evidence_text } = fact.evidence[0];
      await asServiceRole(db, async (tx) => {
        await addEvidence(tx, fact.id, page_number + 1, evidence_text);
        await addEvidence(tx, fact.id, page_number, ` ${evidence_text}`);
      });
      expect(await fragments(fact.id)).toHaveLength(3);
    });

    it("keeps integrity with several fragments: removing one is fine, removing all is not", async () => {
      const fact = await fresh();
      await asServiceRole(db, (tx) => addEvidence(tx, fact.id, 2, "第二段合成證據"));
      await service("delete from public.product_fact_evidence where product_fact_id = $1 and evidence_text = '第二段合成證據'", [fact.id]);
      expect(await fragments(fact.id)).toHaveLength(1);
      expect(await sqlError(service("delete from public.product_fact_evidence where product_fact_id = $1", [fact.id]))).toBe("23514");
      expect(await fragments(fact.id)).toHaveLength(1);
    });
  });

  describe("source authority", () => {
    it("cannot claim more than its evidence supports; a brochure-only fact is never contractual", async () => {
      const fact = await fresh();
      for (const claimed of ["contractual", "regulatory"]) {
        expect(await sqlError(service("update public.product_facts set source_authority = $2 where id = $1", [fact.id, claimed])), claimed).toBe("23514");
      }
      expect(await authority(fact.id)).toBe("product_summary");
    });

    it("contractual evidence allows contractual authority; removing it must downgrade in the same transaction", async () => {
      const fact = await fresh("waiting_period");
      const policy = await documentFor(fact.id, "policy_provisions");
      await asServiceRole(db, async (tx) => {
        await addEvidence(tx, fact.id, 12, "合成條款文字", policy);
        await tx.query("update public.product_facts set source_authority = 'contractual' where id = $1", [fact.id]);
      });
      expect(await authority(fact.id)).toBe("contractual");
      // stale authority after removing the contractual evidence is refused
      expect(await sqlError(service("delete from public.product_fact_evidence where product_document_id = $1", [policy]))).toBe("23514");
      await asServiceRole(db, async (tx) => {
        await tx.query("delete from public.product_fact_evidence where product_document_id = $1", [policy]);
        await tx.query("update public.product_facts set source_authority = 'product_summary' where id = $1", [fact.id]);
      });
      expect(await authority(fact.id)).toBe("product_summary");
    });

    it("pricing_reference evidence is never contractual and never passes a policy-confirmation gate", async () => {
      const base = template("minimum_premium");
      const id = randomUUID();
      const pricing = await documentFor(base.id, "premium_table");
      await asServiceRole(db, async (tx) => {
        await tx.query(
          `insert into public.product_facts (id, product_version_id, fact_type, category, value_jsonb, conditions_jsonb, value_shape,
             confidence, extraction_method, source_authority)
           select $1::uuid, product_version_id, fact_type, category, value_jsonb || jsonb_build_object('variant', $1::uuid::text), conditions_jsonb, value_shape, 'high', 'manual',
             'pricing_reference' from public.product_facts where id = $2`,
          [id, base.id],
        );
        await addEvidence(tx, id, 1, "合成保費表", pricing);
      });
      expect(await authority(id)).toBe("pricing_reference");
      expect(await sqlError(service("update public.product_facts set source_authority = 'contractual' where id = $1", [id]))).toBe("23514");
      const [gate] = await service<{ policy: string; filter: string }>(
        `select public.product_fact_recommendation_gate('approved', 'policy_confirmation_required', false, true, 'pricing_reference') as policy,
                public.product_fact_recommendation_gate('approved', 'hard_filter', false, false, 'pricing_reference') as filter`,
      );
      expect(gate).toEqual({ policy: "blocked", filter: "blocked" });
    });

    it("regulatory evidence stays distinguishable from contractual", async () => {
      const fact = await fresh("waiting_period");
      const regulatory = await documentFor(fact.id, "regulatory_document");
      // brochure + regulatory evidence: the fact must say regulatory, not product_summary and not contractual
      expect(await sqlError(asServiceRole(db, (tx) => addEvidence(tx, fact.id, 3, "合成監管文字", regulatory)))).toBe("23514");
      await asServiceRole(db, async (tx) => {
        await addEvidence(tx, fact.id, 3, "合成監管文字", regulatory);
        await tx.query("update public.product_facts set source_authority = 'regulatory' where id = $1", [fact.id]);
      });
      expect(await authority(fact.id)).toBe("regulatory");
      expect(await sqlError(service("update public.product_facts set source_authority = 'contractual' where id = $1", [fact.id]))).toBe("23514");
      const [gate] = await service<{ g: string }>(
        "select public.product_fact_recommendation_gate('approved', 'policy_confirmation_required', false, true, 'regulatory') as g",
      );
      expect(gate.g).toBe("blocked");
    });
  });

  describe("review and supersession regression", () => {
    // The status change and its audit event in one transaction, as the review functions do (#46).
    const review = (id: string, status: string, reviewer: string | null = REVIEWER, note: string | null = null) =>
      asServiceRole(db, (tx) => decide(tx,
        `update public.product_facts set review_status = $2, reviewed_by = $3,
           reviewed_at = case when $3::uuid is null then null else now() end, review_note = $4 where id = $1`,
        [id, status, reviewer, note], id, status, reviewer, note));
    const replace = (oldId: string, value: object, versionId?: string) =>
      asServiceRole(db, async (tx) => {
        const id = randomUUID();
        await tx.query(
          `insert into public.product_facts (id, product_version_id, fact_type, category, value_jsonb, conditions_jsonb, value_shape,
             confidence, extraction_method, source_authority, supersedes_fact_id)
           select $1, coalesce($4::uuid, product_version_id), fact_type, category, $3::jsonb, conditions_jsonb, value_shape, 'high',
             'manual', source_authority, id from public.product_facts where id = $2`,
          [id, oldId, JSON.stringify(value), versionId ?? null],
        );
        await tx.query(
          `insert into public.product_fact_evidence (product_fact_id, product_document_id, page_number, evidence_text)
           select $1, product_document_id, page_number, evidence_text from public.product_fact_evidence where product_fact_id = $2`,
          [id, oldId],
        );
        await replacementEvent(tx, id, oldId, REVIEWER);
        return id;
      });

    it("inserts only needs_review; every decision needs a reviewer and a timestamp", async () => {
      const fact = await fresh();
      for (const status of ["approved", "rejected", "superseded"]) {
        expect(await sqlError(review(fact.id, status, null, "note")), status).toBe("23514");
      }
      expect(await sqlError(service(
        `insert into public.product_facts (product_version_id, fact_type, category, value_jsonb, value_shape, confidence,
           extraction_method, source_authority, review_status, reviewed_by, reviewed_at)
         select product_version_id, fact_type, category, value_jsonb, value_shape, 'high', 'manual', source_authority, 'approved', $2, now()
         from public.product_facts where id = $1`, [fact.id, REVIEWER],
      ))).toBe("23514");
    });

    it("a correction is a replacement fact; the original stays stored and unchanged", async () => {
      const fact = await fresh();
      await review(fact.id, "approved");
      expect(await sqlError(service("update public.product_facts set value_jsonb = '{\"from_policy_monthiversary\": 2}' where id = $1", [fact.id]))).toBe("23514");
      const replacement = await replace(fact.id, { from_policy_monthiversary: 2 });
      // approved → superseded keeps the recorded approver: only the status changes
      await asServiceRole(db, (tx) => supersede(tx, fact.id, replacement, REVIEWER));
      const rows = await service<{ id: string; review_status: string; value_jsonb: object; supersedes_fact_id: string | null; reviewed_by: string }>(
        "select id, review_status, value_jsonb, supersedes_fact_id, reviewed_by from public.product_facts where id = any($1) order by created_at",
        [[fact.id, replacement]],
      );
      expect(rows.map((r) => [r.review_status, r.value_jsonb, r.supersedes_fact_id])).toEqual([
        ["superseded", fact.value_jsonb, null], ["needs_review", { from_policy_monthiversary: 2 }, fact.id],
      ]);
    });

    it("cannot supersede across product versions or twice", async () => {
      const fact = await fresh();
      const [other] = await service<{ id: string }>(
        `insert into public.product_versions (product_id, version_label)
         select v.product_id, 'synthetic-v2-' || gen_random_uuid() from public.product_facts f
         join public.product_versions v on v.id = f.product_version_id where f.id = $1 returning id`,
        [fact.id],
      );
      expect(await sqlError(replace(fact.id, { from_policy_monthiversary: 3 }, other.id))).toBe("23503");
      await replace(fact.id, { from_policy_monthiversary: 4 });
      expect(await sqlError(replace(fact.id, { from_policy_monthiversary: 5 }))).toBe("23505");
    });
  });
});

describe("vocabulary plan / apply", () => {
  let db: PGlite;
  const payload = () => structuredClone(vocabularyPayload());
  // A plan object, or the SQLSTATE code when the call fails (tests assert which one they expect).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (fn: "plan" | "apply", body: object, role = "service_role"): Promise<any> => {
    const result = await asRole<Array<{ r: Record<string, any> }>>(db, role, `select public.product_fact_vocabulary_${fn}($1::jsonb) as r`, [
      JSON.stringify(body),
    ]);
    return typeof result === "string" ? result : result[0].r;
  };
  const tally = (plan: Record<string, any>, section: string) =>
    (plan[section] as Array<{ action: string }>).reduce<Record<string, number>>((t, i) => ({ ...t, [i.action]: (t[i.action] ?? 0) + 1 }), {});
  const count = async (table: string) => (await db.query<{ n: number }>(`select count(*)::int as n from public.${table}`)).rows[0].n;

  beforeEach(async () => {
    db = await createDatabase(false, { withSeed: false });
  }, 60_000);

  it("dry run plans every row as create and writes nothing", async () => {
    const plan = await call("plan", payload());
    expect([tally(plan, "fact_types"), tally(plan, "condition_keys"), plan.blockers]).toEqual([{ create: 103 }, { create: 29 }, []]);
    expect([await count("product_fact_types"), await count("product_condition_keys")]).toEqual([0, 0]);
  });

  it("apply is idempotent: a second load changes nothing", async () => {
    await call("apply", payload());
    expect([await count("product_fact_types"), await count("product_condition_keys")]).toEqual([103, 29]);
    const again = await call("plan", payload());
    expect([tally(again, "fact_types"), tally(again, "condition_keys")]).toEqual([{ unchanged: 103 }, { unchanged: 29 }]);
    const { rows } = await db.query<{ t: string }>("select max(updated_at)::text as t from public.product_fact_types");
    await call("apply", payload());
    expect((await db.query<{ t: string }>("select max(updated_at)::text as t from public.product_fact_types")).rows[0].t).toBe(rows[0].t);
  });

  it("updates metadata and labels without changing the key; a null label keeps a stored one", async () => {
    await call("apply", payload());
    await db.query("update public.product_fact_types set display_name_zh_hk = '投保年齡' where fact_type = 'entry_age'");
    const changed = payload();
    changed.fact_types.find((t) => t.fact_type === "grace_period")!.display_name_zh_hk = "寬限期";
    changed.condition_keys.find((k) => k.condition_key === "plan_option")!.description = "Plan option (edited).";
    const plan = await call("plan", changed);
    expect(plan.fact_types.filter((t: { action: string }) => t.action !== "unchanged")).toEqual([
      { fact_type: "grace_period", action: "update", changes: ["display_name_zh_hk"] },
    ]);
    expect(plan.condition_keys.filter((k: { action: string }) => k.action !== "unchanged")).toEqual([
      { condition_key: "plan_option", action: "update", changes: ["description"] },
    ]);
    await call("apply", changed);
    const { rows } = await db.query<{ fact_type: string; display_name_zh_hk: string }>(
      "select fact_type, display_name_zh_hk from public.product_fact_types where fact_type in ('entry_age', 'grace_period') order by 1",
    );
    expect(rows).toEqual([{ fact_type: "entry_age", display_name_zh_hk: "投保年齡" }, { fact_type: "grace_period", display_name_zh_hk: "寬限期" }]);
  });

  it("never deletes a row missing from the file", async () => {
    await call("apply", payload());
    const shorter = payload();
    shorter.fact_types = shorter.fact_types.filter((t) => t.fact_type !== "credit_risk");
    const plan = await call("apply", shorter);
    expect(plan.unlisted.fact_types).toEqual(["credit_risk"]);
    expect(await count("product_fact_types")).toBe(103);
  });

  it("deactivates from the file but never silently reactivates", async () => {
    await call("apply", payload());
    const off = payload();
    off.fact_types.find((t) => t.fact_type === "premium_discount")!.active = false;
    expect((await call("plan", off)).fact_types.find((t: { fact_type: string }) => t.fact_type === "premium_discount").changes).toEqual(["active"]);
    await call("apply", off);
    const on = payload();
    on.fact_types.find((t) => t.fact_type === "grace_period")!.display_name_zh_hk = "寬限期";
    const plan = await call("plan", on);
    expect(plan.blockers).toEqual([{ fact_type: "premium_discount", blocker: "reactivation_not_allowed" }]);
    expect(await call("apply", on)).toBe("P0001");
    const { rows } = await db.query("select active, (select display_name_zh_hk from public.product_fact_types where fact_type = 'grace_period') as label from public.product_fact_types where fact_type = 'premium_discount'");
    expect(rows).toEqual([{ active: false, label: null }]);
  });

  it("blocks identity changes and duplicates", async () => {
    await call("apply", payload());
    const changed = payload();
    changed.fact_types.find((t) => t.fact_type === "entry_age")!.category = "premium";
    changed.condition_keys.find((k) => k.condition_key === "plan_option")!.business_condition = false;
    changed.condition_keys.push(structuredClone(changed.condition_keys[0]));
    const plan = await call("plan", changed);
    expect(plan.blockers).toEqual([
      { fact_type: "entry_age", blocker: "category_change" },
      { condition_key: "plan_option", blocker: "business_condition_change" },
      { condition_key: changed.condition_keys[0].condition_key, blocker: "missing_or_duplicate" },
    ]);
  });

  it("an invalid value rolls the whole load back", async () => {
    const bad = payload();
    bad.fact_types[50].classification = "marketing_only";
    expect(await call("apply", bad)).toBe("23514");
    expect([await count("product_fact_types"), await count("product_condition_keys")]).toEqual([0, 0]);
  });

  it.each(["anon", "authenticated"])("%s cannot plan or apply", async (role) => {
    expect(await call("plan", payload(), role)).toBe("42501");
    expect(await call("apply", payload(), role)).toBe("42501");
  });

  it("the committed seed file loads cleanly", () => {
    expect(readVocabulary().fact_types).toHaveLength(103);
  });
});
