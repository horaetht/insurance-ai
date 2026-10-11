import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { blankClient, type ClientProfile } from "../src/domain/client.ts";
import { buildRecommendationReply, type RecommendationReply } from "../src/domain/recommendation.ts";
import { loadCatalogSnapshot, type CatalogRead } from "./productCatalog.ts";
import { MAX_RECOMMENDATION_BODY_BYTES, handleRecommendationRequest } from "./recommendation.ts";
import { IDS, accessToken, fakeSupabase, signingKey, withBearer, type SigningKey } from "./testAuth.ts";

// Synthetic Data API rows for loadCatalogSnapshot: invented products, ids, URLs and evidence only.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const HOST = "https://www.example-insurer.test";
const NOW = new Date("2026-10-11T09:00:00Z");
const TYPES = [
  { fact_type: "entry_age", category: "eligibility", display_name_zh_hk: "投保年齡", recommendation_use: "hard_filter" },
  { fact_type: "age_basis", category: "eligibility", display_name_zh_hk: "年齡計算方式", recommendation_use: "hard_filter" },
  { fact_type: "residency_requirement", category: "eligibility", display_name_zh_hk: "居住要求", recommendation_use: "hard_filter" },
];

interface SynFact { n: number; type: string; value: unknown; status?: "approved" | "needs_review" }
interface SynProduct { n: number; name: string; subcategory: string; facts: SynFact[]; status?: string }

function catalogRead(products: SynProduct[], fail = false): CatalogRead & { mock: { calls: unknown[][] } } {
  const versionOf = (p: SynProduct) => id(100 + p.n);
  const facts = products.flatMap((p) => p.facts.map((f) => ({ p, f })));
  const approved = facts.filter(({ f }) => (f.status ?? "approved") === "approved");
  return vi.fn<CatalogRead>(async (query) => {
    if (fail) throw new Error("synthetic outage with internal details");
    const table = query.slice(0, query.indexOf("?"));
    if (table === "products") {
      return products.map((p) => ({
        id: id(p.n), slug: `synthetic-${p.n}`, name_en: null, name_zh_hk: p.name, category: "synthetic", subcategory: p.subcategory, status: p.status ?? "active",
        official_product_url: null, insurers: { official_website: HOST },
        product_versions: [{ id: versionOf(p), version_label: `SYN-${p.n}`, status: "published", approved_at: "2026-10-01T00:00:00Z", effective_from: null, effective_to: null, publish_basis: "human_review" }],
      }));
    }
    if (table === "product_fact_types") return TYPES;
    if (table === "product_fact_relations") return [];
    if (table === "product_version_readiness_status") return products.map((p) => ({ product_version_id: versionOf(p), readiness: { blockers: [] } }));
    if (table === "product_fact_usability") {
      return facts.map(({ p, f }) => {
        const ok = (f.status ?? "approved") === "approved";
        return {
          product_fact_id: id(f.n), product_version_id: versionOf(p), fact_type: f.type, category: "eligibility", review_status: f.status ?? "approved",
          recommendation_use: "hard_filter", basis: ok ? "human_review" : null, machine_refuted: false, policy_version: null, verifier_version: null,
          source_usable: ok, gate_use: ok ? "hard_filter_candidate" : null, usable: ok,
        };
      });
    }
    if (table === "product_facts" && query.includes("&id=in.(")) {
      return approved.map(({ p, f }) => ({
        id: id(f.n), product_version_id: versionOf(p), fact_type: f.type, category: "eligibility", fact_aspect: null, value_jsonb: f.value, conditions_jsonb: {},
        source_authority: "product_summary", review_status: "approved",
        product_fact_types: { display_name_zh_hk: null, recommendation_use: "hard_filter", requires_human_review: false, requires_policy_confirmation: false },
        product_fact_evidence: [{
          page_number: 3, source_section: null, evidence_text: `合成證據：${f.type}`,
          product_documents: { id: id(900 + p.n), product_id: id(p.n), document_type: "product_brochure", source_url: `${HOST}/docs/s.pdf`, sha256: "c".repeat(64), active: true },
        }],
      }));
    }
    if (table === "product_facts") return facts.map(({ p, f }) => ({ id: id(f.n), product_version_id: versionOf(p), fact_type: f.type, category: "eligibility", review_status: f.status ?? "approved" }));
    return [];
  });
}

const ageFact = (n: number, min = 18, max = 65): SynFact => ({ n, type: "entry_age", value: { min: { value: min, unit: "years" }, max: { value: max, unit: "years" } } });
const basisFact = (n: number): SynFact => ({ n, type: "age_basis", value: { value: "age_nearest_birthday" } });
const CATALOG: SynProduct[] = [
  { n: 1, name: "合成人壽 A", subcategory: "life_protection", facts: [ageFact(11), basisFact(12)] },
  { n: 2, name: "合成危疾 C", subcategory: "critical_illness", facts: [ageFact(21, 18, 55), basisFact(22), { n: 23, type: "residency_requirement", value: { region: "HK" }, status: "needs_review" }] },
  { n: 3, name: "合成人壽 停售", subcategory: "life_protection", facts: [ageFact(31), basisFact(32)], status: "draft" },
];

