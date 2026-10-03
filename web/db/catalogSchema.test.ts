// Runs every supabase/migrations/*.sql file, plus the dev seed, against an in-process Postgres (PGlite)
// and checks the Product Catalog constraints and access rules. The anon / authenticated / service_role
// roles that Supabase provides are created first so grants and RLS behave as they would there.
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";

const supabaseDir = new URL("../../supabase/", import.meta.url);
const migrationsDir = new URL("migrations/", supabaseDir);
const migrations = readdirSync(migrationsDir)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => ({ name, sql: readFileSync(new URL(name, migrationsDir), "utf8") }));
const seed = readFileSync(new URL("seed.sql", supabaseDir), "utf8");

const CATALOG_TABLES = ["insurers", "products", "product_versions", "product_documents", "product_sources"];
const SHA = "a".repeat(64);

let db: PGlite;
let counter = 0;
const unique = (prefix: string) => `${prefix}-${++counter}`;

async function sqlError(statement: Promise<unknown>): Promise<string> {
  try {
    await statement;
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  }
  throw new Error("expected the statement to fail");
}

async function insertInsurer(): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "insert into insurers (slug, name_en) values ($1, 'Synthetic Insurer') returning id",
    [unique("insurer")],
  );
  return rows[0].id;
}

async function insertProduct(insurerId?: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "insert into products (insurer_id, slug) values ($1, $2) returning id",
    [insurerId ?? (await insertInsurer()), unique("product")],
  );
  return rows[0].id;
}

async function insertVersion(productId: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "insert into product_versions (product_id, version_label) values ($1, $2) returning id",
    [productId, unique("v")],
  );
  return rows[0].id;
}

