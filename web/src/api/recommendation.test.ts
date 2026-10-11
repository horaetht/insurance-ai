import { describe, expect, it, vi } from "vitest";
import { blankClient, type ClientProfile } from "../domain/client";
import type { CatalogProduct, CatalogSnapshot } from "../domain/catalog";
import { buildRecommendationReply, type RecommendationReply } from "../domain/recommendation";
import { requestRecommendation } from "./recommendation";
import type { AuthorizedFetch } from "./needsAnalysis";

// Synthetic only.
const product: CatalogProduct = {
  product_id: "00000000-0000-4000-8000-000000000001", slug: "syn-1", name_zh_hk: "合成人壽 A", name_en: null, category: "synthetic", subcategory: "life_protection",
  status: "active", official_product_url: null,
  version: { version_id: "00000000-0000-4000-8000-000000000101", version_label: "SYN-1", status: "published", approved_at: "2026-10-01T00:00:00Z", publish_basis: "human_review" },
  exclusions: [], fact_counts: { total: 2, approved: 2, needs_review: 0, machine_verified: 0, usable: 2 }, open_conditions: [],
  facts: [
    { fact_id: "00000000-0000-4000-8000-000000000011", fact_type: "entry_age", display_name: "投保年齡", fact_aspect: null, value: { min: { value: 18, unit: "years" }, max: { value: 65, unit: "years" } },
      conditions: {}, use: "hard_filter_candidate", hard_condition: true, basis: "human_review", verification: null, conflicts_with: [],
      citations: [{ document_id: "00000000-0000-4000-8000-000000000901", document_type: "product_brochure", source_url: "https://www.example-insurer.test/s.pdf", sha256: "c".repeat(64), page_number: 3, source_section: null, evidence_text: "合成證據：投保年齡" }] },
    { fact_id: "00000000-0000-4000-8000-000000000012", fact_type: "age_basis", display_name: null, fact_aspect: null, value: { value: "age_nearest_birthday" },
      conditions: {}, use: "hard_filter_candidate", hard_condition: true, basis: "human_review", verification: null, conflicts_with: [],
      citations: [{ document_id: "00000000-0000-4000-8000-000000000901", document_type: "product_brochure", source_url: "https://www.example-insurer.test/s.pdf", sha256: "c".repeat(64), page_number: 4, source_section: null, evidence_text: "合成證據：最接近生日" }] },
  ],
};
const SNAPSHOT: CatalogSnapshot = { generated_at: "2026-10-11T00:00:00Z", products: [product] };
const CLIENT: ClientProfile = { ...blankClient(), age: 40, age_basis: "age_nearest_birthday", goals: ["人壽保障"], preferred_currency: "HKD", health_summary: "合成" };

const replying = (body: unknown, status = 200) => vi.fn<AuthorizedFetch>(async () => new Response(JSON.stringify(body), { status }));
const roundTrip = <T>(value: T): T => JSON.parse(JSON.stringify(value));

describe("requestRecommendation", () => {
  it("sends only the profile, as JSON, and accepts a reply that follows from its own catalogue", async () => {
    const reply = await buildRecommendationReply(SNAPSHOT, CLIENT);
    const send = replying({ status: "ok", result: roundTrip(reply) });
    const response = await requestRecommendation(CLIENT, send);
    expect(response).toEqual({ ok: true, reply: roundTrip(reply) });
    const [path, init] = send.mock.calls[0];
    expect(path).toBe("/api/recommendation");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ client: CLIENT });
  });

  it.each<[string, (r: RecommendationReply) => void]>([
    ["a status raised from needs confirmation", (r) => {
      if (r.outcome.kind === "results") r.outcome.recommendation.candidates[0].group = "discuss";
    }],
    ["a reason added to a candidate", (r) => {
      if (r.outcome.kind === "results") r.outcome.recommendation.candidates[0].relevance.push({ ...r.outcome.recommendation.candidates[0].relevance[0], id: "forged", client_text: "保證回報" });
    }],
    ["a fingerprint that does not match", (r) => {
      r.fingerprint = "f".repeat(64);
    }],
    ["an outcome built from another catalogue", (r) => {
      r.snapshot.products[0].facts[0].value = { min: { value: 50, unit: "years" }, max: { value: 65, unit: "years" } };
    }],
    ["another rules version", (r) => {
      r.rules_version = "rec-0";
    }],
  ])("refuses %s", async (_, tamper) => {
    // A product with a hard condition under review: needs confirmation, so it must stay in confirm_first.
    const base = roundTrip(await buildRecommendationReply({ ...SNAPSHOT, products: [{ ...product, open_conditions: [{ fact_type: "residency_requirement", display_name: "居住要求", reason: "needs_review", count: 1 }] }] }, CLIENT));
    tamper(base);
    expect(await requestRecommendation(CLIENT, replying({ status: "ok", result: base }))).toEqual({ ok: false, error: "inconsistent" });
  });

  it("refuses a reply for another profile", async () => {
    const reply = roundTrip(await buildRecommendationReply(SNAPSHOT, { ...CLIENT, age: 41 }));
    expect(await requestRecommendation(CLIENT, replying({ status: "ok", result: reply }))).toEqual({ ok: false, error: "inconsistent" });
  });

  it("refuses a reply whose catalogue breaks the catalogue contract", async () => {
    const reply = roundTrip(await buildRecommendationReply(SNAPSHOT, CLIENT));
    reply.snapshot.products[0].facts[0].citations[0].sha256 = "not-a-hash";
    expect(await requestRecommendation(CLIENT, replying({ status: "ok", result: reply }))).toEqual({ ok: false, error: "malformed" });
  });

  it.each([
    ["bad_request", "rejected_input"], ["payload_too_large", "rejected_input"], ["not_configured", "not_configured"], ["auth_not_configured", "not_configured"],
    ["unavailable", "unavailable"], ["unauthenticated", "session_expired"], ["account_disabled", "account_blocked"], ["forbidden", "account_blocked"],
    ["something_new", "unavailable"],
  ])("maps the server error %s to %s", async (error, expected) => {
    expect(await requestRecommendation(CLIENT, replying({ status: "error", error }, 400))).toEqual({ ok: false, error: expected });
  });

  it("reports a missing session without sending, and a network failure as unavailable", async () => {
    expect(await requestRecommendation(CLIENT, vi.fn<AuthorizedFetch>(async () => null))).toEqual({ ok: false, error: "session_expired" });
    expect(await requestRecommendation(CLIENT, vi.fn<AuthorizedFetch>(async () => { throw new TypeError("network"); }))).toEqual({ ok: false, error: "unavailable" });
  });
});
