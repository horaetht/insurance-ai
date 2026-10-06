// Product Catalog import functions (#27), run in PGlite as service_role, the role the writer uses. The batch is
// tests/fixtures/catalog/batch.json: exactly what the Python writer builds from the synthetic fixtures
// (tests/test_catalog_writer.py checks that), so both halves of the writer are tested against one contract.
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import { CATALOG_TABLES, FACT_TABLES, PUBLIC_TABLES, asRole, createDatabase } from "./testDatabase.ts";

type Batch = {
  insurer: Record<string, string>;
  products: Array<Record<string, unknown> & { slug: string; documents: Array<Record<string, unknown>> }>;
};
type Plan = Record<string, Array<Record<string, unknown>>> & { insurer: Record<string, string> };

const golden: Batch = JSON.parse(readFileSync(new URL("../../tests/fixtures/catalog/batch.json", import.meta.url), "utf8"));
const batch = (): Batch => structuredClone(golden);

let db: PGlite;

async function call(fn: "plan" | "apply", payload: Batch, role = "service_role"): Promise<Plan | string> {
  const result = await asRole<Array<{ result: Plan }>>(db, role, `select public.product_catalog_${fn}_import($1::jsonb) as result`, [
    JSON.stringify(payload),
  ]);
  return typeof result === "string" ? result : result[0].result;
}

async function counts(): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  for (const table of CATALOG_TABLES) {
    const { rows } = await db.query<{ n: number }>(`select count(*)::int as n from ${table}`);
    result[table] = rows[0].n;
  }
  return result;
}

const actions = (plan: Plan, key: string) => plan[key].map((item) => item.action);
const EMPTY = { insurers: 0, products: 0, product_versions: 0, product_documents: 0, product_sources: 0 };
const AFTER_FIRST_IMPORT = { insurers: 1, products: 2, product_versions: 2, product_documents: 2, product_sources: 4 };

beforeEach(async () => {
  db = await createDatabase(false, { withSeed: false });
}, 60_000);

describe("plan (dry run)", () => {
  it("plans every row on an empty database and writes nothing", async () => {
    const plan = (await call("plan", batch())) as Plan;
    expect(plan.insurer.action).toBe("create");
    expect(actions(plan, "products")).toEqual(["create", "create"]);
    expect(actions(plan, "versions")).toEqual(["create", "create"]);
    expect(actions(plan, "documents")).toEqual(["create", "create"]);
    expect(actions(plan, "sources")).toEqual(["create", "create", "create", "create"]);
    expect(plan.blockers).toEqual([]);
    expect(await counts()).toEqual(EMPTY);
  });

  it("is declared STABLE, so PostgreSQL itself rejects writes inside it", async () => {
    const { rows } = await db.query<{ provolatile: string }>(
      "select provolatile from pg_proc where proname = 'product_catalog_plan_import'",
    );
    expect(rows[0].provolatile).toBe("s");
  });
});

describe("apply", () => {
  it("creates drafts that are never published or approved", async () => {
    await call("apply", batch());
    expect(await counts()).toEqual(AFTER_FIRST_IMPORT);
    const products = await db.query<{ status: string; first_seen_at: string | null; last_seen_at: string | null }>(
      "select status, first_seen_at, last_seen_at from products",
    );
    expect(products.rows.every((row) => row.status === "draft" && row.first_seen_at && row.last_seen_at)).toBe(true);
    const versions = await db.query<{ status: string; approved_by: string | null; approved_at: string | null }>(
      "select status, approved_by, approved_at from product_versions",
    );
    expect(versions.rows.every((row) => row.status === "needs_review" && row.approved_by === null && row.approved_at === null)).toBe(
      true,
    );
    const documents = await db.query<{ linked: boolean; active: boolean; source_url: string }>(
      "select product_version_id is not null as linked, active, source_url from product_documents",
    );
    expect(documents.rows.every((row) => row.linked && row.active && row.source_url.startsWith("https://"))).toBe(true);
  });

  it("is idempotent: a second run creates no duplicates and plans nothing new", async () => {
    await call("apply", batch());
    const second = (await call("apply", batch())) as Plan;
    expect(second.insurer.action).toBe("exists");
    expect(actions(second, "products")).toEqual(["unchanged", "unchanged"]);
    expect(actions(second, "versions")).toEqual(["exists", "exists"]);
    expect(actions(second, "documents")).toEqual(["exists", "exists"]);
    expect(actions(second, "sources")).toEqual(["exists", "exists", "exists", "exists"]);
    expect(await counts()).toEqual(AFTER_FIRST_IMPORT);
  });

  it("reuses the seeded insurer instead of duplicating it", async () => {
    db = await createDatabase(false, { withSeed: true });
    const plan = (await call("apply", batch())) as Plan;
    expect(plan.insurer.action).toBe("exists");
    expect((await counts()).insurers).toBe(1);
  });

  it("updates manifest fields of an existing product but never its reviewed status", async () => {
    await call("apply", batch());
    await db.query("update products set status = 'active' where slug = 'synthetic-saver'");
    const changed = batch();
    changed.products[1].name_en = "Synthetic Saver (renamed)";
    const plan = (await call("apply", changed)) as Plan;
    expect(plan.products[1]).toMatchObject({ action: "update", existing_status: "active" });
    const { rows } = await db.query<{ name_en: string; status: string }>("select name_en, status from products where slug = 'synthetic-saver'");
    expect(rows[0]).toEqual({ name_en: "Synthetic Saver (renamed)", status: "active" });
    expect(await counts()).toEqual(AFTER_FIRST_IMPORT);
  });

  it("leaves the version unresolved rather than inventing one", async () => {
    const unresolved = batch();
    unresolved.products[0].version_label = null;
    const plan = (await call("apply", unresolved)) as Plan;
    expect(plan.versions[0]).toMatchObject({ action: "unresolved", version_label: null });
    const { rows } = await db.query<{ linked: boolean }>(
      "select d.product_version_id is not null as linked from product_documents d join products p on p.id = d.product_id where p.slug = 'synthetic-protector'",
    );
    expect(rows).toEqual([{ linked: false }]);
  });
});

