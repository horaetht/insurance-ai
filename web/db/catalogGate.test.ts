// The browser/server copy of the recommendation gate (src/domain/catalog.ts) must answer exactly like
// public.product_fact_recommendation_gate for every combination of inputs, including missing (null) flags (#64).
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recommendationGate } from "../src/domain/catalog.ts";
import { createDatabase } from "./testDatabase.ts";

let database: PGlite;
beforeAll(async () => {
  database = await createDatabase(false, { withSeed: false });
});
afterAll(async () => {
  await database.close();
});

const STATUSES = ["needs_review", "approved", "rejected", "superseded", null];
const USES = ["hard_filter", "comparison", "explanation_only", "human_review_required", "policy_confirmation_required", null];
const FLAGS = [true, false, null];
const AUTHORITIES = ["contractual", "regulatory", "product_summary", "pricing_reference", "operational_reference", "unclassified", null];

describe("recommendation gate parity", () => {
  it("matches the SQL function on every combination", async () => {
    const { rows } = await database.query<{ s: string | null; u: string | null; h: boolean | null; p: boolean | null; a: string | null; g: string }>(
      `select s, u, h, p, a, public.product_fact_recommendation_gate(s, u, h, p, a) as g
         from unnest($1::text[]) s, unnest($2::text[]) u, unnest($3::boolean[]) h, unnest($3::boolean[]) p, unnest($4::text[]) a`,
      [STATUSES, USES, FLAGS, AUTHORITIES],
    );
    expect(rows).toHaveLength(STATUSES.length * USES.length * FLAGS.length * FLAGS.length * AUTHORITIES.length);
    const mismatches = rows.filter((r) => recommendationGate(r.s, r.u, r.h, r.p, r.a) !== r.g);
    expect(mismatches).toEqual([]);
  });
});
