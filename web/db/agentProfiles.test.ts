// Agent profile DB foundation (#49), PGlite only, synthetic ids. No Supabase project is touched.
// agent_profiles is the only authorization source of truth; every change goes through a service_role function and is
// audited in agent_profile_events in the same transaction, enforced by the database in both directions.
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import { AGENT_TABLES, createDatabase } from "./testDatabase.ts";

const ADMIN = "00000000-0000-4000-8000-0000000000a1";
const ADMIN2 = "00000000-0000-4000-8000-0000000000a2";
const MANAGER = "00000000-0000-4000-8000-0000000000b1";
const AGENT = "00000000-0000-4000-8000-0000000000c1";
const NEWCOMER = "00000000-0000-4000-8000-0000000000c2"; // an auth user without a profile yet
const GHOST = "00000000-0000-4000-8000-0000000000ff"; // not in auth.users
const AUTH_USERS = [ADMIN, ADMIN2, MANAGER, AGENT, NEWCOMER];

const RPCS = [
  "agent_profile_bootstrap_admin", "agent_profile_create", "agent_profile_set_role", "agent_profile_set_status",
  "agent_profile_set_display_name",
];
const TRIGGER_FUNCTIONS = [
  "agent_profiles_guard", "agent_profile_events_guard", "agent_profiles_no_truncate", "agent_profiles_audit",
  "agent_profile_events_match_profile",
];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type Failure = { code: string; message: string };
let db: PGlite;

const failure = (error: unknown): Failure => ({
  code: (error as { code?: string }).code ?? "unknown",
  message: (error as { message?: string }).message ?? String(error),
});

/** Statements run as `role` in ONE transaction (one Data API request is one of these). Rows of each, or the failure. */
async function inTransaction(role: string, ...statements: Array<[string, unknown[]?]>): Promise<Json[][] | Failure> {
  await db.exec(`set role ${role}`);
  try {
    return await db.transaction(async (tx) => {
      const results: Json[][] = [];
      for (const [sql, params] of statements) results.push((await tx.query<Json>(sql, params ?? [])).rows);
      return results;
    });
  } catch (error) {
    return failure(error);
  } finally {
    await db.exec("reset role");
  }
}
const asService = (...statements: Array<[string, unknown[]?]>) => inTransaction("service_role", ...statements);
const asOwner = (...statements: Array<[string, unknown[]?]>) => inTransaction("postgres", ...statements);
const rpcSql = (fn: string, request: Record<string, unknown>): [string, unknown[]] =>
  [`select public.${fn}($1::jsonb) as r`, [JSON.stringify(request)]];
const rpc = (fn: string, request: Record<string, unknown>, role = "service_role") => inTransaction(role, rpcSql(fn, request));
const ok = async (fn: string, request: Record<string, unknown>) => {
  const result = await rpc(fn, request);
  if (!Array.isArray(result)) throw new Error(`${fn} failed: ${result.code} ${result.message}`);
  return result[0][0].r;
};
/** The refusal code of a function call: 'agent_profile:<code>' → <code>; otherwise the SQLSTATE. */
const refusal = async (fn: string, request: Record<string, unknown>, role = "service_role") => {
  const result = await rpc(fn, request, role);
  if (Array.isArray(result)) return "ok";
  return /^agent_profile:([a-z_]+)$/.exec(result.message)?.[1] ?? result.code;
};
const expectFailure = (result: Json[][] | Failure, code: string, message?: RegExp) => {
  expect(Array.isArray(result), JSON.stringify(result)).toBe(false);
  expect((result as Failure).code).toBe(code);
  if (message) expect((result as Failure).message).toMatch(message);
};

const profile = async (id: string) =>
  (await db.query<Json>("select * from public.agent_profiles where user_id = $1", [id])).rows[0];
const events = async (id?: string) =>
  (await db.query<Json>(
    `select user_id, action, actor_id, old_value, new_value, reason from public.agent_profile_events
     ${id ? "where user_id = $1" : ""} order by seq`, id ? [id] : [])).rows;
const snapshot = async () => ({
  profiles: (await db.query("select * from public.agent_profiles order by user_id")).rows,
  events: (await db.query("select * from public.agent_profile_events order by seq")).rows,
});

/** A direct event insert (as the Data API could send it) and a direct rename. */
const event = "insert into public.agent_profile_events (user_id, action, actor_id, old_value, new_value, reason) values ($1, $2, $3, $4, $5, $6)";
const rename = (id: string, name: string): [string, unknown[]] => ["update public.agent_profiles set display_name = $2 where user_id = $1", [id, name]];

const bootstrap = () => ok("agent_profile_bootstrap_admin", { user_id: ADMIN, display_name: "Synthetic Admin" });
const create = (user_id: string, role: string, display_name = `Synthetic ${role}`, actor_id = ADMIN) =>
  ok("agent_profile_create", { actor_id, user_id, display_name, role });
/** ADMIN (bootstrap), ADMIN2, MANAGER and AGENT, all active. */
async function team() {
  await bootstrap();
  await create(ADMIN2, "admin");
  await create(MANAGER, "manager");
  await create(AGENT, "agent");
}