describe("blockers stop the whole batch", () => {
  it("a changed file at an imported source_url is never overwritten", async () => {
    await call("apply", batch());
    const changed = batch();
    changed.products[0].documents[0].sha256 = "3".repeat(64);
    const plan = (await call("plan", changed)) as Plan;
    expect(plan.blockers).toEqual([
      expect.objectContaining({ blocker: "source_url_content_changed", existing_sha256: "1".repeat(64), new_sha256: "3".repeat(64) }),
    ]);
    expect(await call("apply", changed)).toBe("P0001");
    const { rows } = await db.query<{ sha256: string; active: boolean }>("select sha256, active from product_documents order by sha256");
    expect(rows).toEqual([
      { sha256: "1".repeat(64), active: true },
      { sha256: "2".repeat(64), active: true },
    ]);
  });

  it("a document without an official https source_url is refused and nothing is written", async () => {
    for (const sourceUrl of [null, "", "http://www.manulife.com.hk/a.pdf"]) {
      const missing = batch();
      missing.products[1].documents[0].source_url = sourceUrl;
      expect(((await call("plan", missing)) as Plan).blockers[0]).toMatchObject({ blocker: "source_url_missing_or_not_https" });
      expect(await call("apply", missing)).toBe("P0001");
      expect(await counts()).toEqual(EMPTY);
    }
  });

  it("duplicate products or documents within a batch are refused", async () => {
    const duplicated = batch();
    duplicated.products.push(structuredClone(duplicated.products[0]));
    duplicated.products[1].documents.push(structuredClone(duplicated.products[1].documents[0]));
    const blockers = ((await call("plan", duplicated)) as Plan).blockers.map((blocker) => blocker.blocker);
    expect(blockers.sort()).toEqual(["duplicate_document_in_batch", "duplicate_product_in_batch"]);
    expect(await call("apply", duplicated)).toBe("P0001");
    expect(await counts()).toEqual(EMPTY);
  });
});

describe("transaction", () => {
  it("rolls back everything when a later write fails", async () => {
    const failing = batch();
    failing.products[1].documents[0].language = "zh_HK"; // violates the language check on the last document
    expect(((await call("plan", failing)) as Plan).blockers).toEqual([]); // only the database constraint catches it
    expect(await call("apply", failing)).toBe("23514");
    expect(await counts()).toEqual(EMPTY);
  });
});

describe("access", () => {
  it.each(["anon", "authenticated"])("%s cannot execute the import functions", async (role) => {
    db = await createDatabase(true, { withSeed: false }); // with Supabase's default function grants
    expect(await call("plan", batch(), role)).toBe("42501");
    expect(await call("apply", batch(), role)).toBe("42501");
    expect(await counts()).toEqual(EMPTY);
  });

  it("writes only the five catalog tables", async () => {
    const { rows } = await db.query<{ name: string }>(
      "select c.relname as name from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' order by 1",
    );
    expect(rows.map((row) => row.name)).toEqual([...PUBLIC_TABLES].sort());
    await call("apply", batch());
    for (const table of FACT_TABLES) {
      const { rows: counted } = await db.query<{ n: number }>(`select count(*)::int as n from ${table}`);
      expect(counted[0].n, table).toBe(0);
    }
  });
});