// defaultGrants: Supabase's usual default privileges, where new public tables are fully granted to all three
// API roles. A project created without "automatically expose new tables" has none; both must behave the same.
async function createDatabase(defaultGrants: boolean): Promise<PGlite> {
  const database = new PGlite();
  await database.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
  `);
  if (defaultGrants) {
    await database.exec("alter default privileges in schema public grant all on tables to anon, authenticated, service_role;");
  }
  for (const migration of migrations) await database.exec(migration.sql);
  await database.exec(seed);
  return database;
}

async function asRole<T>(database: PGlite, role: string, statement: string): Promise<T | string> {
  await database.exec(`set role ${role}`);
  try {
    return (await database.query(statement)).rows as T;
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  } finally {
    await database.exec("reset role");
  }
}

beforeAll(async () => {
  db = await createDatabase(true);
}, 60_000);

describe("catalog migrations", () => {
  it("are named for the Supabase CLI and applied in timestamp order", () => {
    const names = migrations.map((migration) => migration.name);
    for (const name of names) expect(name).toMatch(/^\d{14}_[a-z0-9_]+\.sql$/);
    expect(new Set(names.map((name) => name.slice(0, 14))).size).toBe(names.length);
  });

  it("only create objects: no drop, truncate, or auth schema changes", () => {
    for (const { name, sql } of migrations) {
      const code = sql.replace(/--.*$/gm, "");
      // No DROP or TRUNCATE statements (REVOKE TRUNCATE, a privilege name, is fine).
      expect(code, name).not.toMatch(/(^|;)\s*(drop|truncate)\b/im);
      expect(code, name).not.toMatch(/\bauth\./i);
      expect(code, name).not.toMatch(/\balter\s+table\s+(?!public\.(insurers|products|product_\w+)\b)/i);
    }
  });

  it("seed is idempotent and only adds the Manulife Hong Kong insurer", async () => {
    await db.exec(seed);
    const { rows } = await db.query("select slug, name_en, name_zh_hk from insurers where slug = 'manulife-hk'");
    expect(rows).toEqual([{ slug: "manulife-hk", name_en: "Manulife Hong Kong", name_zh_hk: "宏利香港" }]);
  });

  it("enables RLS on every catalog table", async () => {
    const { rows } = await db.query<{ relname: string; relrowsecurity: boolean }>(
      "select relname, relrowsecurity from pg_class where relnamespace = 'public'::regnamespace and relname = any($1)",
      [CATALOG_TABLES],
    );
    expect(rows.map((row) => row.relname).sort()).toEqual([...CATALOG_TABLES].sort());
    expect(rows.every((row) => row.relrowsecurity)).toBe(true);
  });
});

describe("foreign keys", () => {
  const missing = "00000000-0000-0000-0000-000000000000";

  it("product requires an existing insurer", async () => {
    expect(await sqlError(db.query("insert into products (insurer_id, slug) values ($1, 'x')", [missing]))).toBe("23503");
  });

  it("version, document and source require an existing product", async () => {
    expect(await sqlError(db.query("insert into product_versions (product_id) values ($1)", [missing]))).toBe("23503");
    expect(
      await sqlError(db.query("insert into product_documents (product_id, source_url) values ($1, 'https://x.test/a.pdf')", [missing])),
    ).toBe("23503");
    expect(
      await sqlError(
        db.query("insert into product_sources (product_id, source_type, source_url) values ($1, 'manual', 'note')", [missing]),
      ),
    ).toBe("23503");
  });

  it("a document's version must belong to the same product", async () => {
    const productA = await insertProduct();
    const productB = await insertProduct();
    const versionA = await insertVersion(productA);
    await db.query(
      "insert into product_documents (product_id, product_version_id, source_url) values ($1, $2, 'https://x.test/a.pdf')",
      [productA, versionA],
    );
    expect(
      await sqlError(
        db.query(
          "insert into product_documents (product_id, product_version_id, source_url) values ($1, $2, 'https://x.test/b.pdf')",
          [productB, versionA],
        ),
      ),
    ).toBe("23503");
  });

  it("deleting a referenced insurer or product is restricted", async () => {
    const insurerId = await insertInsurer();
    const productId = await insertProduct(insurerId);
    await insertVersion(productId);
    expect(await sqlError(db.query("delete from insurers where id = $1", [insurerId]))).toBe("23001");
    expect(await sqlError(db.query("delete from products where id = $1", [productId]))).toBe("23001");
  });
});

describe("constraints", () => {
  it("rejects a duplicate product slug within one insurer but allows it across insurers", async () => {
    const insurerId = await insertInsurer();
    await db.query("insert into products (insurer_id, slug) values ($1, 'same-slug')", [insurerId]);
    expect(await sqlError(db.query("insert into products (insurer_id, slug) values ($1, 'same-slug')", [insurerId]))).toBe("23505");
    await db.query("insert into products (insurer_id, slug) values ($1, 'same-slug')", [await insertInsurer()]);
  });

  it("rejects a duplicate insurer slug and malformed slugs", async () => {
    expect(await sqlError(db.query("insert into insurers (slug, name_en) values ('manulife-hk', 'Dup')"))).toBe("23505");
    expect(await sqlError(db.query("insert into insurers (slug, name_en) values ('Has Spaces', 'Bad')"))).toBe("23514");
  });

  it("accepts known document types, defaults to other, and rejects unknown types", async () => {
    const productId = await insertProduct();
    for (const type of ["product_brochure", "policy_provisions", "premium_table", "hospital_list", "other"]) {
      await db.query("insert into product_documents (product_id, document_type, source_url) values ($1, $2, $3)", [
        productId,
        type,
        `https://x.test/${type}.pdf`,
      ]);
    }
    const { rows } = await db.query<{ document_type: string }>(
      "insert into product_documents (product_id, source_url) values ($1, 'https://x.test/unlabelled.pdf') returning document_type",
      [productId],
    );
    expect(rows[0].document_type).toBe("other");
    expect(
      await sqlError(
        db.query("insert into product_documents (product_id, document_type, source_url) values ($1, 'marketing', 'https://x.test/m.pdf')", [
          productId,
        ]),
      ),
    ).toBe("23514");
  });

  it("requires an official source_url for every document (no NULL, no blank)", async () => {
    const productId = await insertProduct();
    expect(await sqlError(db.query("insert into product_documents (product_id) values ($1)", [productId]))).toBe("23502");
    expect(await sqlError(db.query("insert into product_documents (product_id, source_url) values ($1, null)", [productId]))).toBe("23502");
    expect(await sqlError(db.query("insert into product_documents (product_id, source_url) values ($1, '')", [productId]))).toBe("23514");
  });

  it("rejects malformed sha256 values and non-https document URLs", async () => {
    const productId = await insertProduct();
    expect(
      await sqlError(
        db.query("insert into product_documents (product_id, source_url, sha256) values ($1, 'https://x.test/a.pdf', 'ABC')", [productId]),
      ),
    ).toBe("23514");
    expect(
      await sqlError(db.query("insert into product_documents (product_id, source_url) values ($1, 'http://x.test/a.pdf')", [productId])),
    ).toBe("23514");
  });

  it("keeps one active row per document URL but allows inactive history", async () => {
    const productId = await insertProduct();
    const url = "https://x.test/history.pdf";
    await db.query("insert into product_documents (product_id, source_url, sha256, active) values ($1, $2, $3, false)", [
      productId,
      url,
      SHA,
    ]);
    await db.query("insert into product_documents (product_id, source_url, sha256) values ($1, $2, $3)", [productId, url, "b".repeat(64)]);
    expect(await sqlError(db.query("insert into product_documents (product_id, source_url) values ($1, $2)", [productId, url]))).toBe(
      "23505",
    );
  });

  it("rejects unknown product, version and source statuses", async () => {
    const productId = await insertProduct();
    expect(await sqlError(db.query("update products set status = 'retired' where id = $1", [productId]))).toBe("23514");
    expect(await sqlError(db.query("insert into product_versions (product_id, status) values ($1, 'live')", [productId]))).toBe("23514");
    expect(
      await sqlError(
        db.query("insert into product_sources (product_id, source_type, source_url, status) values ($1, 'manual', 'n', 'stale')", [
          productId,
        ]),
      ),
    ).toBe("23514");
    expect(
      await sqlError(db.query("insert into product_sources (product_id, source_type, source_url) values ($1, 'scraper', 'n')", [productId])),
    ).toBe("23514");
  });

  it("only publishes a version with a recorded approval", async () => {
    const versionId = await insertVersion(await insertProduct());
    expect(await sqlError(db.query("update product_versions set status = 'published' where id = $1", [versionId]))).toBe("23514");
    await db.query(
      "update product_versions set status = 'published', approved_by = gen_random_uuid(), approved_at = now() where id = $1",
      [versionId],
    );
  });

  it("rejects an effective_to before effective_from", async () => {
    const productId = await insertProduct();
    expect(
      await sqlError(
        db.query("insert into product_versions (product_id, effective_from, effective_to) values ($1, '2026-02-01', '2026-01-01')", [
          productId,
        ]),
      ),
    ).toBe("23514");
  });

  it("updates updated_at on change", async () => {
    const productId = await insertProduct();
    await db.query("update products set updated_at = '2000-01-01' where id = $1", [productId]);
    await db.query("update products set category = 'synthetic' where id = $1", [productId]);
    const { rows } = await db.query<{ recent: boolean }>("select updated_at > now() - interval '1 minute' as recent from products where id = $1", [
      productId,
    ]);
    expect(rows[0].recent).toBe(true);
  });
});

