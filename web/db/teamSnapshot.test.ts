import { it, expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { prepareTeam, teamRequest } from "./teamSnapshot.ts";
import type { AgentAuth } from "../server/auth.ts";

it("scopes snapshots, rejects stale writes, and rolls back failed multi-case edits", async () => {
  const db = new PGlite();
  const auth: AgentAuth = {
    async requireAgent(request) {
      const token = request.headers.get("authorization");
      if (token !== "a" && token !== "b") throw Error("denied");
      return { user_id: "00000000-0000-4000-8000-00000000000" + token,
        display_name: "demo", role: "agent", status: "active" };
    },
  };
  const send = (authorization: string, data?: unknown) => teamRequest(db, auth,
    new Request("http://localhost/api/local-team", {
      headers: { authorization }, method: data ? "POST" : "GET", body: JSON.stringify(data)
    }));
  const rows = Array.from({ length: 8 }, () => ({
    stage: 1, owner: 0, done: false, eligible: true, issuedOn: null as string | null, due: "2028-02-29"
  }));
  const snapshot = { revision: 0, rows };
  const count = async () => (await db.query("select revision from crm_local.history")).rows.length;
  try {
    await prepareTeam(db);
    expect((await send("unknown", snapshot)).status).toBe(403);
    expect((await send("a", { revision: 0, rows: rows.slice(1) })).status).toBe(400);
    expect((await send("a", snapshot)).status).toBe(200);
    expect((await send("a", snapshot)).status).toBe(409);
    expect(await (await send("b")).json()).toEqual({ revision: 0, rows: [] });
    expect(await count()).toBe(8);
    snapshot.revision = 1;
    rows[0].done = true;
    rows[7].stage = 3;
    rows[7].issuedOn = "2020-01-01";
    await db.exec("alter table crm_local.history add constraint demo_failure check (kind <> 'policy')");
    await expect(send("a", snapshot)).rejects.toThrow();
    expect(await count()).toBe(8);
    expect((await (await send("a")).json()).revision).toBe(1);
    await db.exec("alter table crm_local.history drop constraint demo_failure");
    expect((await send("a", snapshot)).status).toBe(200);
    expect(await count()).toBe(10);
    expect(await (await send("a")).json()).toEqual({ revision: 2, rows });
    rows[7].stage = 1;
    rows[7].issuedOn = null;
    expect((await send("a", { revision: 2, rows })).status).toBe(200);
    expect((await db.query("select state from crm_local.history where kind='policy' order by revision")).rows)
      .toEqual([{state:"active"},{state:"cancelled"}]);
  } finally { await db.close(); }
}, 60000);
