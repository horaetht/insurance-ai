// Shared PGlite setup for the catalog database tests: every supabase/migrations/*.sql file in order, then the
// dev seed, with the anon / authenticated / service_role roles that Supabase provides and a minimal auth.users.
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const supabaseDir = new URL("../../supabase/", import.meta.url);
const migrationsDir = new URL("migrations/", supabaseDir);

export const migrations = readdirSync(migrationsDir)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => ({ name, sql: readFileSync(new URL(name, migrationsDir), "utf8") }));
export const seed = readFileSync(new URL("seed.sql", supabaseDir), "utf8");
export const CATALOG_TABLES = ["insurers", "products", "product_versions", "product_documents", "product_sources"];
// Product Facts (#31). Every public table must be listed here: the access tests check them all.
export const FACT_TABLES = ["product_fact_types", "product_condition_keys", "product_facts", "product_fact_evidence"];
// Append-only, so service_role has SELECT and INSERT only: review audit log (#33), authority audit log and fact
// relations (#34.2), agent profile audit log (#49).
export const APPEND_ONLY_TABLES = [
  "product_fact_review_events", "product_fact_authority_events", "product_fact_relations", "agent_profile_events",
  "product_catalog_review_events", "product_fact_machine_verifications", "product_version_machine_checks",
  "product_fact_approval_withdrawals",
];
// Never deleted, so service_role has SELECT, INSERT and UPDATE only: agent profiles (#49).
export const NO_DELETE_TABLES = ["agent_profiles"];
export const AGENT_TABLES = ["agent_profiles", "agent_profile_events"];
export const PUBLIC_TABLES = [...CATALOG_TABLES, ...FACT_TABLES, ...APPEND_ONLY_TABLES, ...NO_DELETE_TABLES];

// defaultGrants: Supabase's usual default privileges, where new public tables and functions are granted to all
// three API roles. A project created without "automatically expose new tables" has none; both must behave the same.
export async function createDatabase(defaultGrants: boolean, { withSeed = true } = {}): Promise<PGlite> {
  const database = new PGlite();
  await database.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
    -- Supabase Auth owns auth.users; the migrations only reference its primary key (agent_profiles, #49). Nothing else
    -- of Supabase Auth is modelled, and the API roles get no privilege on it here.
    create schema auth;
    create table auth.users (id uuid primary key);
  `);
  if (defaultGrants) {
    await database.exec(`
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
      alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    `);
  }
  for (const migration of migrations) await database.exec(migration.sql);
  if (withSeed) await database.exec(seed);
  return database;
}

/** Runs one statement as `role`; returns the rows, or the SQLSTATE code if it fails. */
export async function asRole<T>(database: PGlite, role: string, statement: string, params: unknown[] = []): Promise<T | string> {
  await database.exec(`set role ${role}`);
  try {
    return (await database.query(statement, params)).rows as T;
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  } finally {
    await database.exec("reset role");
  }
}