describe.each([
  ["with Supabase default grants", true],
  ["without default grants", false],
])("agent profiles in a project %s", (_label, defaultGrants) => {
  beforeEach(async () => {
    db = await createDatabase(defaultGrants, { withSeed: false });
    for (const id of AUTH_USERS) await db.query("insert into auth.users (id) values ($1)", [id]);
  }, 60_000);

  describe("schema", () => {
    it("bootstrap creates a valid active admin with no creator and nothing disabled", async () => {
      const result = await bootstrap();
      expect(result.profile).toMatchObject({
        user_id: ADMIN, display_name: "Synthetic Admin", role: "admin", status: "active",
        created_by: null, disabled_at: null, disabled_by: null,
      });
      expect(result.event_seq).toBeTypeOf("number");
      const row = await profile(ADMIN);
      expect(row.created_at).toEqual(row.updated_at);
      // No email or other personal data is copied from auth.users.
      const { rows } = await db.query<{ column_name: string }>(
        "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'agent_profiles' order by ordinal_position");
      expect(rows.map((r) => r.column_name)).toEqual([
        "user_id", "display_name", "role", "status", "created_at", "created_by", "updated_at", "disabled_at", "disabled_by",
      ]);
    });

    it("role and status are constrained by the database", async () => {
      await bootstrap();
      expect(await refusal("agent_profile_create", { actor_id: ADMIN, user_id: AGENT, display_name: "X", role: "superuser" })).toBe("invalid_request");
      expect(await refusal("agent_profile_set_status", { actor_id: ADMIN, user_id: ADMIN2, status: "suspended" })).toBe("invalid_request");
      // Directly, with a matching event, so only the constraint can refuse it.
      expectFailure(await asService(
        ["insert into public.agent_profiles (user_id, display_name, role, created_by) values ($1, 'X', 'superuser', $2)", [AGENT, ADMIN]],
        ["insert into public.agent_profile_events (user_id, action, actor_id, new_value) values ($1, 'created', $2, 'superuser')", [AGENT, ADMIN]],
      ), "23514", /agent_profiles_role_check/);
      await create(AGENT, "agent");
      expectFailure(await asService(["update public.agent_profiles set status = 'suspended' where user_id = $1", [AGENT]]),
        "23514", /agent_profiles_status_check/);
    });

    it("display_name is trimmed, 1 to 100 characters and has no control characters", async () => {
      await bootstrap();
      for (const name of ["", "   ", "x".repeat(101), "line\nbreak"]) {
        expect(await refusal("agent_profile_create", { actor_id: ADMIN, user_id: AGENT, display_name: name, role: "agent" }), name).toBe("invalid_request");
      }
      expect(await refusal("agent_profile_create", { actor_id: ADMIN, user_id: AGENT, display_name: 7, role: "agent" })).toBe("invalid_request");
      // The function trims; 100 characters is the limit.
      expect((await create(AGENT, "agent", `  ${"名".repeat(100)}  `)).profile.display_name).toBe("名".repeat(100));
      for (const name of ["", " padded", "x".repeat(101), "tab\there"]) {
        expectFailure(await asService(["update public.agent_profiles set display_name = $2 where user_id = $1", [AGENT, name]]),
          "23514", /agent_profiles_display_name_check/);
      }
    });

    it("disabled_at, disabled_by and status stay consistent", async () => {
      await team();
      // Raw constraints (triggers off): disabled needs disabled_at and disabled_by, active needs neither.
      await db.exec("set session_replication_role = replica");
      try {
        for (const [status, at, by] of [["disabled", null, ADMIN], ["disabled", "now()", null], ["active", "now()", ADMIN], ["disabled", "now()", AGENT]]) {
          const result = await asOwner([
            `update public.agent_profiles set status = $2, disabled_at = ${at === null ? "null" : at}, disabled_by = $3 where user_id = $1`,
            [AGENT, status, by],
          ]);
          expectFailure(result, "23514", /agent_profiles_check/);
        }
      } finally {
        await db.exec("set session_replication_role = origin");
      }
      // Through the guard: disabled_at / disabled_by never change without status, and a new profile starts active.
      expectFailure(await asService(["update public.agent_profiles set disabled_at = now() where user_id = $1", [AGENT]]),
        "23514", /change only with status/);
      expectFailure(await asService(
        ["insert into public.agent_profiles (user_id, display_name, created_by, status, disabled_at, disabled_by) values ($1, 'X', $2, 'disabled', now(), $2)", [NEWCOMER, ADMIN]],
      ), "23514", /starts active/);
    });

    it("references auth.users: a profile needs an auth user, and an auth user with a profile cannot be deleted", async () => {
      await bootstrap();
      expect(await refusal("agent_profile_create", { actor_id: ADMIN, user_id: GHOST, display_name: "Ghost", role: "agent" })).toBe("23503");
      expectFailure(await asOwner(["delete from auth.users where id = $1", [ADMIN]]), "23001", /agent_profiles_user_id_fkey/); // restrict_violation
      // An auth user without a profile is not affected.
      expect(await asOwner(["delete from auth.users where id = $1", [NEWCOMER]])).toEqual([[]]);
      // Every user / profile foreign key is ON DELETE RESTRICT ('r').
      const { rows } = await db.query<{ table: string; column: string; target: string; on_delete: string }>(`
        select src.relname as table, a.attname as column, tn.nspname || '.' || tgt.relname as target, c.confdeltype as on_delete
        from pg_constraint c
        join pg_class src on src.oid = c.conrelid
        join pg_class tgt on tgt.oid = c.confrelid
        join pg_namespace tn on tn.oid = tgt.relnamespace
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
        where c.contype = 'f' and src.relnamespace = 'public'::regnamespace and src.relname = any($1) order by 1, 2`, [AGENT_TABLES]);
      expect(rows).toEqual([
        { table: "agent_profile_events", column: "actor_id", target: "public.agent_profiles", on_delete: "r" },
        { table: "agent_profile_events", column: "user_id", target: "public.agent_profiles", on_delete: "r" },
        { table: "agent_profiles", column: "created_by", target: "public.agent_profiles", on_delete: "r" },
        { table: "agent_profiles", column: "disabled_by", target: "public.agent_profiles", on_delete: "r" },
        { table: "agent_profiles", column: "user_id", target: "auth.users", on_delete: "r" },
      ]);
    });

    it("profiles are never deleted or truncated", async () => {
      await team();
      const before = await snapshot();
      expectFailure(await asService(["delete from public.agent_profiles where user_id = $1", [AGENT]]), "42501");
      expectFailure(await asService(["truncate public.agent_profiles cascade"]), "42501");
      expectFailure(await asOwner(["delete from public.agent_profiles where user_id = $1", [AGENT]]), "23514", /never deleted/);
      expectFailure(await asOwner(["truncate public.agent_profiles cascade"]), "23514", /never truncated/);
      expect(await snapshot()).toEqual(before);
    });

    it("user_id, created_at and created_by never change", async () => {
      await team();
      for (const set of [`user_id = '${NEWCOMER}'`, "created_at = now() - interval '1 day'", `created_by = '${ADMIN2}'`]) {
        expectFailure(await asService([`update public.agent_profiles set ${set} where user_id = $1`, [AGENT]]), "23514", /never change/);
      }
    });
  });

  describe("permissions", () => {
    it.each(["anon", "authenticated"])("%s cannot select, insert, update, delete or truncate either table", async (role) => {
      await team();
      for (const table of AGENT_TABLES) {
        for (const sql of [`select * from public.${table}`, `update public.${table} set user_id = user_id`,
          `delete from public.${table}`, `truncate public.${table} cascade`]) {
          expectFailure(await inTransaction(role, [sql]), "42501");
        }
      }
      expectFailure(await inTransaction(role, ["insert into public.agent_profiles (user_id, display_name, created_by) values ($1, 'X', $2)", [NEWCOMER, ADMIN]]), "42501");
      expectFailure(await inTransaction(role, ["insert into public.agent_profile_events (user_id, action, actor_id, new_value) values ($1, 'created', $2, 'agent')", [AGENT, ADMIN]]), "42501");
    });

    it.each(["anon", "authenticated"])("%s cannot execute any agent profile function", async (role) => {
      expect(await refusal("agent_profile_bootstrap_admin", { user_id: ADMIN, display_name: "X" }, role)).toBe("42501");
      await bootstrap();
      const requests: Record<string, Record<string, unknown>> = {
        agent_profile_create: { actor_id: ADMIN, user_id: AGENT, display_name: "X", role: "admin" },
        agent_profile_set_role: { actor_id: ADMIN, user_id: ADMIN, role: "agent" },
        agent_profile_set_status: { actor_id: ADMIN, user_id: ADMIN, status: "disabled", reason: "x" },
        agent_profile_set_display_name: { actor_id: ADMIN, user_id: ADMIN, display_name: "Y" },
      };
      const before = await snapshot();
      for (const [fn, request] of Object.entries(requests)) expect(await refusal(fn, request, role), fn).toBe("42501");
      expect(await snapshot()).toEqual(before);
    });

    it("service_role reads both tables, writes profiles without DELETE and events without UPDATE / DELETE / TRUNCATE", async () => {
      await team();
      const { rows } = await db.query<{ table: string; role: string; privilege: string; granted: boolean }>(`
        select t.name as table, r.role, p.privilege, has_table_privilege(r.role, ('public.' || t.name)::regclass, p.privilege) as granted
        from unnest($1::text[]) t(name)
        cross join (values ('anon'), ('authenticated'), ('service_role')) r(role)
        cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) p(privilege)`,
      [AGENT_TABLES]);
      const granted = rows.filter((r) => r.granted).map((r) => `${r.role} ${r.privilege} ${r.table}`).sort();
      expect(granted).toEqual([
        "service_role INSERT agent_profile_events", "service_role INSERT agent_profiles",
        "service_role SELECT agent_profile_events", "service_role SELECT agent_profiles",
        "service_role UPDATE agent_profiles",
      ]);
      expect(await asService(["select count(*)::int as n from public.agent_profiles"])).toEqual([[{ n: 4 }]]);
      expectFailure(await asService(["update public.agent_profile_events set reason = 'x'"]), "42501");
      expectFailure(await asService(["delete from public.agent_profile_events"]), "42501");
      expectFailure(await asService(["truncate public.agent_profile_events"]), "42501");
    });

    it("RLS is on with no policies; functions are service_role only, SECURITY INVOKER with an empty search_path", async () => {
      const { rows: tables } = await db.query<{ relname: string; relrowsecurity: boolean }>(
        "select relname, relrowsecurity from pg_class where relnamespace = 'public'::regnamespace and relname = any($1) order by 1", [AGENT_TABLES]);
      expect(tables).toEqual([{ relname: "agent_profile_events", relrowsecurity: true }, { relname: "agent_profiles", relrowsecurity: true }]);
      const { rows: policies } = await db.query("select * from pg_policies where tablename = any($1)", [AGENT_TABLES]);
      expect(policies).toEqual([]);

      const { rows } = await db.query<{ proname: string; pub: boolean; anon: boolean; auth: boolean; svc: boolean; definer: boolean; config: string[] | null }>(
        `select p.proname, has_function_privilege('public', p.oid, 'execute') as pub,
                has_function_privilege('anon', p.oid, 'execute') as anon,
                has_function_privilege('authenticated', p.oid, 'execute') as auth,
                has_function_privilege('service_role', p.oid, 'execute') as svc, p.prosecdef as definer, p.proconfig as config
         from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'agent\\_profile%'`);
      expect(rows.map((r) => r.proname)).toEqual(expect.arrayContaining([...RPCS, ...TRIGGER_FUNCTIONS]));
      for (const row of rows) {
        expect([row.pub, row.anon, row.auth, row.definer], row.proname).toEqual([false, false, false, false]);
        expect(row.config, row.proname).toEqual(['search_path=""']);
        expect(row.svc, row.proname).toBe(!TRIGGER_FUNCTIONS.includes(row.proname));
      }
    });
  });

  describe("audit", () => {
    it("create writes exactly one 'created' event with the actor", async () => {
      await bootstrap();
      const result = await ok("agent_profile_create", { actor_id: ADMIN, user_id: AGENT, display_name: "Agent", role: "agent", reason: "joined" });
      expect(result.profile).toMatchObject({ role: "agent", status: "active", created_by: ADMIN });
      expect(await events(AGENT)).toEqual([
        { user_id: AGENT, action: "created", actor_id: ADMIN, old_value: null, new_value: "agent", reason: "joined" },
      ]);
      // The 'created' event carries the initial display name: every field's chain starts there.
      expect((await db.query<Json>("select initial_display_name from public.agent_profile_events where user_id = $1", [AGENT])).rows)
        .toEqual([{ initial_display_name: "Agent" }]);
    });

    it("a role change writes exactly one event", async () => {
      await team();
      await ok("agent_profile_set_role", { actor_id: ADMIN, user_id: AGENT, role: "manager", reason: "promoted" });
      expect((await profile(AGENT)).role).toBe("manager");
      expect((await events(AGENT)).slice(1)).toEqual([
        { user_id: AGENT, action: "role_changed", actor_id: ADMIN, old_value: "agent", new_value: "manager", reason: "promoted" },
      ]);
    });

    it("disable writes exactly one event and records who and when; enable writes one and clears both", async () => {
      await team();
      const disabled = await ok("agent_profile_set_status", { actor_id: ADMIN2, user_id: AGENT, status: "disabled", reason: "left the company" });
      expect(disabled.profile).toMatchObject({ status: "disabled", disabled_by: ADMIN2 });
      expect(disabled.profile.disabled_at).not.toBeNull();
      expect((await events(AGENT)).slice(1)).toEqual([
        { user_id: AGENT, action: "disabled", actor_id: ADMIN2, old_value: "active", new_value: "disabled", reason: "left the company" },
      ]);
      const enabled = await ok("agent_profile_set_status", { actor_id: ADMIN, user_id: AGENT, status: "active" });
      expect(enabled.profile).toMatchObject({ status: "active", disabled_at: null, disabled_by: null });
      // Who disabled the profile stays in the audit log.
      expect((await events(AGENT)).slice(1)).toEqual([
        { user_id: AGENT, action: "disabled", actor_id: ADMIN2, old_value: "active", new_value: "disabled", reason: "left the company" },
        { user_id: AGENT, action: "enabled", actor_id: ADMIN, old_value: "disabled", new_value: "active", reason: null },
      ]);
    });

    it("a display_name change writes exactly one event, also for a disabled profile and for the admin's own name", async () => {
      await team();
      await ok("agent_profile_set_display_name", { actor_id: ADMIN, user_id: AGENT, display_name: " New Name " });
      expect((await profile(AGENT)).display_name).toBe("New Name");
      expect((await events(AGENT)).slice(1)).toEqual([
        { user_id: AGENT, action: "display_name_changed", actor_id: ADMIN, old_value: "Synthetic agent", new_value: "New Name", reason: null },
      ]);
      await ok("agent_profile_set_status", { actor_id: ADMIN, user_id: AGENT, status: "disabled", reason: "left" });
      await ok("agent_profile_set_display_name", { actor_id: ADMIN, user_id: AGENT, display_name: "Former Agent" });
      await ok("agent_profile_set_display_name", { actor_id: ADMIN, user_id: ADMIN, display_name: "Renamed Admin" });
      expect((await events()).filter((e: Json) => e.action === "display_name_changed")).toHaveLength(3);
      expect(await refusal("agent_profile_set_display_name", { actor_id: ADMIN, user_id: ADMIN, display_name: "Renamed Admin" })).toBe("no_change");
    });

    it("a rolled-back transaction leaves neither a partial profile nor an event", async () => {
      await bootstrap();
      const before = await snapshot();
      expectFailure(await asService(rpcSql("agent_profile_create", { actor_id: ADMIN, user_id: AGENT, display_name: "X", role: "agent" }), ["select 1 / 0"]), "22012");
      expectFailure(await asService(rpcSql("agent_profile_set_display_name", { actor_id: ADMIN, user_id: ADMIN, display_name: "Y" }), ["select 1 / 0"]), "22012");
      expect(await snapshot()).toEqual(before);
    });

    it("a direct profile change without its event is refused at commit", async () => {
      await team();
      const before = await snapshot();
      expectFailure(await asService(["update public.agent_profiles set role = 'admin' where user_id = $1", [AGENT]]), "23514", /needs exactly one matching 'role_changed'/);
      expectFailure(await asService(["update public.agent_profiles set display_name = 'Sneaky' where user_id = $1", [AGENT]]), "23514", /display_name_changed/);
      expectFailure(await asService(["update public.agent_profiles set status = 'disabled', disabled_by = $2 where user_id = $1", [AGENT, ADMIN]]), "23514", /'disabled'/);
      expectFailure(await asService(["insert into public.agent_profiles (user_id, display_name, created_by) values ($1, 'X', $2)", [NEWCOMER, ADMIN]]), "23514", /'created'/);
      // The owner is held to the same rule.
      expectFailure(await asOwner(["update public.agent_profiles set role = 'admin' where user_id = $1", [AGENT]]), "23514");
      expect(await snapshot()).toEqual(before);
    });

    it("an event without its profile change, with the wrong values or twice is refused at commit", async () => {
      await team();
      const before = await snapshot();
      expectFailure(await asService([event, [AGENT, "role_changed", ADMIN, "agent", "admin", null]]), "23514", /does not continue its chain/);
      expectFailure(await asService([event, [AGENT, "disabled", ADMIN, "active", "disabled", "x"]]), "23514", /does not continue its chain/);
      // A second 'created' event for an existing profile.
      expectFailure(await asService([
        "insert into public.agent_profile_events (user_id, action, actor_id, new_value, initial_display_name) values ($1, 'created', $2, 'agent', 'Synthetic agent')",
        [AGENT, ADMIN],
      ]), "23505", /agent_profile_events_one_created/);
      // A 'created' event must carry the initial display name, and only a 'created' event may.
      expectFailure(await asService(["insert into public.agent_profile_events (user_id, action, actor_id, new_value) values ($1, 'created', $2, 'agent')", [NEWCOMER, ADMIN]]),
        "23514", /agent_profile_events_check/);
      expectFailure(await asService([
        "insert into public.agent_profile_events (user_id, action, actor_id, old_value, new_value, initial_display_name) values ($1, 'role_changed', $2, 'agent', 'manager', 'X')",
        [AGENT, ADMIN],
      ]), "23514", /agent_profile_events_check/);
      // Wrong values next to a real change.
      expectFailure(await asService(
        ["update public.agent_profiles set role = 'manager' where user_id = $1", [AGENT]],
        [event, [AGENT, "role_changed", ADMIN, "agent", "admin", null]],
      ), "23514");
      // The disabling actor on the event must be the one on the profile.
      expectFailure(await asService(
        ["update public.agent_profiles set status = 'disabled', disabled_by = $2 where user_id = $1", [AGENT, ADMIN]],
        [event, [AGENT, "disabled", ADMIN2, "active", "disabled", "x"]],
      ), "23514");
      // Two events for one change.
      expectFailure(await asService(
        ["update public.agent_profiles set role = 'manager' where user_id = $1", [AGENT]],
        [event, [AGENT, "role_changed", ADMIN, "agent", "manager", null]],
        [event, [AGENT, "role_changed", ADMIN, "agent", "manager", null]],
      ), "23514");
      // An actor that is not an active admin, and a missing actor outside bootstrap.
      expectFailure(await asService(
        ["update public.agent_profiles set role = 'admin' where user_id = $1", [AGENT]],
        [event, [AGENT, "role_changed", MANAGER, "agent", "admin", null]],
      ), "23514", /active admin/);
      expectFailure(await asService(
        ["update public.agent_profiles set display_name = 'Y' where user_id = $1", [AGENT]],
        [event, [AGENT, "display_name_changed", null, "Synthetic agent", "Y", null]],
      ), "23514");
      // A change made inside a savepoint fails closed.
      expectFailure(await asService(
        ["savepoint s"],
        ["update public.agent_profiles set role = 'manager' where user_id = $1", [AGENT]],
        [event, [AGENT, "role_changed", ADMIN, "agent", "manager", null]],
        ["release savepoint s"],
      ), "23514");
      expect(await snapshot()).toEqual(before);
    });

    it("a direct change with exactly one matching event passes: the rule is consistency, enforced at commit", async () => {
      await team();
      expect(Array.isArray(await asService(
        ["insert into public.agent_profile_events (user_id, action, actor_id, old_value, new_value) values ($1, 'role_changed', $2, 'agent', 'manager')", [AGENT, ADMIN]],
        ["update public.agent_profiles set role = 'manager' where user_id = $1", [AGENT]],
      ))).toBe(true);
      expect((await profile(AGENT)).role).toBe("manager");
    });

    it("events reject UPDATE, DELETE and TRUNCATE, even by the owner", async () => {
      await team();
      const before = await snapshot();
      expectFailure(await asOwner(["update public.agent_profile_events set reason = 'rewritten'"]), "23514", /append-only/);
      expectFailure(await asOwner(["delete from public.agent_profile_events"]), "23514", /append-only/);
      expectFailure(await asOwner(["truncate public.agent_profile_events"]), "23514", /never truncated/);
      expect(await snapshot()).toEqual(before);
    });
  });

  // Every event must record a transition this transaction really made: it continues its field's chain (old_value =
  // the previous event's value for that field) and the profile now holds its new_value (review M1).
  describe("audit chain", () => {
    it("1. a rename with an invented role_changed is refused (the profile already had that role)", async () => {
      await team();
      const before = await snapshot();
      expectFailure(await asService(
        rename(MANAGER, "Manager 2"),
        [event, [MANAGER, "display_name_changed", ADMIN, "Synthetic manager", "Manager 2", null]],
        [event, [MANAGER, "role_changed", ADMIN, "agent", "manager", null]],
      ), "23514", /'role_changed' event .* does not continue its chain/);
      expect(await snapshot()).toEqual(before);
    });

    it("2. a rename with an invented 'enabled' is refused (the profile was never disabled)", async () => {
      await team();
      const before = await snapshot();
      expectFailure(await asService(
        rename(AGENT, "Agent 2"),
        [event, [AGENT, "display_name_changed", ADMIN, "Synthetic agent", "Agent 2", null]],
        [event, [AGENT, "enabled", ADMIN, "disabled", "active", null]],
      ), "23514", /'enabled' event .* does not continue its chain/);
      expect(await snapshot()).toEqual(before);
    });

    it("3. a rename with a duplicate, or a wrong-old second, display_name_changed is refused", async () => {
      await team();
      const before = await snapshot();
      expectFailure(await asService(
        rename(AGENT, "Agent 2"),
        [event, [AGENT, "display_name_changed", ADMIN, "Synthetic agent", "Agent 2", null]],
        [event, [AGENT, "display_name_changed", ADMIN, "Synthetic agent", "Agent 2", null]],
      ), "23514");
      expectFailure(await asService(
        rename(AGENT, "Agent 2"),
        [event, [AGENT, "display_name_changed", ADMIN, "Synthetic agent", "Agent 2", null]],
        [event, [AGENT, "display_name_changed", ADMIN, "Totally Different", "Agent 2", null]],
      ), "23514", /does not continue its chain/);
      // The first rename ever is checked against the name the profile was created with.
      expectFailure(await asService(
        rename(AGENT, "Agent 2"),
        [event, [AGENT, "display_name_changed", ADMIN, "Not The Initial Name", "Agent 2", null]],
      ), "23514");
      expect(await snapshot()).toEqual(before);
    });

    it("4-6. a real role change, disable / enable and rename, each with its correct event, pass (direct SQL)", async () => {
      await team();
      expect(await asService(
        ["update public.agent_profiles set role = 'manager' where user_id = $1", [AGENT]],
        [event, [AGENT, "role_changed", ADMIN, "agent", "manager", null]],
      )).toEqual([[], []]);
      expect(await asService(
        ["update public.agent_profiles set status = 'disabled', disabled_by = $2 where user_id = $1", [AGENT, ADMIN2]],
        [event, [AGENT, "disabled", ADMIN2, "active", "disabled", "left"]],
      )).toEqual([[], []]);
      expect(await asService(
        ["update public.agent_profiles set status = 'active' where user_id = $1", [AGENT]],
        [event, [AGENT, "enabled", ADMIN, "disabled", "active", null]],
      )).toEqual([[], []]);
      expect(await asService(rename(AGENT, "Agent 2"), [event, [AGENT, "display_name_changed", ADMIN, "Synthetic agent", "Agent 2", null]]))
        .toEqual([[], []]);
      expect(await profile(AGENT)).toMatchObject({ role: "manager", status: "active", display_name: "Agent 2", disabled_by: null });
    });

    it("7. a matching event may be written before or after the change it records", async () => {
      await team();
      expect(await asService(
        [event, [AGENT, "role_changed", ADMIN, "agent", "manager", null]],
        ["update public.agent_profiles set role = 'manager' where user_id = $1", [AGENT]],
      )).toEqual([[], []]);
      expect((await profile(AGENT)).role).toBe("manager");
    });

    it("8. an invented event that repeats an earlier real change, or targets a profile this transaction did not write, is refused", async () => {
      await team();
      await ok("agent_profile_set_role", { actor_id: ADMIN, user_id: AGENT, role: "manager" });
      const before = await snapshot();
      // agent → manager really happened, but in an earlier transaction: the chain now ends at 'manager'.
      expectFailure(await asService(
        rename(AGENT, "Agent 2"),
        [event, [AGENT, "display_name_changed", ADMIN, "Synthetic agent", "Agent 2", null]],
        [event, [AGENT, "role_changed", ADMIN, "agent", "manager", null]],
      ), "23514", /does not continue its chain/);
      // MANAGER's row is not written in this transaction.
      expectFailure(await asService(
        rename(AGENT, "Agent 2"),
        [event, [AGENT, "display_name_changed", ADMIN, "Synthetic agent", "Agent 2", null]],
        [event, [MANAGER, "display_name_changed", ADMIN, "Synthetic manager", "Synthetic manager 2", null]],
      ), "23514", /does not continue its chain/);
      expect(await snapshot()).toEqual(before);
    });

    it("9-11. a duplicate event for one change, an event alone and a change alone are refused", async () => {
      await team();
      const before = await snapshot();
      expectFailure(await asService(
        ["update public.agent_profiles set status = 'disabled', disabled_by = $2 where user_id = $1", [AGENT, ADMIN]],
        [event, [AGENT, "disabled", ADMIN, "active", "disabled", "left"]],
        [event, [AGENT, "disabled", ADMIN, "active", "disabled", "left"]],
      ), "23514");
      expectFailure(await asService([event, [AGENT, "display_name_changed", ADMIN, "Synthetic agent", "Agent 2", null]]), "23514", /does not continue its chain/);
      expectFailure(await asService(rename(AGENT, "Agent 2")), "23514", /needs exactly one matching 'display_name_changed'/);
      expect(await snapshot()).toEqual(before);
    });

    it("changing the same field twice in one transaction fails closed; a create and a rename in one transaction chain correctly", async () => {
      await team();
      const before = await snapshot();
      expectFailure(await asService(
        rpcSql("agent_profile_set_role", { actor_id: ADMIN, user_id: MANAGER, role: "admin" }),
        rpcSql("agent_profile_set_role", { actor_id: ADMIN, user_id: MANAGER, role: "agent" }),
      ), "23514");
      expect(await snapshot()).toEqual(before);
      expect(Array.isArray(await asService(
        rpcSql("agent_profile_create", { actor_id: ADMIN, user_id: NEWCOMER, display_name: "New", role: "agent" }),
        rpcSql("agent_profile_set_display_name", { actor_id: ADMIN, user_id: NEWCOMER, display_name: "Newer" }),
      ))).toBe(true);
      expect((await events(NEWCOMER)).map((e: Json) => [e.action, e.old_value, e.new_value])).toEqual([
        ["created", null, "agent"], ["display_name_changed", "New", "Newer"],
      ]);
    });

    it("every profile can be rebuilt from its events alone, from creation", async () => {
      await team();
      const steps: Array<[string, Record<string, unknown>]> = [
        ["agent_profile_set_role", { actor_id: ADMIN, user_id: AGENT, role: "manager" }],
        ["agent_profile_set_display_name", { actor_id: ADMIN2, user_id: AGENT, display_name: "Agent B" }],
        ["agent_profile_set_status", { actor_id: ADMIN, user_id: AGENT, status: "disabled", reason: "left" }],
        ["agent_profile_set_display_name", { actor_id: ADMIN, user_id: AGENT, display_name: "Agent C" }],
        ["agent_profile_set_status", { actor_id: ADMIN2, user_id: AGENT, status: "active" }],
        ["agent_profile_set_role", { actor_id: ADMIN, user_id: AGENT, role: "admin" }],
        ["agent_profile_set_role", { actor_id: ADMIN, user_id: MANAGER, role: "agent" }],
        ["agent_profile_set_status", { actor_id: AGENT, user_id: ADMIN2, status: "disabled", reason: "left" }],
      ];
      for (const [fn, request] of steps) await ok(fn, request);
      const { rows } = await db.query<Json>("select * from public.agent_profile_events order by seq");
      const rebuilt: Record<string, { role: string; status: string; display_name: string }> = {};
      for (const e of rows) {
        if (e.action === "created") {
          expect(rebuilt[e.user_id]).toBeUndefined();
          rebuilt[e.user_id] = { role: e.new_value, status: "active", display_name: e.initial_display_name };
          continue;
        }
        const state = rebuilt[e.user_id];
        const field = e.action === "role_changed" ? "role" : e.action === "display_name_changed" ? "display_name" : "status";
        expect(e.old_value, `${e.seq} ${e.action}`).toBe(state[field]);
        state[field] = e.new_value;
      }
      const { rows: profiles } = await db.query<Json>("select user_id, role, status, display_name from public.agent_profiles");
      expect(profiles).toHaveLength(Object.keys(rebuilt).length);
      for (const p of profiles) expect(rebuilt[p.user_id], p.user_id).toEqual({ role: p.role, status: p.status, display_name: p.display_name });
      // seq is gap-free and in write order.
      expect(rows.map((e: Json) => Number(e.seq))).toEqual(rows.map((_: Json, i: number) => Number(rows[0].seq) + i));
    });
  });

  describe("event order, sequence and actor at commit", () => {
    it("seq is assigned by the database: an INSERT that supplies seq is refused, even OVERRIDING SYSTEM VALUE or by the owner", async () => {
      await team();
      const before = await snapshot();
      const withSeq = "insert into public.agent_profile_events (seq, user_id, action, actor_id, old_value, new_value) values (-1, $1, 'display_name_changed', $2, 'Synthetic agent', 'Agent 2')";
      for (const run of [asService, asOwner]) {
        expectFailure(await run(["update public.agent_profiles set display_name = 'Agent 2' where user_id = $1", [AGENT]], [withSeq, [AGENT, ADMIN]]),
          "23514", /seq is assigned by the database/);
      }
      expect(await snapshot()).toEqual(before);
    });

    it("the event sequence is usable only by service_role (USAGE for nextval), whatever the project's default grants", async () => {
      const { rows } = await db.query<{ role: string; privilege: string; granted: boolean }>(`
        select r.role, p.privilege, has_sequence_privilege(r.role, 'public.agent_profile_events_seq_seq', p.privilege) as granted
        from (values ('anon'), ('authenticated'), ('service_role')) r(role)
        cross join (values ('USAGE'), ('SELECT'), ('UPDATE')) p(privilege)`);
      expect(rows.filter((r) => r.granted).map((r) => `${r.role} ${r.privilege}`)).toEqual(["service_role USAGE"]);
      const { rows: publicGrant } = await db.query<{ granted: boolean }>(
        "select has_sequence_privilege('public', 'public.agent_profile_events_seq_seq', 'USAGE') as granted");
      expect(publicGrant).toEqual([{ granted: false }]);
      for (const role of ["anon", "authenticated", "service_role"]) {
        expectFailure(await inTransaction(role, ["select setval('public.agent_profile_events_seq_seq', 1)"]), "42501");
      }
      for (const role of ["anon", "authenticated"]) {
        expectFailure(await inTransaction(role, ["select nextval('public.agent_profile_events_seq_seq')"]), "42501");
      }
      // service_role still writes events through the functions.
      expect((await bootstrap()).event_seq).toBeTypeOf("number");
    });

    it("an actor who is disabled before the change commits is refused (the event alone was valid when written)", async () => {
      await team();
      const before = await snapshot();
      // Two function calls in one transaction: ADMIN2 changes a role, then ADMIN disables ADMIN2.
      expectFailure(await asService(
        rpcSql("agent_profile_set_role", { actor_id: ADMIN2, user_id: AGENT, role: "manager" }),
        rpcSql("agent_profile_set_status", { actor_id: ADMIN, user_id: ADMIN2, status: "disabled", reason: "left" }),
      ), "23514", /no longer an active admin at commit/);
      // Directly: the event is written while ADMIN2 is active, then ADMIN2 is demoted.
      expectFailure(await asService(
        rename(AGENT, "Agent 2"),
        [event, [AGENT, "display_name_changed", ADMIN2, "Synthetic agent", "Agent 2", null]],
        ["update public.agent_profiles set role = 'manager' where user_id = $1", [ADMIN2]],
        [event, [ADMIN2, "role_changed", ADMIN, "admin", "manager", null]],
      ), "23514", /no longer an active admin at commit/);
      expect(await snapshot()).toEqual(before);
    });

    it("bootstrap rolled back leaves nothing behind, and bootstrap then succeeds", async () => {
      expectFailure(await asService(rpcSql("agent_profile_bootstrap_admin", { user_id: ADMIN, display_name: "Admin" }), ["select 1 / 0"]), "22012");
      expect(await snapshot()).toEqual({ profiles: [], events: [] });
      expectFailure(await asService(rpcSql("agent_profile_bootstrap_admin", { user_id: GHOST, display_name: "Ghost" })), "23503");
      expect(await snapshot()).toEqual({ profiles: [], events: [] });
      expect((await ok("agent_profile_bootstrap_admin", { user_id: ADMIN2, display_name: "Second Try" })).profile)
        .toMatchObject({ user_id: ADMIN2, role: "admin", status: "active", created_by: null });
      expect(await refusal("agent_profile_bootstrap_admin", { user_id: ADMIN, display_name: "Admin" })).toBe("already_bootstrapped");
    });

    // PGlite has one connection, so it cannot run two transactions at once: the concurrent cases (two admins removed
    // at the same time, an actor disabled by another session) are argued in the migration header, not proven here.
    // These run the same rules inside REPEATABLE READ and SERIALIZABLE transactions, where the row locks are taken.
    it.each(["repeatable read", "serializable"])("under %s the last-admin and actor rules still hold", async (level) => {
      await bootstrap();
      await create(ADMIN2, "admin");
      await create(AGENT, "agent");
      const isolation: [string] = [`set transaction isolation level ${level}`];
      expect(Array.isArray(await asService(isolation, rpcSql("agent_profile_set_role", { actor_id: ADMIN, user_id: ADMIN2, role: "manager" })))).toBe(true);
      const before = await snapshot();
      expect(await asService(isolation, rpcSql("agent_profile_set_status", { actor_id: ADMIN, user_id: ADMIN, status: "disabled", reason: "x" })))
        .toMatchObject({ message: "agent_profile:last_admin" });
      expectFailure(await asService(isolation, ["update public.agent_profiles set role = 'agent' where user_id = $1", [ADMIN]]),
        "23514", /last active admin/);
      expect(await snapshot()).toEqual(before);
      expect(Array.isArray(await asService(isolation, rpcSql("agent_profile_set_display_name", { actor_id: ADMIN, user_id: AGENT, display_name: "Agent 2" })))).toBe(true);
    });
  });

  describe("admin rules", () => {
    it("bootstrap works exactly once; a second bootstrap fails, by function or directly", async () => {
      expect(await refusal("agent_profile_create", { actor_id: ADMIN, user_id: ADMIN, display_name: "X", role: "admin" })).toBe("actor_not_authorized");
      await bootstrap();
      expect(await events(ADMIN)).toEqual([
        { user_id: ADMIN, action: "created", actor_id: null, old_value: null, new_value: "admin", reason: null },
      ]);
      const before = await snapshot();
      expect(await refusal("agent_profile_bootstrap_admin", { user_id: ADMIN2, display_name: "Second" })).toBe("already_bootstrapped");
      expect(await refusal("agent_profile_bootstrap_admin", { user_id: ADMIN, display_name: "Again" })).toBe("already_bootstrapped");
      // Directly, with its event: the guard refuses while any profile exists.
      expectFailure(await asService(
        ["insert into public.agent_profiles (user_id, display_name, role) values ($1, 'Second', 'admin')", [ADMIN2]],
        ["insert into public.agent_profile_events (user_id, action, new_value) values ($1, 'created', 'admin')", [ADMIN2]],
      ), "23514", /only possible while there are no profiles/);
      // And with the triggers off, the unique index still allows one bootstrap profile ever.
      await db.exec("set session_replication_role = replica");
      try {
        expectFailure(await asOwner(["insert into public.agent_profiles (user_id, display_name, role) values ($1, 'Second', 'admin')", [ADMIN2]]),
          "23505", /agent_profiles_single_bootstrap/);
      } finally {
        await db.exec("set session_replication_role = origin");
      }
      expect(await snapshot()).toEqual(before);
    });

    it("bootstrap is still refused after every other admin is gone and the first admin is disabled", async () => {
      await team();
      await ok("agent_profile_set_status", { actor_id: ADMIN2, user_id: ADMIN, status: "disabled", reason: "left" });
      expect(await refusal("agent_profile_bootstrap_admin", { user_id: NEWCOMER, display_name: "New" })).toBe("already_bootstrapped");
    });

    it("a bootstrap profile must be an active admin, and the bootstrap event alone has no actor", async () => {
      expectFailure(await asService(
        ["insert into public.agent_profiles (user_id, display_name, role) values ($1, 'X', 'manager')", [ADMIN]],
        ["insert into public.agent_profile_events (user_id, action, new_value) values ($1, 'created', 'manager')", [ADMIN]],
      ), "23514", /must be an admin/);
      expect(await snapshot()).toEqual({ profiles: [], events: [] });
      await bootstrap();
      expectFailure(await asService(
        ["insert into public.agent_profiles (user_id, display_name, role, created_by) values ($1, 'X', 'agent', $2)", [AGENT, ADMIN]],
        ["insert into public.agent_profile_events (user_id, action, new_value) values ($1, 'created', 'agent')", [AGENT]],
      ), "23514", /only the bootstrap/);
    });

    it("rechecks authority after promotion and demotion and preserves attribution across requests", async () => {
      await team();
      const change = "agent_profile_set_role";
      const promoteAgent = { actor_id: MANAGER, user_id: AGENT, role: "manager", reason: "cover" };
      const before = await snapshot();
      expect(await refusal(change, promoteAgent)).toBe("actor_not_authorized");
      expect(await snapshot()).toEqual(before);

      // Separate committed requests, with the same actor ID throughout the handover.
      await ok(change, { actor_id: ADMIN, user_id: MANAGER, role: "admin", reason: "temporary" });
      await ok(change, promoteAgent);
      await ok(change, { actor_id: ADMIN2, user_id: MANAGER, role: "manager", reason: "ended" });
      const after = await snapshot();
      expect(await refusal(change, { ...promoteAgent, role: "agent" })).toBe("actor_not_authorized");
      expect(await refusal("agent_profile_set_status", {
        actor_id: MANAGER, user_id: AGENT, status: "disabled", reason: "expired authority",
      })).toBe("actor_not_authorized");
      expect(await snapshot()).toEqual(after);
      expect((await profile(AGENT)).role).toBe("manager");
      expect((await events()).slice(before.events.length)).toEqual([
        { user_id: MANAGER, action: "role_changed", actor_id: ADMIN, old_value: "manager", new_value: "admin", reason: "temporary" },
        { user_id: AGENT, action: "role_changed", actor_id: MANAGER, old_value: "agent", new_value: "manager", reason: "cover" },
        { user_id: MANAGER, action: "role_changed", actor_id: ADMIN2, old_value: "admin", new_value: "manager", reason: "ended" },
      ]);
    });

    it("rejects an actor who is not an active admin", async () => {
      await team();
      await ok("agent_profile_set_status", { actor_id: ADMIN, user_id: ADMIN2, status: "disabled", reason: "left" });
      const before = await snapshot();
      for (const actor of [MANAGER, AGENT, ADMIN2, NEWCOMER, GHOST]) {
        expect(await refusal("agent_profile_create", { actor_id: actor, user_id: NEWCOMER, display_name: "X", role: "agent" }), actor).toBe("actor_not_authorized");
        expect(await refusal("agent_profile_set_role", { actor_id: actor, user_id: AGENT, role: "admin" }), actor).toBe("actor_not_authorized");
        expect(await refusal("agent_profile_set_status", { actor_id: actor, user_id: AGENT, status: "disabled", reason: "x" }), actor).toBe("actor_not_authorized");
        expect(await refusal("agent_profile_set_display_name", { actor_id: actor, user_id: AGENT, display_name: "X" }), actor).toBe("actor_not_authorized");
      }
      // A direct insert with a non-admin creator is refused too.
      expectFailure(await asService(["insert into public.agent_profiles (user_id, display_name, created_by) values ($1, 'X', $2)", [NEWCOMER, MANAGER]]),
        "23514", /created_by must be an active admin/);
      expect(await snapshot()).toEqual(before);
    });

    it("cannot disable the last active admin", async () => {
      await bootstrap();
      expect(await refusal("agent_profile_set_status", { actor_id: ADMIN, user_id: ADMIN, status: "disabled", reason: "x" })).toBe("last_admin");
      await create(ADMIN2, "admin");
      await ok("agent_profile_set_status", { actor_id: ADMIN, user_id: ADMIN2, status: "disabled", reason: "left" });
      const before = await snapshot();
      expect(await refusal("agent_profile_set_status", { actor_id: ADMIN, user_id: ADMIN, status: "disabled", reason: "x" })).toBe("last_admin");
      // Directly, with its event: the guard refuses.
      expectFailure(await asService(
        ["update public.agent_profiles set status = 'disabled', disabled_by = $1 where user_id = $1", [ADMIN]],
        ["insert into public.agent_profile_events (user_id, action, actor_id, old_value, new_value, reason) values ($1, 'disabled', $1, 'active', 'disabled', 'x')", [ADMIN]],
      ), "23514", /last active admin/);
      expect(await snapshot()).toEqual(before);
    });

    it("cannot demote the last active admin", async () => {
      await bootstrap();
      await create(MANAGER, "manager");
      const before = await snapshot();
      expect(await refusal("agent_profile_set_role", { actor_id: ADMIN, user_id: ADMIN, role: "manager" })).toBe("last_admin");
      expectFailure(await asService(
        ["update public.agent_profiles set role = 'manager' where user_id = $1", [ADMIN]],
        ["insert into public.agent_profile_events (user_id, action, actor_id, old_value, new_value) values ($1, 'role_changed', $2, 'admin', 'manager')", [ADMIN, ADMIN]],
      ), "23514", /last active admin/);
      expect(await snapshot()).toEqual(before);
    });

    it("an admin cannot disable themselves or change their own role, even when another admin exists", async () => {
      await team();
      const before = await snapshot();
      expect(await refusal("agent_profile_set_status", { actor_id: ADMIN, user_id: ADMIN, status: "disabled", reason: "x" })).toBe("self_change");
      expect(await refusal("agent_profile_set_role", { actor_id: ADMIN, user_id: ADMIN, role: "agent" })).toBe("self_change");
      // Directly, with its event: the event's check refuses a self-change, the profile's check a self-disable.
      expectFailure(await asService(
        ["insert into public.agent_profile_events (user_id, action, actor_id, old_value, new_value) values ($1, 'role_changed', $1, 'admin', 'agent')", [ADMIN]],
        ["update public.agent_profiles set role = 'agent' where user_id = $1", [ADMIN]],
      ), "23514", /agent_profile_events_check/);
      expectFailure(await asService(["update public.agent_profiles set status = 'disabled', disabled_by = $1 where user_id = $1", [ADMIN]]),
        "23514", /agent_profiles_check/);
      expect(await snapshot()).toEqual(before);
      // Another admin can.
      await ok("agent_profile_set_role", { actor_id: ADMIN2, user_id: ADMIN, role: "manager" });
      expect((await profile(ADMIN)).role).toBe("manager");
    });

    it("a disabled profile keeps its role until enabled; disabling needs a reason; no-op changes are refused", async () => {
      await team();
      expect(await refusal("agent_profile_set_status", { actor_id: ADMIN, user_id: AGENT, status: "disabled" })).toBe("reason_required");
      expect(await refusal("agent_profile_set_status", { actor_id: ADMIN, user_id: AGENT, status: "disabled", reason: "   " })).toBe("reason_required");
      await ok("agent_profile_set_status", { actor_id: ADMIN, user_id: AGENT, status: "disabled", reason: "left" });
      expect(await refusal("agent_profile_set_role", { actor_id: ADMIN, user_id: AGENT, role: "manager" })).toBe("invalid_state");
      expectFailure(await asService(
        ["update public.agent_profiles set role = 'manager' where user_id = $1", [AGENT]],
        ["insert into public.agent_profile_events (user_id, action, actor_id, old_value, new_value) values ($1, 'role_changed', $2, 'agent', 'manager')", [AGENT, ADMIN]],
      ), "23514", /enable it first/);
      expect(await refusal("agent_profile_set_status", { actor_id: ADMIN, user_id: AGENT, status: "disabled", reason: "again" })).toBe("no_change");
      expect(await refusal("agent_profile_set_role", { actor_id: ADMIN, user_id: MANAGER, role: "manager" })).toBe("no_change");
      await ok("agent_profile_set_status", { actor_id: ADMIN, user_id: AGENT, status: "active" });
      await ok("agent_profile_set_role", { actor_id: ADMIN, user_id: AGENT, role: "manager" });
      // A disabled admin does not count as an active admin.
      await ok("agent_profile_set_status", { actor_id: ADMIN, user_id: ADMIN2, status: "disabled", reason: "left" });
      expect(await refusal("agent_profile_set_role", { actor_id: ADMIN, user_id: ADMIN, role: "agent" })).toBe("last_admin");
    });

    it("requests are validated: unknown fields, malformed ids, missing profiles and duplicate profiles are refused", async () => {
      await team();
      expect(await refusal("agent_profile_create", { actor_id: ADMIN, user_id: NEWCOMER, display_name: "X", role: "agent", created_by: ADMIN })).toBe("invalid_request");
      expect(await refusal("agent_profile_create", { actor_id: ADMIN.toUpperCase(), user_id: NEWCOMER, display_name: "X", role: "agent" })).toBe("invalid_request");
      expect(await refusal("agent_profile_set_role", { actor_id: ADMIN, user_id: NEWCOMER, role: "agent" })).toBe("not_found");
      expect(await refusal("agent_profile_create", { actor_id: ADMIN, user_id: AGENT, display_name: "X", role: "agent" })).toBe("profile_exists");
      expect(await refusal("agent_profile_set_status", { actor_id: ADMIN, user_id: AGENT, status: "disabled", reason: "x".repeat(501) })).toBe("invalid_request");
      expect(await rpc("agent_profile_create", [] as unknown as Record<string, unknown>)).toMatchObject({ code: "P0001" });
    });
  });
});
