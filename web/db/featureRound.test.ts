// The generated SQL of a brochure-feature data-apply round (#85), run against PGlite with the local staged records.
// Local only: the staged records, drafts and generated SQL (data/staging/feature-verify/round, from
// scripts/product_ingestion/verify/feature_round.py) are not in Git, so CI skips this file. It never touches a real
// database; it shows that the files do what the round says: the dry run leaves nothing behind, the apply writes exactly
// the allowlist or nothing, and the rollback takes exactly this round's facts out of use.
import { existsSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "./testDatabase.ts";
import { loadRecords, type RecordsDocument } from "./productFactsLoader.ts";

const repo = new URL("../../", import.meta.url);
const roundDir = new URL("data/staging/feature-verify/round/", repo);
const recordsFile = new URL("data/staging/product-facts/db-records.json", repo);
const present = existsSync(new URL("round.json", roundDir)) && existsSync(recordsFile);
const sql = (name: string) => readFileSync(new URL(name, roundDir), "utf8");
const REVIEWER = "00000000-0000-4000-8000-0000000000c3";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
let db: PGlite;
let round: { insert_drafts: string[]; record_verified: string[]; not_recorded: Record<string, string> };
let products: string[];

const q = async (text: string, params: unknown[] = []) => (await db.query<Json>(text, params)).rows;
const fails = async (text: string) => {
  try {
    await db.exec(text);
    return null;
  } catch (error) {
    return String((error as { message?: string }).message);
  }
};
const state = async () => ({
  facts: (await q("select id from public.product_facts order by id")).map((r) => r.id),
  machine: await q("select product_fact_id, seq, result, verifier_version from public.product_fact_machine_verifications order by seq"),
  versions: await q(`select p.slug, to_jsonb(v) as version, public.product_version_readiness(v.id) as readiness
                       from public.product_versions v join public.products p on p.id = v.product_id where p.slug = any($1) order by p.slug`, [products]),
});
const usable = async (ids: string[]) =>
  (await q("select product_fact_id from public.product_fact_usability where product_fact_id = any($1::uuid[]) and usable order by 1", [ids])).map((r) => r.product_fact_id);
const recordVerdict = (id: string) => {
  // The apply file's own call for this fact, run alone: the same request the round would make.
  const call = sql("3-apply.sql").split("\n").find((line) => line.includes("product_fact_machine_verify_record") && line.includes(`"fact_id": "${id}"`));
  if (!call) throw new Error(`no call for ${id}`);
  return `select ${call.trim().replace(/^perform /, "").replace(/;$/, "")};`;
};

describe.skipIf(!present)("feature data-apply round (#85, local staged records)", () => {
  beforeEach(async () => {
    round = JSON.parse(sql("round.json"));
    const records = JSON.parse(readFileSync(recordsFile, "utf8")) as RecordsDocument & { catalog_batch: { products: Array<{ slug: string }> } };
    products = ["manulife-bright-care-pro", "manuterm"];
    db = await createDatabase(false);
    await loadRecords(db, { ...records, facts: records.facts.filter((f) => products.includes(f.product_slug)) });
    for (const slug of products) await db.query("update public.products set status = 'active' where slug = $1", [slug]);
  }, 120_000);

  it("the checks are read only and the dry run leaves nothing behind", async () => {
    const before = await state();
    expect(await fails(sql("1-precheck.sql"))).toBeNull();
    expect(await fails(sql("2-apply.dryrun.sql"))).toBeNull();
    expect(await fails(sql("5-rollback.dryrun.sql"))).toMatch(/rollback: expected 13 facts whose latest record is verified, found 0/);
    await db.exec("rollback");
    expect(await state()).toEqual(before);
  });

  it("applies exactly the allowlist: drafts created, verified facts usable, nothing else changed", async () => {
    const before = await state();
    expect(await fails(sql("3-apply.sql"))).toBeNull();
    const after = await state();
    expect(after.facts.filter((id: string) => !before.facts.includes(id)).sort()).toEqual([...round.insert_drafts].sort());
    expect(after.machine.map((m: Json) => m.product_fact_id).sort()).toEqual([...round.record_verified].sort());
    expect(after.machine.every((m: Json) => m.result === "verified" && m.verifier_version === "mv-1.2")).toBe(true);
    expect(after.versions).toEqual(before.versions);
    expect(await usable(round.record_verified)).toEqual([...round.record_verified].sort());
    expect(await usable(Object.keys(round.not_recorded))).toEqual([]);
    // Running it again is refused as a whole.
    expect(await fails(sql("3-apply.sql"))).toMatch(/a draft fact id already exists/);
    expect(await state()).toEqual(after);
  });

  it("a failure in the middle rolls back the whole round, drafts included", async () => {
    await db.exec(recordVerdict(round.record_verified.find((id) => !round.insert_drafts.includes(id))!));
    const before = await state();
    expect(await fails(sql("3-apply.sql"))).toMatch(/no_change/);
    expect(await state()).toEqual(before);
  });

  it("refuses a round whose facts a person has already approved", async () => {
    const id = round.record_verified.find((x) => !round.insert_drafts.includes(x))!;
    await db.exec("set role service_role");
    await db.query("select public.product_fact_review_approve($1::jsonb)", [JSON.stringify({ fact_id: id, reviewer_id: REVIEWER, note: "synthetic approval" })]);
    await db.exec("reset role");
    const before = await state();
    expect(await fails(sql("3-apply.sql"))).toMatch(/expected 9 existing needs_review facts, found 8/);
    expect(await state()).toEqual(before);
  });

  it("the rollback takes this round's facts out of use and nothing else, and says so when an approval keeps one", async () => {
    expect(await fails(sql("3-apply.sql"))).toBeNull();
    const applied = await state();
    expect(await fails(sql("6-rollback.sql"))).toBeNull();
    const after = await state();
    expect(await usable(round.record_verified)).toEqual([]);
    expect(after.versions).toEqual(applied.versions);
    expect(after.machine.slice(applied.machine.length).map((m: Json) => m.result)).toEqual(Array(round.record_verified.length).fill("exception"));

    // A human approval made after the apply: the rollback refuses as a whole instead of claiming the fact is out of use.
    db = await createDatabase(false);
    const records = JSON.parse(readFileSync(recordsFile, "utf8")) as RecordsDocument;
    await loadRecords(db, { ...records, facts: records.facts.filter((f) => products.includes(f.product_slug)) });
    expect(await fails(sql("3-apply.sql"))).toBeNull();
    await db.exec("set role service_role");
    await db.query("select public.product_fact_review_approve($1::jsonb)", [JSON.stringify({ fact_id: round.insert_drafts[0], reviewer_id: REVIEWER, note: "synthetic approval" })]);
    await db.exec("reset role");
    const approved = await state();
    expect(await fails(sql("6-rollback.sql"))).toMatch(/1 facts are human-approved/);
    expect(await state()).toEqual(approved);
  }, 120_000);
});
