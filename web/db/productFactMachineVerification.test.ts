// Machine verification of product facts (#73), PGlite only, synthetic records. Machine verdicts are separate from
// human review, count only while fact, documents and policy are unchanged, and feed one readiness rule shared by
// publishing and the catalogue loader.
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "./testDatabase.ts";
import { loadRecords, readSyntheticRecords } from "./productFactsLoader.ts";

const ADMIN = "00000000-0000-4000-8000-0000000000a1";
const AGENT = "00000000-0000-4000-8000-0000000000c1";
const REVIEWER = "00000000-0000-4000-8000-0000000000c3";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
let db: PGlite;
let versionId: string;
let entryAge: Json;

async function call(fn: string, request: unknown): Promise<{ ok: true; r: Json } | { ok: false; code: string; detail?: string }> {
  await db.exec("set role service_role");
  try {
    const rows = await db.transaction(async (tx) => (await tx.query<{ r: Json }>(`select public.${fn}($1::jsonb) as r`, [JSON.stringify(request)])).rows);
    return { ok: true, r: rows[0].r };
  } catch (error) {
    const message = (error as { message?: string }).message ?? "";
    const match = /^product_(?:fact_machine|catalog_review):([a-z_]+)$/.exec(message);
    return { ok: false, code: match ? match[1] : (error as { code?: string }).code ?? message, detail: (error as { detail?: string }).detail };
  } finally {
    await db.exec("reset role");
  }
}
const ok = async (fn: string, request: unknown) => {
  const result = await call(fn, request);
  if (!result.ok) throw new Error(`${fn}: ${result.code} ${result.detail ?? ""}`);
  return result.r;
};
const refused = async (fn: string, request: unknown) => {
  const result = await call(fn, request);
  return result.ok ? "accepted" : result.code;
};
const q = async (sql: string, params: unknown[] = []) => (await db.query<Json>(sql, params)).rows;

async function factRow(id: string) {
  const [f] = await q(
    `select f.id, f.fact_type, f.fact_aspect, f.value_jsonb, f.conditions_jsonb,
            (select json_agg(json_build_object('source_url', d.source_url, 'sha256', d.sha256)) from (select distinct d.source_url, d.sha256
               from public.product_fact_evidence e join public.product_documents d on d.id = e.product_document_id where e.product_fact_id = f.id) d) as docs
       from public.product_facts f where f.id = $1`, [id]);
  return f;
}
const verdict = async (id: string, result = "verified", extra: Record<string, unknown> = {}) => {
  const f = await factRow(id);
  return {
    fact_id: id, policy_version: "mv-1", verifier_version: "mv-1.0", method: "row:test", result,
    reasons: result === "verified" ? [] : ["synthetic reason"], locations: [{ page: 1 }],
    checked: { fact_type: f.fact_type, fact_aspect: f.fact_aspect, value: f.value_jsonb, conditions: f.conditions_jsonb },
    documents: f.docs, ...extra,
  };
};
const usability = async (id: string) => (await q("select * from public.product_fact_usability where product_fact_id = $1", [id]))[0];
const readiness = async () => (await q("select public.product_version_readiness($1) as r", [versionId]))[0].r;
const hardFacts = async () =>
  q(`select f.id from public.product_facts f join public.product_fact_types t on t.fact_type = f.fact_type and t.category = f.category
     where f.product_version_id = $1 and t.recommendation_use = 'hard_filter' and f.review_status in ('needs_review','approved')`, [versionId]);
const productCheck = async (result = "passed") => {
  const docs = (await q(`select distinct d.source_url, d.sha256 from public.product_documents d join public.product_versions v on v.product_id = d.product_id where v.id = $1 and d.active`, [versionId]));
  return ok("product_version_machine_check_record", { product_version_id: versionId, policy_version: "mv-1", verifier_version: "mv-1.0", result, checks: [{ check: "synthetic", result }], documents: docs });
};

beforeEach(async () => {
  db = await createDatabase(false);
  await loadRecords(db, readSyntheticRecords());
  for (const id of [ADMIN, AGENT]) await db.query("insert into auth.users (id) values ($1)", [id]);
  await db.query("select public.agent_profile_bootstrap_admin($1::jsonb)", [JSON.stringify({ user_id: ADMIN, display_name: "Synthetic admin" })]);
  await db.query("select public.agent_profile_create($1::jsonb)", [JSON.stringify({ actor_id: ADMIN, user_id: AGENT, display_name: "Synthetic agent", role: "agent" })]);
  [entryAge] = await q(`select f.id, f.product_version_id from public.product_facts f where f.fact_type = 'entry_age' order by f.id limit 1`);
  versionId = entryAge.product_version_id;
  await db.query("update public.products set status = 'active' where id = (select product_id from public.product_versions where id = $1)", [versionId]);
}, 60_000);