const PROFILE: ClientProfile = {
  ...blankClient(), age: 40, age_basis: "age_nearest_birthday", dependents: 2, monthly_income: 60000, monthly_expenses: 42000,
  goals: ["危疾保障", "人壽保障"], preferred_currency: "HKD", health_summary: "合成：無已知病歷", occupation_summary: "合成：私人執業標記",
};

let key: SigningKey;
beforeAll(async () => {
  key = await signingKey("rec-test");
});
afterEach(() => vi.restoreAllMocks());

const setup = () => {
  const fake = fakeSupabase([key]);
  fake.state.profiles.set(IDS.stranger, { user_id: IDS.stranger, display_name: "Synthetic viewer", role: "viewer", status: "active" });
  return fake;
};
const post = async (body: unknown, { sub = IDS.agent, raw, contentType = "application/json", token }: { sub?: string; raw?: string; contentType?: string; token?: string } = {}) =>
  withBearer(token ?? (await accessToken(key, { sub })), { method: "POST", headers: { "content-type": contentType }, body: raw ?? JSON.stringify(body) }, "http://localhost/api/recommendation");
const okReply = async (response: Response) => {
  expect(response.status).toBe(200);
  const body = (await response.json()) as { status: string; result: RecommendationReply };
  expect(body.status).toBe("ok");
  return body.result;
};

describe("POST /api/recommendation: who may call it", () => {
  it("refuses a caller without a token before reading the body or the catalogue", async () => {
    const read = catalogRead(CATALOG);
    const response = await handleRecommendationRequest(new Request("http://localhost/api/recommendation", { method: "POST", body: "{}" }), read, setup().auth);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: "error", error: "unauthenticated" });
    expect(read.mock.calls).toHaveLength(0);
  });

  it.each([
    ["a disabled account", IDS.disabled, 403, "account_disabled"],
    ["a user without a profile", "00000000-0000-4000-8000-0000000000f9", 403, "no_profile"],
    ["a role that is not an agent role", IDS.stranger, 403, "forbidden"],
  ])("refuses %s", async (_, sub, status, error) => {
    const read = catalogRead(CATALOG);
    const response = await handleRecommendationRequest(await post({ client: PROFILE }, { sub }), read, setup().auth);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ status: "error", error });
    expect(read.mock.calls).toHaveLength(0);
  });

  it.each([["agent", IDS.agent], ["manager", IDS.manager], ["admin", IDS.admin]])("serves an active %s", async (_, sub) => {
    await okReply(await handleRecommendationRequest(await post({ client: PROFILE }, { sub }), catalogRead(CATALOG), setup().auth, () => NOW));
  });

  it("answers 405 for anything but POST", async () => {
    const response = await handleRecommendationRequest(new Request("http://localhost/api/recommendation"), catalogRead(CATALOG), setup().auth);
    expect(response.status).toBe(405);
  });
});

describe("POST /api/recommendation: the request", () => {
  it.each([
    ["a forged catalogue next to the profile", { client: PROFILE, catalog: { products: [] } }],
    ["a forged matching result", { client: PROFILE, result: { status: "eligible" } }],
    ["a forged verification status inside the profile", { client: { ...PROFILE, verification: "human_review" } }],
    ["forged product facts inside the profile", { client: { ...PROFILE, facts: [{ fact_type: "entry_age" }] } }],
    ["no profile", {}],
    ["a profile with a negative amount", { client: { ...PROFILE, monthly_income: -1 } }],
  ])("refuses %s as a bad request, without reading the catalogue", async (_, body) => {
    const read = catalogRead(CATALOG);
    const response = await handleRecommendationRequest(await post(body), read, setup().auth);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ status: "error", error: "bad_request" });
    expect(read.mock.calls).toHaveLength(0);
  });

  it("refuses malformed JSON and a non-JSON content type", async () => {
    expect((await handleRecommendationRequest(await post(null, { raw: "{" }), catalogRead(CATALOG), setup().auth)).status).toBe(400);
    expect((await handleRecommendationRequest(await post({ client: PROFILE }, { contentType: "text/plain" }), catalogRead(CATALOG), setup().auth)).status).toBe(400);
  });

  it("accepts the largest profile the contract allows", async () => {
    const text = "合".repeat(1000);
    const largest: ClientProfile = {
      ...PROFILE, residence: text, occupation_summary: text, preferred_currency: text, smoking_status: text, health_summary: text,
      goals: Array.from({ length: 20 }, (_, i) => `${"目".repeat(48)}${String(i).padStart(2, "0")}`),
      existing_coverage_status: "some",
      existing_coverage: Array.from({ length: 30 }, (_, i) => ({ coverage_type: `${"保".repeat(98)}${String(i).padStart(2, "0")}`, source: "personal" as const, sum_assured: 2 ** 52, currency: "HKD" })),
    };
    expect(new TextEncoder().encode(JSON.stringify({ client: largest })).length).toBeLessThan(MAX_RECOMMENDATION_BODY_BYTES);
    await okReply(await handleRecommendationRequest(await post({ client: largest }), catalogRead(CATALOG), setup().auth, () => NOW));
  });

  it("refuses a body over the limit", async () => {
    const raw = JSON.stringify({ client: PROFILE, pad: "x".repeat(MAX_RECOMMENDATION_BODY_BYTES) });
    const response = await handleRecommendationRequest(await post(null, { raw }), catalogRead(CATALOG), setup().auth);
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ status: "error", error: "payload_too_large" });
  });
});

