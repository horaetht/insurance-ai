import type { PGlite } from "@electric-sql/pglite";
import type { AgentAuth } from "../server/auth.ts";
import { initializeLocalCrm, localCrm } from "./crmStore.ts";

// No free text, account identifiers, or amounts accepted from the sandbox.
const premiums = [120000, 80000, 60000, 91000, 35000, 72000, 45000, 90000];
type Row = { owner: number; stage: number; done: boolean; due: string; eligible: boolean; issuedOn: string | null };
type Snapshot = { revision: number; rows: Row[] };
const id = (i: number) => "00000000-0000-4000-8000-00000000010" + i;

function day(s: unknown): s is string {
  return typeof s === "string" && /^(19|20)\d\d-\d\d-\d\d$/.test(s) &&
    Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
}
function valid(input: unknown): input is Snapshot {
  const data = input as Snapshot;
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  return !!data && Number.isSafeInteger(data.revision) && data.revision >= 0 &&
    Array.isArray(data.rows) && data.rows.length === premiums.length &&
    data.rows.every(r => r && Object.keys(r).sort().join() === "done,due,eligible,issuedOn,owner,stage" &&
      [0,1,2].includes(r.owner) && [0,1,2,3].includes(r.stage) && typeof r.done === "boolean" &&
      typeof r.eligible === "boolean" && day(r.due) &&
      (r.stage === 3 ? day(r.issuedOn) && r.issuedOn <= today : r.issuedOn === null));
}

export async function prepareTeam(db: PGlite) {
  await initializeLocalCrm(db);
  await db.exec(`create table if not exists crm_local.workspace (
    owner_id uuid primary key, revision integer not null check (revision > 0), items jsonb not null
  ); revoke all on crm_local.workspace from public;`);
}

export async function teamRequest(db: PGlite, auth: AgentAuth, request: Request): Promise<Response> {
  const reply = (status: number, data: unknown = {}) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
  if (!["GET", "POST"].includes(request.method)) return reply(405);
  const actor = await auth.requireAgent(request).catch(() => null);
  if (!actor) return reply(403);
  const uid = actor.user_id;
  const input: unknown = request.method === "GET" ? undefined : await request.json().catch(() => null);
  if (input !== undefined && !valid(input)) return reply(400);
  return db.transaction(async tx => {
    const current = (await tx.query<Snapshot>(
      "select revision, items as rows from crm_local.workspace where owner_id=$1 for update", [uid]
    )).rows[0] ?? { revision: 0, rows: [] };
    if (input === undefined) return reply(200, current);
    if (input.revision !== current.revision) return reply(409);

    // The enclosing transaction owns the verified identity and every write.
    const crm = localCrm(tx, { requireAgent: async () => actor });
    for (const [i, row] of input.rows.entries()) {
      const caseId = id(i);
      const records = await crm.list(request, caseId);
      const task = records.find(r => r.kind === "followup");
      const policy = records.find(r => r.kind === "policy");
      const state = row.done ? "done" : "open";
      if (!task || task.state !== state || task.dueOn !== row.due) {
        await crm.save(request, { caseId, itemId: caseId, kind: "followup", state,
          dueOn: row.due, expectedRevision: task?.revision ?? 0 });
      }
      // For these fixtures the policy review date follows the next follow-up.
      // Removing an issue from the demo retires its record, retaining history.
      const status = row.stage === 3 ? "active" : "cancelled";
      if ((row.stage === 3 || policy?.state === "active") &&
          (policy?.state !== status || policy?.dueOn !== row.due || current.rows[i]?.issuedOn !== row.issuedOn)) {
        await crm.save(request, { caseId, itemId: caseId, kind: "policy", state: status,
          dueOn: row.due, annualPremiumHkdCents: premiums[i] * 100, expectedRevision: policy?.revision ?? 0 });
      }
    }
    const revision = current.revision + 1;
    await tx.query(`insert into crm_local.workspace(owner_id, revision, items) values ($1,$2,$3)
      on conflict(owner_id) do update set revision=excluded.revision, items=excluded.items`,
      [uid, revision, JSON.stringify(input.rows)]);
    return reply(200, { revision, rows: input.rows });
  });
}