describe("machine verification records", () => {
  it("makes a fact usable as machine_verification, without touching human review", async () => {
    expect((await usability(entryAge.id)).basis).toBeNull();
    await ok("product_fact_machine_verify_record", await verdict(entryAge.id));
    const u = await usability(entryAge.id);
    expect(u).toMatchObject({ basis: "machine_verification", machine_verified: true, human_approved: false, review_status: "needs_review" });
    expect((await q("select count(*)::int n from public.product_fact_review_events"))[0].n).toBe(0);
  });

  it("refuses a verdict about other content, another policy, a changed or foreign document", async () => {
    const good = await verdict(entryAge.id);
    expect(await refused("product_fact_machine_verify_record", { ...good, checked: { ...good.checked, value: { min: { value: 1, unit: "years" } } } })).toBe("content_mismatch");
    expect(await refused("product_fact_machine_verify_record", { ...good, checked: { ...good.checked, conditions: { plan: "x" } } })).toBe("content_mismatch");
    expect(await refused("product_fact_machine_verify_record", { ...good, policy_version: "mv-2" })).toBe("policy_version_mismatch");
    expect(await refused("product_fact_machine_verify_record", { ...good, documents: [{ ...good.documents[0], sha256: "0".repeat(64) }] })).toBe("document_changed");
    expect(await refused("product_fact_machine_verify_record", { ...good, documents: [{ source_url: "https://www.example.test/other.pdf", sha256: "0".repeat(64) }] })).toBe("document_not_found");
    expect(await refused("product_fact_machine_verify_record", { ...good, approved: true })).toBe("invalid_request");
    expect(await refused("product_fact_machine_verify_record", { ...good, reasons: ["x"] })).toBe("23514"); // verified has no open reasons
  });

  it("is idempotent, and a new verifier version or result is a new record", async () => {
    await ok("product_fact_machine_verify_record", await verdict(entryAge.id));
    expect(await refused("product_fact_machine_verify_record", await verdict(entryAge.id))).toBe("no_change");
    await ok("product_fact_machine_verify_record", await verdict(entryAge.id, "exception"));
    expect((await usability(entryAge.id)).basis).toBeNull(); // the latest record decides
    await ok("product_fact_machine_verify_record", await verdict(entryAge.id, "verified", { verifier_version: "mv-1.1" }));
    expect((await usability(entryAge.id)).basis).toBe("machine_verification");
  });

  it("stops counting when a document changes or is retired", async () => {
    await ok("product_fact_machine_verify_record", await verdict(entryAge.id));
    const [doc] = await q(`select d.id from public.product_documents d join public.product_fact_evidence e on e.product_document_id = d.id where e.product_fact_id = $1 limit 1`, [entryAge.id]);
    await db.query("update public.product_documents set sha256 = $2 where id = $1", [doc.id, "f".repeat(64)]);
    expect((await usability(entryAge.id)).basis).toBeNull();
    expect((await q("select valid from public.product_fact_machine_status where product_fact_id = $1", [entryAge.id]))[0].valid).toBe(false);
  });

  it("does not carry over to a corrected (superseding) fact", async () => {
    await ok("product_fact_machine_verify_record", await verdict(entryAge.id));
    const f = await factRow(entryAge.id);
    await db.exec("set role service_role");
    const [{ r }] = (await db.query<{ r: Json }>("select public.product_fact_review_correct($1::jsonb) as r", [JSON.stringify({
      fact_id: entryAge.id, reviewer_id: REVIEWER, note: "synthetic correction", value_jsonb: { ...f.value_jsonb, synthetic: true }, conditions_jsonb: f.conditions_jsonb,
    })])).rows;
    await db.exec("reset role");
    expect(await usability(entryAge.id)).toBeUndefined(); // superseded: no longer a current fact
    const replacement = r.replacement_fact_id ?? r.new_fact_id ?? r.fact?.id ?? (await q("select id from public.product_facts where supersedes_fact_id = $1", [entryAge.id]))[0].id;
    expect((await usability(replacement)).basis).toBeNull();
  });

  it("records refuted facts as resolved, not open, and never usable", async () => {
    await ok("product_fact_machine_verify_record", await verdict(entryAge.id, "refuted"));
    expect(await usability(entryAge.id)).toMatchObject({ basis: null, machine_refuted: true });
    expect((await readiness()).refuted_hard_conditions).toBe(1);
  });
});

