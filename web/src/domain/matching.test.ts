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
  hard_condition: (extra.use ?? "hard_filter_candidate") === "hard_filter_candidate",
  basis: "machine_verification",
  verification: { policy_version: "mv-1", verifier_version: "mv-1.0" },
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
  version: { version_id: "00000000-0000-4000-8000-0000000000f1", version_label: "SYN-1 (01/2026)", status: "published", approved_at: null, publish_basis: "machine_verification" },
  exclusions: [],
  fact_counts: { total: facts.length, approved: 0, needs_review: 0, machine_verified: facts.length, usable: facts.length },
  facts,
  open_conditions: [],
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

  describe("entry age with conditions (#64 review)", () => {
    const conditional = product("cond", "life_protection", [
      fact("entry_age", age(16, 65), { conditions: { level_premium_period_years: 10 } }),
      fact("entry_age", age(16, 55), { conditions: { level_premium_period_years: 20 } }),
    ]);
    const entry = (age: number) => matchProduct(conditional, client({ age })).checks.find((c) => c.id === "entry_age")!;

    it("passes an unconditional range normally", () => {
      const plain = product("plain", "life_protection", [fact("entry_age", age(16, 65))]);
      expect(matchProduct(plain, client({ age: 30 })).status).toBe("eligible");
      expect(matchProduct(plain, client({ age: 30 })).checks.find((c) => c.id === "entry_age")!.outcome).toBe("pass");
    });

    it("does not pass when the age fits every option but the option itself is unconfirmed", () => {
      expect(entry(30).outcome).toBe("partial");
      expect(entry(30).detail).toContain("附帶條件未經確認");
      expect(matchProduct(conditional, client({ age: 30 })).status).toBe("needs_confirmation");
    });

    it("says which option fits when only some do", () => {
      expect(entry(60).outcome).toBe("partial");
      expect(entry(60).detail).toContain("只符合部分選項");
      expect(entry(60).detail).toContain("level_premium_period_years=10");
      expect(entry(60).detail).not.toContain("level_premium_period_years=20");
    });

    it("does not assume the listed options are all there are", () => {
      expect(entry(70).outcome).toBe("manual");
      expect(matchProduct(conditional, client({ age: 70 })).status).toBe("needs_confirmation");
    });

    it("still fails on an unconditional range, and a conditional one cannot override it", () => {
      const mixed = product("mixed", "life_protection", [fact("entry_age", age(18, 60)), fact("entry_age", age(18, 70), { conditions: { plan: "x" } })]);
      expect(matchProduct(mixed, client({ age: 65 })).status).toBe("ineligible");
      expect(matchProduct(mixed, client({ age: 40 })).checks.find((c) => c.id === "entry_age")!.outcome).toBe("partial");
    });
  });

  describe("hard conditions the server could not send (#64 review)", () => {
    const base = [fact("entry_age", age(18, 60)), fact("policy_currency", { currency: "USD" }, { use: "comparison" })];

    it("is never eligible while another current hard condition is still needs_review", () => {
      const pending = product("pending", "life_protection", base, {
        open_conditions: [{ fact_type: "residency_requirement", display_name: "居住要求", reason: "needs_review", count: 2 }],
      });
      const match = matchProduct(pending, client());
      expect(match.checks.find((c) => c.id === "entry_age")!.outcome).toBe("pass");
      expect(match.status).toBe("needs_confirmation");
      const open = match.checks.find((c) => c.outcome === "pending")!;
      expect(open).toMatchObject({ label: "居住要求", facts: [] });
      expect(open.detail).toContain("2 項");
      // The same product without the open condition is eligible: the open condition alone holds it back.
      expect(matchProduct({ ...pending, open_conditions: [] }, client()).status).toBe("eligible");
    });

    it("treats approved conditions without a usable source or not usable as a filter the same way", () => {
      for (const reason of ["no_usable_source", "not_usable_for_filtering"] as const) {
        const match = matchProduct(product("r", "life_protection", base, { open_conditions: [{ fact_type: "entry_age", display_name: "投保年齡", reason, count: 1 }] }), client());
        expect(match.status).toBe("needs_confirmation");
      }
    });

    it("sends an approved hard condition kept for adviser review to a person", () => {
      const review = product("review", "life_protection", [...base, fact("occupation_class", { classes: [1, 2] }, { use: "adviser_review_only", hard_condition: true })]);
      const match = matchProduct(review, client());
      expect(match.status).toBe("needs_confirmation");
      expect(match.checks.find((c) => c.label === "occupation_class")!.outcome).toBe("manual");
      expect(match.reference_facts.map((f) => f.label)).not.toContain("occupation_class");
    });

    it("does not pass a currency offered only under a condition", () => {
      const conditional = product("cur", "life_protection", [fact("entry_age", age(18, 60)), fact("policy_currency", { currency: "USD" }, { use: "comparison", conditions: { plan: "x" } })]);
      expect(matchProduct(conditional, client()).checks.find((c) => c.id === "policy_currency")!.outcome).toBe("partial");
    });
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

describe("verified product attributes (#73)", () => {
  const withAttributes = (extra: CatalogFact[] = []) =>
    product("attr", "life_protection", [
      fact("entry_age", age(18, 60)),
      fact("coverage_term", { type: "whole_of_life" }),
      fact("savings_component", { value: true }),
      fact("issue_region", { options: ["HK", "MO"] }),
      fact("policy_currency", { currency: "USD" }, { use: "comparison" }),
      ...extra,
    ]);

  it("shows verified product attributes as details with sources, so a fully verified product can be eligible", () => {
    const match = matchProduct(withAttributes(), client());
    expect(match.status).toBe("eligible");
    expect(match.checks.map((c) => c.id)).toEqual(["goals", "entry_age", "policy_currency"]);
    expect(match.reference_facts.map((f) => f.label).sort()).toEqual(["coverage_term", "issue_region", "savings_component"]);
    expect(match.reference_facts.every((f) => f.citations.length > 0 && f.basis === "machine_verification")).toBe(true);
  });

  it("still blocks on an attribute that is not verified, or a type with no rule", () => {
    const open = { ...withAttributes(), open_conditions: [{ fact_type: "coverage_term", display_name: "保障年期", reason: "needs_review" as const, count: 1 }] };
    expect(matchProduct(open, client()).status).toBe("needs_confirmation");
    expect(matchProduct(withAttributes([fact("residency_requirement", { stated: true })]), client()).status).toBe("needs_confirmation");
  });

  it("keeps the basis of every cited fact", () => {
    const human = withAttributes().facts.map((f) => (f.fact_type === "entry_age" ? { ...f, basis: "human_review" as const, verification: null } : f));
    const match = matchProduct({ ...withAttributes(), facts: human }, client());
    expect(match.checks.find((c) => c.id === "entry_age")!.facts[0]).toMatchObject({ basis: "human_review", verification: null });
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

describe("payment modes and minimum premiums (#76)", () => {
  it("shows them as verified product details; the budget is never compared with a minimum premium", () => {
    const facts = [
      fact("entry_age", age(0, 80), { conditions: { premium_payment_term: "3_years" } }),
      fact("entry_age", age(0, 75), { conditions: { premium_payment_term: "5_years" } }),
      fact("premium_frequency", { options: ["annual", "monthly"] }, { display_name: null, conditions: { premium_payment_term: "3_years" } }),
      fact("minimum_premium", { options: [{ amount: 315, currency: "USD" }] },
        { display_name: null, use: "adviser_review_only", hard_condition: false, conditions: { premium_payment_term: "3_years", payment_frequency: "monthly" } }),
    ];
    // A budget far below the minimum and one far above: same result, because a budget is not a quotation.
    const low = matchProduct(product("savings", "savings", facts), client({ goals: ["儲蓄增值"], annual_premium_budget: 1, preferred_currency: "USD" }));
    const high = matchProduct(product("savings", "savings", facts), client({ goals: ["儲蓄增值"], annual_premium_budget: 10_000_000, preferred_currency: "USD" }));
    expect(low.status).toBe(high.status);
    expect(low.checks.map((c) => c.id)).toEqual(high.checks.map((c) => c.id));
    expect(low.checks.some((c) => /保費|premium/.test(c.id + c.label))).toBe(false);
    expect(low.limitations).toContain("沒有正式報價：不顯示保費，亦未核對保費是否在預算之內。");
    const byLabel = Object.fromEntries(low.reference_facts.map((f) => [f.label, f.detail]));
    expect(byLabel["保費繳付方式"]).toBe("3年繳費：每年／每月");
    expect(byLabel["最低保費"]).toContain("每期最低保費（每月一期） 315美元");
  });
});
