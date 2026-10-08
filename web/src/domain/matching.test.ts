import { describe, expect, it } from "vitest";
import { blankClient, type ClientProfile } from "./client";
import type { CatalogFact, CatalogProduct, CatalogSnapshot, Citation } from "./catalog";
import { ageWithin, matchCatalog, matchProduct } from "./matching";

// Synthetic catalogue for tests only: invented products, ids, URLs and evidence. Nothing here is a real product fact.
const citation = (page: number, text: string): Citation => ({
  document_id: "00000000-0000-4000-8000-00000000d0c1",
  document_type: "product_brochure",
  source_url: "https://www.example-insurer.test/docs/synthetic.pdf",
  sha256: "a".repeat(64),
  page_number: page,
  source_section: null,
  evidence_text: text,
});

let next = 0;
const fact = (fact_type: string, value: unknown, extra: Partial<CatalogFact> = {}): CatalogFact => ({
  fact_id: `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}`,
  fact_type,
  display_name: fact_type === "entry_age" ? "投保年齡" : fact_type,
  fact_aspect: null,
  value,
  conditions: {},
  use: "hard_filter_candidate",
  conflicts_with: [],
  citations: [citation(3, `合成證據：${fact_type}`)],
  ...extra,
});

const age = (min: number, max: number) => ({ min: { value: min, unit: "years" }, max: { value: max, unit: "years" } });

const product = (slug: string, subcategory: string, facts: CatalogFact[], extra: Partial<CatalogProduct> = {}): CatalogProduct => ({
  product_id: `00000000-0000-4000-8000-${slug.padEnd(12, "0").slice(0, 12).replace(/[^0-9a-f]/g, "0")}`,
  slug,
  name_zh_hk: `合成產品 ${slug}`,
  name_en: null,
  category: "synthetic",
  subcategory,
  status: "active",
  official_product_url: null,
  version: { version_id: "00000000-0000-4000-8000-0000000000f1", version_label: "SYN-1 (01/2026)", status: "published", approved_at: "2026-10-01T00:00:00Z" },
  exclusions: [],
  fact_counts: { total: facts.length, approved: facts.length, needs_review: 0, usable: facts.length },
  facts,
  ...extra,
});

const excluded = (slug: string): CatalogProduct =>
  product(slug, "life_protection", [], { status: "draft", version: null, exclusions: ["product_not_active", "no_published_version"] });

const snapshot = (...products: CatalogProduct[]): CatalogSnapshot => ({ generated_at: "2026-10-08T00:00:00Z", products });

const client = (patch: Partial<ClientProfile> = {}): ClientProfile => ({
  ...blankClient(),
  age: 40,
  goals: ["人壽保障"],
  preferred_currency: "USD",
  annual_premium_budget: 24000,
  health_summary: "合成：無已知病歷",
  ...patch,
});

describe("matching: catalogue states", () => {
  it("reports an empty catalogue", () => {
    expect(matchCatalog(snapshot(), client())).toEqual({ kind: "empty_catalog" });
  });

  it("returns no candidates at all when no product is recommendable", () => {
    const result = matchCatalog(snapshot(excluded("a"), excluded("b")), client());
    expect(result.kind).toBe("no_recommendable_products");
    if (result.kind === "no_recommendable_products") expect(result.unavailable).toHaveLength(2);
  });

  it("allows an empty candidate list instead of relaxing conditions", () => {
    const result = matchCatalog(snapshot(product("term", "life_protection", [fact("entry_age", age(18, 30))])), client({ age: 45 }));
    expect(result).toMatchObject({ kind: "results", candidates: [], ineligible: [{ status: "ineligible" }] });
  });
});

