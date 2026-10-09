// One usable-source rule for readiness, publishing and the catalogue loader (#76), PGlite only, synthetic records.
// A human approval counts only while the fact still has an evidence row on an active, official, hashed document of
// its own product: the rule the loader applies to citations (citationsOf in server/productCatalog.ts).
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "./testDatabase.ts";
import { loadRecords, readSyntheticRecords } from "./productFactsLoader.ts";
import { isOfficialUrl } from "../src/domain/catalog.ts";

const ADMIN = "00000000-0000-4000-8000-0000000000a1";
const REVIEWER = "00000000-0000-4000-8000-0000000000c3";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
let db: PGlite;
let versionId: string;
let entryAgeIds: string[];

const q = async (sql: string, params: unknown[] = []) => (await db.query<Json>(sql, params)).rows;
async function call(fn: string, request: unknown): Promise<string> {
  await db.exec("set role service_role");
  try {
    await db.transaction(async (tx) => tx.query(`select public.${fn}($1::jsonb)`, [JSON.stringify(request)]));
    return "accepted";
  } catch (error) {
    const match = /^product_(?:fact_machine|catalog_review|fact_review):([a-z_]+)$/.exec((error as { message?: string }).message ?? "");
    return match ? match[1] : String((error as { message?: string }).message);
  } finally {
    await db.exec("reset role");
  }
}
const usability = async (id: string) => (await q("select * from public.product_fact_usability where product_fact_id = $1", [id]))[0];
const readiness = async () => (await q("select public.product_version_readiness($1) as r", [versionId]))[0].r;
const evidenceDocs = async (id: string) =>
  (await q("select distinct product_document_id as id from public.product_fact_evidence where product_fact_id = $1", [id])).map((r) => r.id as string);
const retire = async (docIds: string[]) => {
  for (const docId of docIds) await db.query("update public.product_documents set active = false where id = $1", [docId]);
};
async function approveAll(ids: string[]) {
  for (const id of ids) expect(await call("product_fact_review_approve", { fact_id: id, reviewer_id: REVIEWER, note: "synthetic approval" })).toBe("accepted");
}

beforeEach(async () => {
  db = await createDatabase(false);
  await loadRecords(db, readSyntheticRecords());
  await db.query("insert into auth.users (id) values ($1)", [ADMIN]);
  await db.query("select public.agent_profile_bootstrap_admin($1::jsonb)", [JSON.stringify({ user_id: ADMIN, display_name: "Synthetic admin" })]);
  const [first] = await q("select product_version_id from public.product_facts where fact_type = 'entry_age' order by id limit 1");
  versionId = first.product_version_id;
  entryAgeIds = (await q("select id from public.product_facts where fact_type = 'entry_age' and product_version_id = $1 order by id", [versionId])).map((r) => r.id);
  await db.query("update public.products set status = 'active' where id = (select product_id from public.product_versions where id = $1)", [versionId]);
}, 60_000);