describe("readiness and machine publish", () => {
  it("lists every blocker until the version is ready, then publishes as machine_verification_policy", async () => {
    let r = await readiness();
    expect(r.eligible).toBe(false);
    expect(r.blockers).toEqual(expect.arrayContaining(["entry_age_not_usable", "open_hard_conditions", "product_check_missing"]));
    expect(await refused("product_version_machine_publish_apply", { product_version_id: versionId, policy_version: "mv-1", note: "x" })).toBe("not_ready");

    for (const { id } of await hardFacts()) await ok("product_fact_machine_verify_record", await verdict(id));
    await productCheck("failed");
    expect((await readiness()).blockers).toEqual(["product_check_failed"]);
    await productCheck("passed");
    r = await readiness();
    expect(r).toMatchObject({ eligible: true, blockers: [], open_hard_conditions: 0 });

    const published = await ok("product_version_machine_publish_apply", { product_version_id: versionId, policy_version: "mv-1", note: "synthetic machine publish" });
    expect(published).toMatchObject({ to: "published" });
    expect((await q("select status, publish_basis, machine_policy_version, approved_by from public.product_versions where id = $1", [versionId]))[0])
      .toEqual({ status: "published", publish_basis: "machine_verification", machine_policy_version: "mv-1", approved_by: null });
    expect((await q("select reviewer_id, decision_basis, recorded_via, action from public.product_catalog_review_events"))[0])
      .toEqual({ reviewer_id: null, decision_basis: "machine_verification_policy", recorded_via: "machine", action: "publish_version" });
    expect(await refused("product_version_machine_publish_apply", { product_version_id: versionId, policy_version: "mv-1", note: "x" })).toBe("no_change");
  });

  it("keeps the publish gate in the table: published needs a person or the machine policy", async () => {
    await expect(db.query("update public.product_versions set status = 'published' where id = $1", [versionId])).rejects.toThrow();
    await expect(db.query("update public.product_versions set status = 'published', publish_basis = 'machine_verification' where id = $1", [versionId])).rejects.toThrow();
    await expect(db.query("insert into public.product_catalog_review_events (action, product_id, product_version_id, reviewer_id, new_value, note, decision_basis, recorded_via) select 'publish_version', product_id, id, null, 'published', 'x', 'reviewer_attestation', 'reviewer' from public.product_versions where id = $1", [versionId])).rejects.toThrow();
  });

  it("human publish needs an active product and a usable entry age", async () => {
    const request = { product_version_id: versionId, reviewer_id: ADMIN, note: "synthetic human publish" };
    expect(await refused("product_version_publish_apply", request)).toBe("invalid_state");
    await ok("product_fact_machine_verify_record", await verdict(entryAge.id));
    await ok("product_version_publish_apply", request);
    expect((await q("select publish_basis, approved_by from public.product_versions where id = $1", [versionId]))[0]).toEqual({ publish_basis: "human_review", approved_by: ADMIN });
  });
});

describe("approval withdrawal", () => {
  it("withdraws a human approval with history kept; the machine can still verify the fact", async () => {
    await db.exec("set role service_role");
    await db.query("select public.product_fact_review_approve($1::jsonb)", [JSON.stringify({ fact_id: entryAge.id, reviewer_id: REVIEWER, note: "workflow test" })]);
    await db.exec("reset role");
    expect((await usability(entryAge.id)).basis).toBe("human_review");
    const request = { fact_id: entryAge.id, authorized_by: ADMIN, recorded_via: "operator_on_reviewer_instruction", note: "Phase 33 workflow-test approval is not a business review" };
    expect(await refused("product_fact_approval_withdraw", { ...request, authorized_by: AGENT })).toBe("not_authorized");
    expect(await refused("product_fact_approval_withdraw", { ...request, note: " " })).toBe("note_required");
    await ok("product_fact_approval_withdraw", request);
    expect(await usability(entryAge.id)).toMatchObject({ basis: null, approval_withdrawn: true, review_status: "approved" });
    expect(await refused("product_fact_approval_withdraw", request)).toBe("no_change");
    expect((await q("select count(*)::int n from public.product_fact_review_events where product_fact_id = $1", [entryAge.id]))[0].n).toBe(1);
    await ok("product_fact_machine_verify_record", await verdict(entryAge.id));
    expect((await usability(entryAge.id)).basis).toBe("machine_verification");
  });
});

describe("boundaries", () => {
  it("is append-only and service_role only", async () => {
    await ok("product_fact_machine_verify_record", await verdict(entryAge.id));
    await expect(db.query("update public.product_fact_machine_verifications set result = 'refuted'")).rejects.toThrow(/append-only/);
    await expect(db.query("delete from public.product_fact_machine_verifications")).rejects.toThrow(/append-only/);
    for (const table of ["product_fact_machine_verifications", "product_version_machine_checks", "product_fact_approval_withdrawals"]) {
      await expect(db.query(`truncate public.${table}`)).rejects.toThrow(/append-only/);
    }
    for (const role of ["anon", "authenticated"]) {
      await db.exec(`set role ${role}`);
      try {
        await expect(db.query("select * from public.product_fact_usability")).rejects.toThrow();
        await expect(db.query("select public.product_version_readiness($1)", [versionId])).rejects.toThrow();
      } finally {
        await db.exec("reset role");
      }
    }
  });
});
