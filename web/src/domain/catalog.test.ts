import { describe, expect, it } from "vitest";
import { isOfficialUrl, parseCatalogSnapshot, recommendationGate } from "./catalog";

// Synthetic snapshot pieces for tests only.
const citation = {
  document_id: "00000000-0000-4000-8000-00000000d0c1",
  document_type: "product_brochure",
  source_url: "https://www.example-insurer.test/synthetic.pdf",
  sha256: "b".repeat(64),
  page_number: 2,
  source_section: null,
  evidence_text: "合成證據",
};
const fact = {
  fact_id: "00000000-0000-4000-8000-000000000001",
  fact_type: "entry_age",
  display_name: "投保年齡",
  fact_aspect: null,
  value: { min: { value: 18, unit: "years" } },
  conditions: {},
  use: "hard_filter_candidate",
  hard_condition: true,
  basis: "machine_verification",
  verification: { policy_version: "mv-1", verifier_version: "mv-1.0" },
  conflicts_with: [],
  citations: [citation],
};
const recommendable = {
  product_id: "00000000-0000-4000-8000-0000000000a1",
  slug: "synthetic-term",
  name_zh_hk: "合成定期",
  name_en: null,
  category: "life",
  subcategory: "life_protection",
  status: "active",
  official_product_url: null,
  version: { version_id: "00000000-0000-4000-8000-0000000000f1", version_label: "SYN", status: "published", approved_at: null, publish_basis: "machine_verification" },
  exclusions: [],
  fact_counts: { total: 1, approved: 0, needs_review: 0, machine_verified: 1, usable: 1 },
  facts: [fact],
  open_conditions: [],
};
const excluded = { ...recommendable, status: "draft", version: null, exclusions: ["product_not_active", "no_published_version"], facts: [] };
const snapshot = (...products: unknown[]) => ({ generated_at: "2026-10-08T00:00:00Z", products });

describe("parseCatalogSnapshot", () => {
  it("accepts a well-formed snapshot", () => {
    expect(parseCatalogSnapshot(snapshot(recommendable, excluded)).ok).toBe(true);
    expect(parseCatalogSnapshot(snapshot()).ok).toBe(true);
  });

  it("refuses a fact without a usable source", () => {
    for (const citations of [[], [{ ...citation, page_number: 0 }], [{ ...citation, evidence_text: " " }], [{ ...citation, sha256: "x" }], [{ ...citation, source_url: "http://x.test/a.pdf" }]]) {
      expect(parseCatalogSnapshot(snapshot({ ...recommendable, facts: [{ ...fact, citations }] })).ok).toBe(false);
    }
  });

  it("refuses blocked facts, facts on an excluded product and a recommendable product without a published version", () => {
    expect(parseCatalogSnapshot(snapshot({ ...recommendable, facts: [{ ...fact, use: "blocked" }] })).ok).toBe(false);
    expect(parseCatalogSnapshot(snapshot({ ...excluded, facts: [fact] })).ok).toBe(false);
    expect(parseCatalogSnapshot(snapshot({ ...recommendable, version: null })).ok).toBe(false);
    expect(parseCatalogSnapshot(snapshot({ ...recommendable, facts: [] })).ok).toBe(false);
    expect(parseCatalogSnapshot(snapshot({ ...recommendable, exclusions: ["made_up"] })).ok).toBe(false);
    expect(parseCatalogSnapshot(snapshot({ ...recommendable, facts: [{ ...fact, hard_condition: undefined }] })).ok).toBe(false);
    // #73: a fact must say how it became usable, and a machine basis must name its policy and verifier.
    expect(parseCatalogSnapshot(snapshot({ ...recommendable, facts: [{ ...fact, basis: "model_confidence" }] })).ok).toBe(false);
    expect(parseCatalogSnapshot(snapshot({ ...recommendable, facts: [{ ...fact, verification: null }] })).ok).toBe(false);
    expect(parseCatalogSnapshot(snapshot({ ...recommendable, facts: [{ ...fact, basis: "human_review", verification: null }] })).ok).toBe(true);
  });

  it("accepts open conditions only as type, reason and a positive count, and only on a recommendable product", () => {
    const open = { fact_type: "residency_requirement", display_name: null, reason: "needs_review", count: 1 };
    expect(parseCatalogSnapshot(snapshot({ ...recommendable, open_conditions: [open] })).ok).toBe(true);
    expect(parseCatalogSnapshot(snapshot({ ...recommendable, open_conditions: undefined })).ok).toBe(false);
    expect(parseCatalogSnapshot(snapshot({ ...recommendable, open_conditions: [{ ...open, reason: "rejected" }] })).ok).toBe(false);
    expect(parseCatalogSnapshot(snapshot({ ...recommendable, open_conditions: [{ ...open, count: 0 }] })).ok).toBe(false);
    expect(parseCatalogSnapshot(snapshot({ ...excluded, open_conditions: [open] })).ok).toBe(false);
    expect(parseCatalogSnapshot({ products: [] }).ok).toBe(false);
  });
});

describe("recommendationGate (mirrors the SQL function; compared exhaustively in web/db/catalogGate.test.ts)", () => {
  it("blocks unapproved facts and unconfirmed policy facts", () => {
    expect(recommendationGate("needs_review", "hard_filter", false, false, "contractual")).toBe("blocked");
    expect(recommendationGate("approved", "hard_filter", false, true, "product_summary")).toBe("blocked");
    expect(recommendationGate("approved", "hard_filter", false, null, "contractual")).toBe("hard_filter_candidate");
    expect(recommendationGate("approved", "hard_filter", null, false, "contractual")).toBe("adviser_review_only");
    expect(recommendationGate("approved", "hard_filter", false, false, "unclassified")).toBe("blocked");
  });
});

describe("isOfficialUrl", () => {
  it("accepts https on the official host or a subdomain only", () => {
    expect(isOfficialUrl("https://www.example-insurer.test/a.pdf", "www.example-insurer.test")).toBe(true);
    expect(isOfficialUrl("https://docs.example-insurer.test/a.pdf", "example-insurer.test")).toBe(true);
    expect(isOfficialUrl("http://www.example-insurer.test/a.pdf", "www.example-insurer.test")).toBe(false);
    expect(isOfficialUrl("https://example-insurer.test.evil.test/a.pdf", "example-insurer.test")).toBe(false);
    expect(isOfficialUrl("https://user:pw@www.example-insurer.test/a.pdf", "example-insurer.test")).toBe(false);
    expect(isOfficialUrl("not a url", "example-insurer.test")).toBe(false);
  });
});