describe("usable source (#76)", () => {
  it("a human approval whose evidence documents are retired is no longer usable, and readiness says why", async () => {
    await approveAll(entryAgeIds);
    expect(await usability(entryAgeIds[0])).toMatchObject({ basis: "human_review", source_usable: true, gate_use: "hard_filter_candidate", usable: true });
    expect((await readiness()).entry_age_usable).toBe(entryAgeIds.length);

    for (const id of entryAgeIds) await retire(await evidenceDocs(id));
    // The decision is kept (history is not rewritten); only its use stops.
    expect(await usability(entryAgeIds[0])).toMatchObject({ basis: "human_review", review_status: "approved", source_usable: false, usable: false });
    const r = await readiness();
    expect(r.entry_age_usable).toBe(0);
    expect(r.decided_without_usable_source).toBeGreaterThanOrEqual(entryAgeIds.length);
    expect(r.blockers).toEqual(expect.arrayContaining(["entry_age_not_usable", "open_hard_conditions"]));
  });

  it("blocks a new human or machine publish once the only usable entry age lost its source", async () => {
    await approveAll(entryAgeIds);
    const request = { product_version_id: versionId, reviewer_id: ADMIN, note: "synthetic human publish" };
    for (const id of entryAgeIds) await retire(await evidenceDocs(id));
    expect(await call("product_version_publish_apply", request)).toBe("invalid_state");
    expect(await call("product_version_machine_publish_apply", { product_version_id: versionId, policy_version: "mv-1", note: "x" })).toBe("not_ready");
    expect((await q("select status from public.product_versions where id = $1", [versionId]))[0].status).not.toBe("published");
  });

  it("takes an already published version out under the existing rule: entry_age_not_usable", async () => {
    await approveAll(entryAgeIds);
    expect(await call("product_version_publish_apply", { product_version_id: versionId, reviewer_id: ADMIN, note: "synthetic human publish" })).toBe("accepted");
    expect((await readiness()).blockers).not.toContain("entry_age_not_usable");
    for (const id of entryAgeIds) await retire(await evidenceDocs(id));
    // Still published (nothing is rewritten), but the shared rule now reports the blocker the loader excludes on
    // (READINESS_EXCLUDES in server/productCatalog.ts), and the view the loader reads marks the fact unusable.
    expect((await q("select status from public.product_versions where id = $1", [versionId]))[0].status).toBe("published");
    expect((await readiness()).blockers).toContain("entry_age_not_usable");
    const [row] = await q("select readiness from public.product_version_readiness_status where product_version_id = $1", [versionId]);
    expect(row.readiness.blockers).toContain("entry_age_not_usable");
    expect((await usability(entryAgeIds[0])).usable).toBe(false);
  });

  it("keeps a fact usable while another evidence document of it is still usable", async () => {
    await approveAll([entryAgeIds[0]]);
    const [doc] = await evidenceDocs(entryAgeIds[0]);
    const [{ product_id }] = await q("select product_id from public.product_versions where id = $1", [versionId]);
    const [{ id: second }] = await q(
      "insert into public.product_documents (product_id, product_version_id, document_type, language, source_url, sha256) values ($1, $2, 'product_brochure', 'zh-HK', 'https://www.manulife.com.hk/synthetic/second.pdf', $3) returning id",
      [product_id, versionId, "d".repeat(64)]);
    await db.query("insert into public.product_fact_evidence (product_fact_id, product_document_id, page_number, evidence_text) values ($1, $2, 2, '合成證據')", [entryAgeIds[0], second]);
    await retire([doc]);
    expect((await usability(entryAgeIds[0])).usable).toBe(true);
    await retire([second]);
    expect((await usability(entryAgeIds[0])).usable).toBe(false);
  });

  it("does not count evidence on an unofficial or unhashed document", async () => {
    await approveAll([entryAgeIds[0]]);
    const docs = await evidenceDocs(entryAgeIds[0]);
    // Each problem alone takes the only source away. Constraints allow these states (e.g. sha256 still being fetched).
    const before = await q("select id, source_url, sha256 from public.product_documents where id = any($1)", [docs]);
    for (const change of [
      "update public.product_documents set source_url = 'https://mirror.example.test/a.pdf' where id = any($1)",
      "update public.product_documents set sha256 = null where id = any($1)",
    ]) {
      await db.query(change, [docs]);
      expect((await usability(entryAgeIds[0])).source_usable).toBe(false);
      for (const d of before) await db.query("update public.product_documents set source_url = $2, sha256 = $3 where id = $1", [d.id, d.source_url, d.sha256]);
      expect((await usability(entryAgeIds[0])).source_usable).toBe(true);
    }
  });

  it("uses the same official-domain rule as the loader", async () => {
    const website = "https://www.manulife.com.hk";
    const cases = [
      "https://www.manulife.com.hk/a.pdf", "https://manulife.com.hk/a.pdf", "https://docs.manulife.com.hk/a.pdf", "https://WWW.MANULIFE.COM.HK/a.pdf",
      "https://www.manulife.com.hk:443/a.pdf", "http://www.manulife.com.hk/a.pdf", "https://manulife.com.hk.evil.test/a.pdf",
      "https://evilmanulife.com.hk/a.pdf", "https://user@www.manulife.com.hk/a.pdf", "https://www.manulife.com.hk", "not a url",
    ];
    for (const url of cases) {
      const [{ ok }] = await q("select public.product_official_url($1, $2) as ok", [url, website]);
      expect([url, ok]).toEqual([url, isOfficialUrl(url, new URL(website).hostname)]);
    }
  });
});