describe("POST /api/recommendation: the result", () => {
  it("is built from the server's own catalogue with the shared rules, and nothing the browser sent changes it", async () => {
    const read = catalogRead(CATALOG);
    const reply = await okReply(await handleRecommendationRequest(await post({ client: PROFILE }), read, setup().auth, () => NOW));
    const expected = await buildRecommendationReply(await loadCatalogSnapshot(catalogRead(CATALOG), NOW), PROFILE);
    expect(reply).toEqual(JSON.parse(JSON.stringify(expected)));
    if (reply.outcome.kind !== "results") throw new Error(reply.outcome.kind);
    // The goal order puts critical illness first, but its open hard condition keeps it to confirm first.
    expect(reply.outcome.recommendation.tiers.map((t) => [t.group, t.product_ids.map((p) => reply.outcome.kind === "results" && reply.outcome.recommendation.candidates.find((c) => c.product_id === p)!.name)]))
      .toEqual([["discuss", ["合成人壽 A"]], ["confirm_first", ["合成危疾 C"]]]);
    // The draft product never reaches matching; the residency condition under review is withheld.
    expect(JSON.stringify(reply.outcome.recommendation)).not.toContain("合成人壽 停售");
    expect(JSON.stringify(reply)).not.toContain('"region":"HK"');
  });

  it("keeps the age gate: an unconfirmed age gives no candidate", async () => {
    const reply = await okReply(await handleRecommendationRequest(await post({ client: { ...PROFILE, age_basis: null } }), catalogRead(CATALOG), setup().auth, () => NOW));
    expect(reply.outcome).toMatchObject({ kind: "age_not_ready", readiness: "age_unconfirmed" });
  });

  it("reports an empty catalogue and a catalogue with nothing usable as results, not errors", async () => {
    const empty = await okReply(await handleRecommendationRequest(await post({ client: PROFILE }), catalogRead([]), setup().auth, () => NOW));
    expect(empty.outcome.kind).toBe("empty_catalog");
    const unusable = await okReply(await handleRecommendationRequest(await post({ client: PROFILE }), catalogRead([CATALOG[2]]), setup().auth, () => NOW));
    expect(unusable.outcome.kind).toBe("no_recommendable_products");
  });

  it("states no candidate as such: nothing is relaxed or substituted", async () => {
    const reply = await okReply(await handleRecommendationRequest(await post({ client: { ...PROFILE, age: 80 } }), catalogRead(CATALOG), setup().auth, () => NOW));
    if (reply.outcome.kind !== "results") throw new Error(reply.outcome.kind);
    expect(reply.outcome.recommendation.candidates).toEqual([]);
    expect(reply.outcome.recommendation.excluded.map((e) => e.why)).toEqual(["ineligible", "ineligible"]);
  });

  it("answers not_configured without a catalogue reader and unavailable when the catalogue cannot be read, logging the code only", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await (await handleRecommendationRequest(await post({ client: PROFILE }), null, setup().auth)).json()).toEqual({ status: "error", error: "not_configured" });
    const response = await handleRecommendationRequest(await post({ client: PROFILE }), catalogRead(CATALOG, true), setup().auth);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: "error", error: "unavailable" });
    const logged = log.mock.calls.flat().join("\n");
    expect(logged).toContain("recommendation error=unavailable");
    for (const secret of ["合成：私人執業標記", "synthetic outage", "60000", "Bearer"]) expect(logged).not.toContain(secret);
  });

  it("writes nothing about the client to the log on success", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    await okReply(await handleRecommendationRequest(await post({ client: PROFILE }), catalogRead(CATALOG), setup().auth, () => NOW));
    expect([...log.mock.calls, ...info.mock.calls]).toEqual([]);
  });
});
