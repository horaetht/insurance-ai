import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { it, expect } from "vitest";
import type { AgentAuth } from "../server/auth.ts";
import { initializeLocalCrm, localCrm } from "./crmStore.ts";

const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const a = new Request("https://demo.invalid/a");
const b = new Request("https://demo.invalid/b");
const auth: AgentAuth = {
  async requireAgent(request) {
    if (request !== a && request !== b) throw new Error("unauthenticated");
    return { user_id: request === a ? id(1) : id(2), role: "agent", status: "active", display_name: "Demo" };
  },
};
const task = {
  caseId: id(3), itemId: id(4), kind: "followup", state: "open",
  dueOn: "2028-02-29", expectedRevision: 0,
} as const;
const policy = {
  ...task, kind: "policy", state: "active", dueOn: "2029-03-01", annualPremiumHkdCents: 1234567,
} as const;

it("reopens disk-backed history with separate policy and follow-up revisions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "synthetic-crm-"));
  let db = new PGlite(dir);
  try {
    await initializeLocalCrm(db);
    const crm = localCrm(db, auth);
    await crm.save(a, task);
    await crm.save(a, policy);
    await crm.save(a, { ...task, state: "done", expectedRevision: 1 });
    await crm.save(a, { ...policy, state: "lapsed", expectedRevision: 1 });
    await db.close();
    db = new PGlite(dir);
    const reopened = localCrm(db, auth);
    expect(await reopened.list(a, task.caseId)).toMatchObject([
      { state: "done", dueOn: task.dueOn, revision: 2, premiumHkdCents: null },
      { state: "lapsed", dueOn: policy.dueOn, revision: 2, premiumHkdCents: "1234567" },
    ]);
    expect((await reopened.list(a, task.caseId, true)).map(row => row.state))
      .toEqual(["open", "done", "active", "lapsed"]);
    expect(await reopened.list(a, id(5))).toEqual([]);
    expect(await reopened.list(b, task.caseId, true)).toEqual([]);
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);

it("isolates owners and rejects stale, unauthenticated and malformed writes without extra revisions", async () => {
  const db = new PGlite();
  try {
    await initializeLocalCrm(db);
    const crm = localCrm(db, auth);
    const unknown = new Request("https://demo.invalid/unknown");
    await expect(crm.save(unknown, task)).rejects.toThrow("unauthenticated");
    await expect(crm.list(unknown, task.caseId)).rejects.toThrow("unauthenticated");
    await crm.save(a, task);
    await expect(crm.save(b, { ...task, expectedRevision: 1 })).rejects.toThrow("crm_revision_conflict");
    await crm.save(b, task);
    const update = { ...task, expectedRevision: 1, state: "done" } as const;
    const results = await Promise.allSettled([crm.save(a, update), crm.save(a, update)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    await expect(crm.save(a, update)).rejects.toThrow("crm_revision_conflict");
    await expect(crm.save(a, { ...policy, dueOn: "2027-02-29" })).rejects.toThrow();
    await expect(crm.save(a, { ...policy, annualPremiumHkdCents: -1 })).rejects.toThrow();
    await expect(crm.save(a, { ...policy, annualPremiumHkdCents: 0.5 })).rejects.toThrow("invalid_crm_entry");
    expect(await crm.list(a, task.caseId, true)).toHaveLength(2);
    expect(await crm.list(b, task.caseId)).toMatchObject([{ state: "open", revision: 1 }]);
  } finally {
    await db.close();
  }
}, 60000);