describe("matching: one product", () => {
  const term = product("term", "life_protection", [fact("entry_age", age(18, 60)), fact("policy_currency", { currency: "USD" }, { use: "comparison" })]);

  it("is eligible only when every check passes on approved, cited facts", () => {
    const match = matchProduct(term, client());
    expect(match.status).toBe("eligible");
    expect(match.matched_goals).toEqual(["人壽保障"]);
    const entry = match.checks.find((c) => c.id === "entry_age")!;
    expect(entry.outcome).toBe("pass");
    expect(entry.facts[0].citations[0]).toMatchObject({ page_number: 3, evidence_text: "合成證據：entry_age" });
    expect(match.limitations.join()).toContain("沒有正式報價");
  });

  it("is ineligible when an approved hard condition fails", () => {
    const match = matchProduct(term, client({ age: 70 }));
    expect(match.status).toBe("ineligible");
    expect(match.checks.find((c) => c.id === "entry_age")!.outcome).toBe("fail");
  });

  it("needs confirmation, and asks, when client data is missing", () => {
    const match = matchProduct(term, client({ age: null, preferred_currency: null, goals: [] }));
    expect(match.status).toBe("needs_confirmation");
    expect(match.follow_ups).toEqual(expect.arrayContaining(["客戶年齡", "客戶偏好的保單幣種", "客戶希望處理的保障或財務目標"]));
    expect(match.limitations[0]).toContain("不可視為符合資格");
  });

  it("never passes when the required entry-age fact is missing (unreviewed facts never reach the snapshot)", () => {
    const match = matchProduct(product("noage", "life_protection", [fact("policy_currency", { currency: "USD" }, { use: "comparison" })]), client());
    expect(match.status).toBe("needs_confirmation");
    expect(match.checks.find((c) => c.id === "entry_age")!.outcome).toBe("missing");
  });

  it("never passes a fact in an unresolved conflict", () => {
    const conflicted = product("conflict", "life_protection", [fact("entry_age", age(18, 60), { conflicts_with: ["00000000-0000-4000-8000-000000000999"] })]);
    const match = matchProduct(conflicted, client());
    expect(match.status).toBe("needs_confirmation");
    expect(match.checks.map((c) => c.outcome)).toContain("conflict");
  });

  it("sends a hard condition without a rule to a person instead of passing it", () => {
    const match = matchProduct(product("rule", "life_protection", [fact("entry_age", age(18, 60)), fact("residency_requirement", { stated: true })]), client());
    expect(match.status).toBe("needs_confirmation");
    expect(match.checks.find((c) => c.label === "residency_requirement")!.outcome).toBe("manual");
  });

  it("only partly matches conditional entry ages and says which option fits", () => {
    const conditional = product("cond", "life_protection", [
      fact("entry_age", age(16, 65), { conditions: { level_premium_period_years: 10 } }),
      fact("entry_age", age(16, 55), { conditions: { level_premium_period_years: 20 } }),
    ]);
    const match = matchProduct(conditional, client({ age: 60 }));
    expect(match.status).toBe("needs_confirmation");
    const entry = match.checks.find((c) => c.id === "entry_age")!;
    expect(entry.outcome).toBe("partial");
    expect(entry.detail).toContain("level_premium_period_years=10");
    expect(matchProduct(conditional, client({ age: 70 })).status).toBe("ineligible");
    expect(matchProduct(conditional, client({ age: 30 })).status).toBe("eligible");
  });

  it("flags a currency difference and short-term liquidity needs for confirmation", () => {
    expect(matchProduct(term, client({ preferred_currency: "HKD" })).status).toBe("needs_confirmation");
    const savings = product("save", "savings", [fact("entry_age", age(0, 80))]);
    const match = matchProduct(savings, client({ goals: ["儲蓄增值"], years_until_funds_needed: 2 }));
    expect(match.status).toBe("needs_confirmation");
    expect(match.checks.find((c) => c.id === "liquidity")!.detail).toContain("2 年內");
  });

  it("keeps products unrelated to the recorded goals out of the candidates", () => {
    const result = matchCatalog(snapshot(term, product("ci", "critical_illness", [fact("entry_age", age(18, 60))])), client());
    expect(result).toMatchObject({ kind: "results", candidates: [{ product: { slug: "term" } }], not_relevant: [{ product: { slug: "ci" } }] });
  });

  it("never outputs a premium, return, percentage or score", () => {
    const text = JSON.stringify([matchProduct(term, client()), matchProduct(term, client({ age: null }))].map((m) => [m.checks.map((c) => c.detail), m.limitations, m.follow_ups]));
    expect(text).not.toMatch(/[%％]|score|分數|回報率|保費為|HKD \d|USD \d/);
  });
});

describe("ageWithin", () => {
  it("reads year, month and day bounds and refuses anything else", () => {
    expect(ageWithin({ min: { value: 15, unit: "days" }, max: { value: 65, unit: "years" } }, 0.5)).toBe(true);
    expect(ageWithin({ max: { value: 65, unit: "years" } }, 66)).toBe(false);
    expect(ageWithin({ min: { value: 18, unit: "decades" } }, 30)).toBeNull();
    expect(ageWithin({}, 30)).toBeNull();
    expect(ageWithin("18-65", 30)).toBeNull();
  });
});
