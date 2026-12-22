// Isolated PGlite prototype. No migration, production connection or public route.
// Only opaque synthetic IDs and structured values. No client names or policy numbers.
import type { PGlite } from "@electric-sql/pglite";
import type { AgentAuth } from "../server/auth.ts";

export async function initializeLocalCrm(db: PGlite) {
  await db.exec(`
    create schema if not exists crm_local;
    revoke all on schema crm_local from public;
    create table if not exists crm_local.history (
      owner_id uuid not null,
      case_id uuid not null,
      kind text not null check (kind in ('followup','policy')),
      item_id uuid not null,
      revision integer not null check (revision > 0),
      recorded_at timestamptz not null default clock_timestamp(),
      state text not null,
      due_on date not null check (due_on between date '1900-01-01' and date '9999-12-31'),
      premium_hkd_cents bigint,
      primary key (owner_id, case_id, kind, item_id, revision),
      check (
        (kind = 'followup' and state in ('open','done') and premium_hkd_cents is null)
        or (kind = 'policy' and state in ('active','lapsed','cancelled')
          and premium_hkd_cents is not null and premium_hkd_cents between 0 and 100000000000)
      )
    );
    revoke all on crm_local.history from public;
  `);
}

type Entry = { caseId: string; itemId: string; expectedRevision: number; dueOn: string } & (
  | { kind: "followup"; state: "open" | "done" }
  | { kind: "policy"; state: "active" | "lapsed" | "cancelled"; annualPremiumHkdCents: number }
);

export interface CrmRevision {
  caseId: string;
  itemId: string;
  kind: Entry["kind"];
  revision: number;
  state: Entry["state"];
  dueOn: string;
  premiumHkdCents: string | null;
  recordedAt: string;
}

const columns = `case_id::text as "caseId", item_id::text as "itemId", kind, revision, state,
  to_char(due_on, 'YYYY-MM-DD') as "dueOn", premium_hkd_cents::text as "premiumHkdCents",
  recorded_at::text as "recordedAt"`;

export function localCrm(db: Pick<PGlite, "query">, auth: AgentAuth) {
  return {
    async save(request: Request, entry: Entry) {
      const { user_id } = await auth.requireAgent(request);
      const { caseId, itemId, kind, expectedRevision, dueOn, state } = entry;
      const cents = entry.kind === "policy" ? entry.annualPremiumHkdCents : null;
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
          !/^\d{4}-\d{2}-\d{2}$/.test(dueOn) ||
          (kind === "policy" && !Number.isSafeInteger(cents))) throw new Error("invalid_crm_entry");

      // A single insert is both the state change and its audit record. A racing
      // editor cannot overwrite history or skip a revision even on a stale read.
      const { rows } = await db.query<CrmRevision>(`
        insert into crm_local.history
          (owner_id, case_id, kind, item_id, revision, state, due_on, premium_hkd_cents)
        select $1::uuid, $2::uuid, $3::text, $4::uuid, $5::integer + 1, $6::text, $7::date, $8::bigint
        where $5::integer = coalesce((
          select max(revision) from crm_local.history
          where owner_id=$1 and case_id=$2 and kind=$3 and item_id=$4
        ), 0)
        on conflict do nothing returning ${columns}
      `, [user_id, caseId, kind, itemId, expectedRevision, state, dueOn, cents]);
      if (!rows.length) throw new Error("crm_revision_conflict");
      return rows[0];
    },

    async list(request: Request, caseId: string, history = false) {
      const { user_id } = await auth.requireAgent(request);
      const { rows } = await db.query<CrmRevision>(`
        select ${columns} from (
          select *, row_number() over (partition by kind, item_id order by revision desc) as rank_no
          from crm_local.history where owner_id=$1 and case_id=$2
        ) versions where $3::boolean or rank_no=1
        order by due_on, kind, item_id, revision
      `, [user_id, caseId, history]);
      return rows;
    },
  };
}