describe.each([
  ["with Supabase default grants", true],
  ["without default grants", false],
])("access in a project %s", (_label, defaultGrants) => {
  let database: PGlite;
  beforeAll(async () => {
    database = defaultGrants ? db : await createDatabase(false);
  }, 60_000);

  // The same matrix is checked on the remote Development project (docs/SUPABASE.md).
  it("grants exactly SELECT/INSERT/UPDATE/DELETE to service_role and nothing to browser roles", async () => {
    const { rows } = await database.query<{ table: string; role: string; privilege: string; granted: boolean }>(`
      select c.relname as table, r.role, p.privilege, has_table_privilege(r.role, c.oid, p.privilege) as granted
      from pg_class c
      cross join (values ('anon'), ('authenticated'), ('service_role')) r(role)
      cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) p(privilege)
      where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'`);
    expect(rows).toHaveLength(CATALOG_TABLES.length * 3 * 5);
    for (const row of rows) {
      const expected = row.role === "service_role" && row.privilege !== "TRUNCATE";
      expect(row.granted, `${row.role} ${row.privilege} on ${row.table}`).toBe(expected);
    }
  });

  it.each(["anon", "authenticated"])("%s cannot read, write or truncate any catalog table", async (role) => {
    for (const table of CATALOG_TABLES) {
      expect(await asRole(database, role, `select * from ${table}`), table).toBe("42501");
      expect(await asRole(database, role, `update ${table} set updated_at = now()`), table).toBe("42501");
      expect(await asRole(database, role, `delete from ${table}`), table).toBe("42501");
      expect(await asRole(database, role, `truncate ${table}`), table).toBe("42501");
    }
    expect(await asRole(database, role, "insert into insurers (slug, name_en) values ('x', 'x')")).toBe("42501");
  });

  it("service_role cannot truncate any catalog table", async () => {
    for (const table of CATALOG_TABLES) {
      expect(await asRole(database, "service_role", `truncate ${table} cascade`), table).toBe("42501");
    }
  });

  it("service_role (server-side only) can read and write every catalog table", async () => {
    for (const table of CATALOG_TABLES) {
      expect(await asRole(database, "service_role", `select count(*) from ${table}`), table).not.toBe("42501");
    }
    const slug = `grant-check-${defaultGrants}`;
    expect(await asRole(database, "service_role", `insert into insurers (slug, name_en) values ('${slug}', 'Grant check')`)).toEqual([]);
    expect(await asRole(database, "service_role", `update insurers set active = false where slug = '${slug}'`)).toEqual([]);
    expect(await asRole(database, "service_role", `delete from insurers where slug = '${slug}'`)).toEqual([]);
  });

  it("the seed is present", async () => {
    const rows = await asRole<{ slug: string }[]>(database, "service_role", "select slug from insurers where slug = 'manulife-hk'");
    expect(rows).toEqual([{ slug: "manulife-hk" }]);
  });
});
