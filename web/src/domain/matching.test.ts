import { describe, expect, it } from "vitest";
import { blankClient, type ClientProfile } from "./client";
import type { CatalogFact, CatalogProduct, CatalogSnapshot, Citation } from "./catalog";
import { NO_QUOTATION, ageRangeShape, ageWithin, matchCatalog, matchProduct } from "./matching";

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

// Age basis (#5): a reliable entry-age pass or fail needs the client's and the product's basis recorded and equal.
// Tests that assert one add both explicitly with these helpers; elsewhere the basis stays unknown, as in a new interview.
const ageBasisFact = (code = "actual_age", extra: Partial<CatalogFact> = {}) =>
  fact("age_basis", { value: code, label_zh: `合成：${code}` }, { display_name: null, citations: [citation(5, `合成證據：年齡計算方式 ${code}`)], ...extra });
const counted = (patch: Partial<ClientProfile> = {}) => client({ age_basis: "actual_age", ...patch });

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
    const result = matchCatalog(snapshot(product("term", "life_protection", [fact("entry_age", age(18, 30)), ageBasisFact()])), counted({ age: 45 }));
    expect(result).toMatchObject({ kind: "results", candidates: [], ineligible: [{ status: "ineligible" }] });
  });
});

describe("matching: one product", () => {
  const term = product("term", "life_protection", [fact("entry_age", age(18, 60)), fact("policy_currency", { currency: "USD" }, { use: "comparison" }), ageBasisFact()]);

  it("is eligible only when every check passes on approved, cited facts", () => {
    const match = matchProduct(term, counted());
    expect(match.status).toBe("eligible");
    expect(match.matched_goals).toEqual(["人壽保障"]);
    const entry = match.checks.find((c) => c.id === "entry_age")!;
    expect(entry.outcome).toBe("pass");
    expect(entry.facts[0].citations[0]).toMatchObject({ page_number: 3, evidence_text: "合成證據：entry_age" });
    expect(match.limitations).toContain(NO_QUOTATION);
  });

  it("is ineligible when an approved hard condition fails", () => {
    const match = matchProduct(term, counted({ age: 70 }));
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
    // Same age basis and a valid range, so the entry age passes and the rule-less condition alone holds the product back.
    const residency = fact("residency_requirement", { stated: true });
    const match = matchProduct(product("rule", "life_protection", [fact("entry_age", age(18, 60)), residency, ageBasisFact()]), counted());
    expect(match.checks.find((c) => c.id === "entry_age")!.outcome).toBe("pass");
    expect(match.checks.find((c) => c.id === residency.fact_id)).toMatchObject({ label: "residency_requirement", outcome: "manual" });
    expect(match.status).toBe("needs_confirmation");
  });

  describe("entry age with conditions (#64 review)", () => {
    const conditional = product("cond", "life_protection", [
      fact("entry_age", age(16, 65), { conditions: { level_premium_period_years: 10 } }),
      fact("entry_age", age(16, 55), { conditions: { level_premium_period_years: 20 } }),
      ageBasisFact(),
    ]);
    const entry = (age: number) => matchProduct(conditional, counted({ age })).checks.find((c) => c.id === "entry_age")!;

    it("passes an unconditional range normally", () => {
      const plain = product("plain", "life_protection", [fact("entry_age", age(16, 65)), ageBasisFact()]);
      expect(matchProduct(plain, counted({ age: 30 })).status).toBe("eligible");
      expect(matchProduct(plain, counted({ age: 30 })).checks.find((c) => c.id === "entry_age")!.outcome).toBe("pass");
    });

    it("does not pass when the age fits every option but the option itself is unconfirmed", () => {
      expect(entry(30).outcome).toBe("partial");
      expect(entry(30).detail).toContain("附帶條件未經確認");
      expect(matchProduct(conditional, counted({ age: 30 })).status).toBe("needs_confirmation");
    });

    it("says which option fits when only some do", () => {
      expect(entry(60).outcome).toBe("partial");
      expect(entry(60).detail).toContain("只符合部分選項");
      expect(entry(60).detail).toContain("level_premium_period_years=10");
      expect(entry(60).detail).not.toContain("level_premium_period_years=20");
    });

    it("does not assume the listed options are all there are", () => {
      expect(entry(70).outcome).toBe("manual");
      expect(matchProduct(conditional, counted({ age: 70 })).status).toBe("needs_confirmation");
    });

    it("still fails on an unconditional range, and a conditional one cannot override it", () => {
      const mixed = product("mixed", "life_protection", [fact("entry_age", age(18, 60)), fact("entry_age", age(18, 70), { conditions: { plan: "x" } }), ageBasisFact()]);
      expect(matchProduct(mixed, counted({ age: 65 })).status).toBe("ineligible");
      expect(matchProduct(mixed, counted({ age: 40 })).checks.find((c) => c.id === "entry_age")!.outcome).toBe("partial");
    });
  });

  describe("hard conditions the server could not send (#64 review)", () => {
    const base = [fact("entry_age", age(18, 60)), fact("policy_currency", { currency: "USD" }, { use: "comparison" }), ageBasisFact()];

    it("is never eligible while another current hard condition is still needs_review", () => {
      const pending = product("pending", "life_protection", base, {
        open_conditions: [{ fact_type: "residency_requirement", display_name: "居住要求", reason: "needs_review", count: 2 }],
      });
      const match = matchProduct(pending, counted());
      expect(match.checks.find((c) => c.id === "entry_age")!.outcome).toBe("pass");
      expect(match.status).toBe("needs_confirmation");
      const open = match.checks.find((c) => c.outcome === "pending")!;
      expect(open).toMatchObject({ label: "居住要求", facts: [] });
      expect(open.detail).toContain("2 項");
      // The same product without the open condition is eligible: the open condition alone holds it back.
      expect(matchProduct({ ...pending, open_conditions: [] }, counted()).status).toBe("eligible");
    });

    it("treats approved conditions without a usable source or not usable as a filter the same way", () => {
      for (const reason of ["no_usable_source", "not_usable_for_filtering"] as const) {
        const match = matchProduct(product("r", "life_protection", base, { open_conditions: [{ fact_type: "entry_age", display_name: "投保年齡", reason, count: 1 }] }), counted());
        // An open entry-age condition: the usable range cannot confirm the age on its own (#5, option b).
        expect(match.checks.find((c) => c.id === "entry_age")!.outcome).toBe("manual");
        expect(match.checks.find((c) => c.id === `open:entry_age:${reason}`)).toMatchObject({ outcome: "pending", facts: [] });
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
    // Same age basis and valid ranges, so the entry age passes and only the currency or liquidity check is open.
    const hkd = matchProduct(term, counted({ preferred_currency: "HKD" }));
    expect(hkd.checks.find((c) => c.id === "entry_age")!.outcome).toBe("pass");
    expect(hkd.checks.find((c) => c.id === "policy_currency")!.outcome).toBe("partial");
    expect(hkd.status).toBe("needs_confirmation");
    const savings = product("save", "savings", [fact("entry_age", age(0, 80)), ageBasisFact()]);
    const match = matchProduct(savings, counted({ goals: ["儲蓄增值"], years_until_funds_needed: 2 }));
    expect(match.checks.find((c) => c.id === "entry_age")!.outcome).toBe("pass");
    expect(match.checks.find((c) => c.id === "liquidity")).toMatchObject({ outcome: "partial" });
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
      ageBasisFact(),
      ...extra,
    ]);

  it("shows verified product attributes as details with sources, so a fully verified product can be eligible", () => {
    const match = matchProduct(withAttributes(), counted());
    expect(match.status).toBe("eligible");
    expect(match.checks.map((c) => c.id)).toEqual(["goals", "entry_age", "policy_currency"]);
    // The age basis is cited on the entry-age check, not listed again as a product detail.
    expect(match.reference_facts.map((f) => f.label).sort()).toEqual(["coverage_term", "issue_region", "savings_component"]);
    expect(match.checks.find((c) => c.id === "entry_age")!.facts.map((f) => f.label)).toEqual(["投保年齡", "年齡計算方式"]);
    expect(match.reference_facts.every((f) => f.citations.length > 0 && f.basis === "machine_verification")).toBe(true);
  });

  it("still blocks on an attribute that is not verified, or a type with no rule", () => {
    const open = { ...withAttributes(), open_conditions: [{ fact_type: "coverage_term", display_name: "保障年期", reason: "needs_review" as const, count: 1 }] };
    // Same age basis and a valid range: the entry age passes, so each open item alone holds the product back.
    const unverified = matchProduct(open, counted());
    expect(unverified.checks.find((c) => c.id === "entry_age")!.outcome).toBe("pass");
    expect(unverified.checks.find((c) => c.id === "open:coverage_term:needs_review")).toMatchObject({ outcome: "pending" });
    expect(unverified.status).toBe("needs_confirmation");
    const residency = fact("residency_requirement", { stated: true });
    const noRule = matchProduct(withAttributes([residency]), counted());
    expect(noRule.checks.find((c) => c.id === "entry_age")!.outcome).toBe("pass");
    expect(noRule.checks.find((c) => c.id === residency.fact_id)).toMatchObject({ outcome: "manual", detail: "此條件未有自動核對規則，請按原文人工確認。" });
    expect(noRule.status).toBe("needs_confirmation");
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
    expect(low.limitations).toContain(NO_QUOTATION);
    const byLabel = Object.fromEntries(low.reference_facts.map((f) => [f.label, f.detail]));
    expect(byLabel["保費繳付方式"]).toBe("3年繳費：每年／每月");
    expect(byLabel["最低保費"]).toContain("每期最低保費（每月一期） 315美元");
  });
});

describe("liquidity of long-term products (#5)", () => {
  // A long-term product whose other checks all pass, so the liquidity check alone decides the status.
  const savings = (extra: CatalogFact[] = [], subcategory = "savings") =>
    product("save", subcategory, [fact("entry_age", age(0, 80)), fact("policy_currency", { currency: "USD" }, { use: "comparison" }), ageBasisFact(), ...extra]);
  // Same recorded age basis as the product, so the age check is reliable and liquidity alone decides the status.
  const saver = (patch: Partial<ClientProfile> = {}) => counted({ goals: ["儲蓄增值", "退休規劃"], years_until_funds_needed: 15, ...patch });
  const liquidity = (match: ReturnType<typeof matchProduct>) => match.checks.find((c) => c.id === "liquidity");
  const risk = (fact_type: string, use: CatalogFact["use"]) =>
    fact(fact_type, { stated: true }, { display_name: null, use, hard_condition: false, basis: "human_review", verification: null, citations: [citation(9, `合成證據：${fact_type}`)] });

  it("is an unknown check, and needs confirmation, when the time frame is unknown", () => {
    for (const subcategory of ["savings", "retirement"]) {
      const match = matchProduct(savings([], subcategory), saver({ years_until_funds_needed: null }));
      expect(liquidity(match)).toMatchObject({ outcome: "unknown", label: "資金流動性" });
      expect(match.status).toBe("needs_confirmation");
      expect(match.follow_ups).toContain("客戶幾年後需要動用資金");
    }
  });

  it("keeps an entry-age failure ineligible when the time frame is also unknown", () => {
    const match = matchProduct(savings(), saver({ age: 90, years_until_funds_needed: null }));
    expect(liquidity(match)!.outcome).toBe("unknown");
    expect(match.status).toBe("ineligible");
  });

  it("keeps the rules for a known time frame: short is partial, longer adds no check", () => {
    expect(liquidity(matchProduct(savings(), saver({ years_until_funds_needed: 3 })))!.outcome).toBe("partial");
    const longer = matchProduct(savings(), saver({ years_until_funds_needed: 4 }));
    expect(liquidity(longer)).toBeUndefined();
    expect(longer.status).toBe("eligible");
  });

  it("treats 0 years as known (needed now), not as unknown", () => {
    const match = matchProduct(savings(), saver({ years_until_funds_needed: 0 }));
    expect(liquidity(match)).toMatchObject({ outcome: "partial" });
    expect(liquidity(match)!.detail).toContain("0 年內");
    expect(match.follow_ups).not.toContain("客戶幾年後需要動用資金");
  });

  it("does not add the check to products that are not long-term", () => {
    for (const subcategory of ["life_protection", "vhis", "critical_illness"]) {
      const match = matchProduct(product("p", subcategory, [fact("entry_age", age(0, 80))]), client({ goals: [], years_until_funds_needed: null }));
      expect(liquidity(match)).toBeUndefined();
    }
  });

  it("cites usable early-surrender and liquidity facts with their own ids, sources and basis, and never excludes on them", () => {
    const facts = [risk("early_surrender_risk", "explanation"), risk("liquidity_risk", "explanation"), risk("surrender_charge", "comparison")];
    const match = matchProduct(savings(facts), saver({ years_until_funds_needed: null }));
    const check = liquidity(match)!;
    expect(check.facts.map((f) => f.fact_id)).toEqual(facts.map((f) => f.fact_id));
    expect(check.facts.map((f) => f.label)).toEqual(["提早退保風險", "流動性風險", "退保費用"]);
    expect(check.facts.every((f) => f.basis === "human_review" && f.citations[0].page_number === 9 && f.citations[0].sha256 === "a".repeat(64))).toBe(true);
    expect(check.detail).toContain("只供說明，不作篩選");
    expect(check.detail).not.toContain("一般需求分析提示");
    // Cited on the check, so not listed again as reference facts.
    expect(match.reference_facts.map((f) => f.fact_id)).not.toContain(facts[0].fact_id);
    // The facts alone never make a product ineligible or hold back a client with a long time frame.
    expect(matchProduct(savings(facts), saver()).status).toBe("eligible");
    expect(matchProduct(savings(facts), saver()).reference_facts.map((f) => f.fact_id)).toEqual(expect.arrayContaining(facts.map((f) => f.fact_id)));
  });

  it("gives the same outcome and status with or without usable risk facts: they explain, never filter", () => {
    const facts = [risk("early_surrender_risk", "explanation"), risk("liquidity_risk", "explanation"), risk("surrender_charge", "comparison")];
    for (const years of [null, 3]) {
      const withFacts = matchProduct(savings(facts), saver({ years_until_funds_needed: years }));
      const without = matchProduct(savings(), saver({ years_until_funds_needed: years }));
      expect(withFacts.status).toBe("needs_confirmation");
      expect(without.status).toBe("needs_confirmation");
      expect(liquidity(withFacts)!.outcome).toBe(liquidity(without)!.outcome);
      expect(withFacts.checks.map((c) => [c.id, c.outcome])).toEqual(without.checks.map((c) => [c.id, c.outcome]));
      // Only the explanation differs: cited facts and the sourced wording versus none and the general prompt.
      expect(liquidity(withFacts)!.facts).toHaveLength(3);
      expect(liquidity(without)!.facts).toEqual([]);
      expect(liquidity(without)!.detail).toContain("一般需求分析提示");
    }
  });

  // Defensive: with the current vocabulary these three types never come out of the gate as adviser_review_only
  // (requires_human_review is false for all of them). This guards a vocabulary change, not a state seen today.
  it("does not cite a fact kept for adviser review, and invents no source without a usable one", () => {
    const adviserOnly = risk("surrender_charge", "adviser_review_only");
    const match = matchProduct(savings([adviserOnly]), saver({ years_until_funds_needed: 2 }));
    const check = liquidity(match)!;
    expect(check.facts).toEqual([]);
    expect(check.detail).toContain("一般需求分析提示");
    expect(check.detail).toContain("並非產品條款");
    expect(check.detail).not.toMatch(/鎖定期|\d+\s*年後|%|％|HKD|USD/);
    expect(match.reference_facts.map((f) => f.fact_id)).toContain(adviserOnly.fact_id);
  });
});

describe("premium and affordability wording (#5)", () => {
  const term = product("term", "life_protection", [
    fact("entry_age", age(18, 60)),
    fact("minimum_nominal_amount", { options: [{ amount: 100_000, currency: "USD" }] }, { display_name: null }),
    ageBasisFact(),
  ]);

  it("never claims affordability is checked, with or without a budget", () => {
    for (const budget of [null, 0, 24_000]) {
      const match = matchProduct(term, client({ annual_premium_budget: budget, preferred_currency: null }));
      expect(match.limitations).toContain(NO_QUOTATION);
      expect(match.checks.some((c) => /預算|負擔|保費/.test(c.label + c.detail))).toBe(false);
      const text = [...match.checks.map((c) => c.detail), ...match.limitations].join();
      expect(text).not.toMatch(/負擔能力已|可以負擔|預算之內|預算足夠/);
      expect(match.follow_ups.includes("客戶每年可長期負擔的保費預算")).toBe(budget === null);
    }
  });

  it("does not treat a minimum sum assured as a premium", () => {
    const low = matchProduct(term, counted({ annual_premium_budget: 1 }));
    const high = matchProduct(term, counted({ annual_premium_budget: 10_000_000 }));
    expect(low.status).toBe("eligible");
    expect(high.status).toBe("eligible");
    expect(low.reference_facts.map((f) => f.label)).toContain("最低名義金額");
    expect(low.checks.map((c) => c.id)).toEqual(high.checks.map((c) => c.id));
  });

  it("says what an eligible result does not mean", () => {
    const match = matchProduct(term, counted());
    expect(match.status).toBe("eligible");
    expect(match.limitations.join()).toContain("並非適合購買、核保通過或所有重要條件已確認");
  });
});

describe("entry age and age basis (#5)", () => {
  const entry = (match: ReturnType<typeof matchProduct>) => match.checks.find((c) => c.id === "entry_age")!;
  const life = (facts: CatalogFact[], extra: Partial<CatalogProduct> = {}) => product("life", "life_protection", [fact("entry_age", age(18, 65)), ...facts], extra);

  it("compares the numbers only on the same basis, for each supported basis, including both bounds", () => {
    for (const code of ["actual_age", "age_nearest_birthday", "age_next_birthday"] as const) {
      const same = life([ageBasisFact(code)]);
      const at = (n: number) => matchProduct(same, client({ age: n, age_basis: code }));
      for (const n of [18, 40, 65]) {
        expect(entry(at(n)).outcome).toBe("pass");
        expect(at(n).status).toBe("eligible");
      }
      for (const n of [17, 66]) {
        expect(entry(at(n)).outcome).toBe("fail");
        expect(at(n).status).toBe("ineligible");
      }
      expect(entry(at(40)).detail).toContain("雙方均按");
    }
  });

  it("treats an unconfirmed client basis, or input without the field, as unknown and asks for it, never as a fail", () => {
    const legacy: Partial<ClientProfile> = client({ age: 90 });
    delete legacy.age_basis;
    for (const who of [client({ age: 90, age_basis: null }), legacy as ClientProfile]) {
      const match = matchProduct(life([ageBasisFact()]), who);
      expect(entry(match).outcome).toBe("unknown");
      expect(match.status).toBe("needs_confirmation");
      expect(match.follow_ups).toContain("確認投保年齡（最接近生日）");
    }
  });

  it("sends a missing, pending, review-only, unsupported, conflicting, conditional or ambiguous product basis to a person", () => {
    const cases: [string, CatalogProduct][] = [
      ["沒有已核驗", life([])],
      ["待核驗", life([], { open_conditions: [{ fact_type: "age_basis", display_name: "年齡計算方式", reason: "needs_review", count: 1 }] })],
      ["未可用作篩選", life([ageBasisFact("actual_age", { use: "adviser_review_only", hard_condition: true })])],
      ["不是可識別", life([ageBasisFact("age_last_birthday")])],
      ["多於一種", life([ageBasisFact("actual_age"), ageBasisFact("age_nearest_birthday")])],
      ["附帶條件", life([ageBasisFact("actual_age", { conditions: { issue_region: "HK" } })])],
      ["資料衝突", life([ageBasisFact("actual_age", { conflicts_with: ["00000000-0000-4000-8000-000000000999"] })])],
    ];
    for (const [reason, p] of cases) {
      for (const n of [40, 90]) {
        const match = matchProduct(p, counted({ age: n }));
        expect(entry(match)).toMatchObject({ outcome: "manual" });
        expect(entry(match).detail).toContain(reason);
        expect(match.status).toBe("needs_confirmation");
      }
    }
    // The pending condition and the conflict are still shown as their own checks.
    expect(matchProduct(cases[1][1], counted()).checks.some((c) => c.id === "open:age_basis:needs_review")).toBe(true);
    expect(matchProduct(cases[6][1], counted()).checks.some((c) => c.id === "conflicts")).toBe(true);
  });

  it("keeps duplicate facts with the same basis usable", () => {
    expect(entry(matchProduct(life([ageBasisFact(), ageBasisFact()]), counted())).outcome).toBe("pass");
  });

  it("never converts between bases: in or out of range, a different basis is manual with both bases named", () => {
    const nearest = life([ageBasisFact("age_nearest_birthday")]);
    for (const n of [40, 65, 66, 90]) {
      const match = matchProduct(nearest, counted({ age: n }));
      expect(entry(match).outcome).toBe("manual");
      expect(entry(match).detail).toContain("實際年齡（已滿周歲）");
      expect(entry(match).detail).toContain("最接近生日年齡");
      expect(match.status).toBe("needs_confirmation");
    }
  });

  it("does not compare whole-year ages with day or month bounds, on any bound or option", () => {
    const products = [
      product("days", "life_protection", [fact("entry_age", { min: { value: 15, unit: "days" }, max: { value: 65, unit: "years" } }), ageBasisFact()]),
      product("months", "life_protection", [fact("entry_age", { min: { value: 18, unit: "years" }, max: { value: 780, unit: "months" } }), ageBasisFact()]),
      product("half", "life_protection", [fact("entry_age", { min: { value: 18.5, unit: "years" }, max: { value: 65, unit: "years" } }), ageBasisFact()]),
      product("option", "life_protection", [
        fact("entry_age", age(18, 65), { conditions: { premium_payment_term: "5_years" } }),
        fact("entry_age", { min: { value: 30, unit: "days" }, max: { value: 60, unit: "years" } }, { conditions: { premium_payment_term: "single" } }),
        ageBasisFact(),
      ]),
    ];
    for (const p of products) {
      for (const n of [0, 40, 99]) {
        const match = matchProduct(p, counted({ age: n }));
        expect(entry(match).outcome).toBe("manual");
        expect(match.status).toBe("needs_confirmation");
      }
    }
  });

  describe("entry-age ranges that cannot be read are never compared", () => {
    const years = (value: unknown) => ({ value, unit: "years" });
    const ranged = (...entries: CatalogFact[]) => product("range", "life_protection", [...entries, ageBasisFact()]);
    const invalid: [string, CatalogProduct][] = [
      ["min > max", ranged(fact("entry_age", { min: years(70), max: years(18) }))],
      ["negative min", ranged(fact("entry_age", { min: years(-1), max: years(65) }))],
      ["negative max", ranged(fact("entry_age", { min: years(0), max: years(-5) }))],
      ["a valid option and an invalid one", ranged(
        fact("entry_age", age(18, 65), { conditions: { premium_payment_term: "5_years" } }),
        fact("entry_age", { min: years(70), max: years(18) }, { conditions: { premium_payment_term: "single" } }),
      )],
      ["a valid range and an invalid one", ranged(fact("entry_age", age(18, 65)), fact("entry_age", { min: years(70), max: years(18) }))],
    ];

    it("sends min > max, negative bounds and any invalid range or option to a person, with no age pass or fail", () => {
      for (const [, p] of invalid) {
        for (const n of [10, 40, 90]) {
          const match = matchProduct(p, counted({ age: n }));
          expect(entry(match).outcome).toBe("manual");
          expect(entry(match).detail).toContain("無法辨識或範圍無效");
          expect(match.status).toBe("needs_confirmation");
        }
      }
      // The sources are still cited: every entry-age fact and the age basis.
      const mixed = invalid[4][1];
      expect(entry(matchProduct(mixed, counted())).facts.map((f) => f.fact_id)).toEqual(mixed.facts.map((f) => f.fact_id));
    });

    // Defensive: JSON cannot carry Infinity or NaN, and the loader passes value_jsonb through as stored, so these guard
    // the function boundary rather than a state the database is known to hold.
    it("treats non-finite numbers and unreadable shapes as invalid, never as a bound", () => {
      const shapes: unknown[] = [
        { min: years(Number.POSITIVE_INFINITY), max: years(65) }, { min: years(18), max: years(Number.NaN) },
        "18-65", [18, 65], {}, null, { min: null }, { min: { value: 18 } }, { min: { value: 18, unit: "decades" } }, { min: years("18") },
      ];
      for (const value of shapes) {
        expect(ageRangeShape(value)).toBe("invalid");
        const match = matchProduct(ranged(fact("entry_age", value)), counted());
        expect(entry(match).outcome).toBe("manual");
        expect(match.status).toBe("needs_confirmation");
      }
      expect(ageRangeShape({ min: { value: 15, unit: "days" }, max: years(65) })).toBe("precision");
      expect(ageRangeShape({ min: years(18) })).toBe("ok");
      expect(ageRangeShape({ max: years(65) })).toBe("ok");
    });

    it("keeps min == max as a valid range with a reliable pass or fail", () => {
      const single = ranged(fact("entry_age", { min: years(40), max: years(40) }));
      expect(ageRangeShape(single.facts[0].value)).toBe("ok");
      expect(entry(matchProduct(single, counted({ age: 40 }))).outcome).toBe("pass");
      expect(matchProduct(single, counted({ age: 40 })).status).toBe("eligible");
      for (const n of [39, 41]) {
        expect(entry(matchProduct(single, counted({ age: n }))).outcome).toBe("fail");
        expect(matchProduct(single, counted({ age: n })).status).toBe("ineligible");
      }
    });
  });

  describe("an entry-age condition still open (#5, option b)", () => {
    // Every reason the catalogue loader can report for an entry_age open condition (productCatalog.ts addOpen).
    const REASONS = ["needs_review", "no_usable_source", "not_usable_for_filtering"] as const;
    const basis = ageBasisFact();
    const valid = (open: CatalogProduct["open_conditions"]) => life([basis], { open_conditions: open });
    const openEntry = (reason: (typeof REASONS)[number]) => [{ fact_type: "entry_age", display_name: "投保年齡", reason, count: 1 }];

    it("never confirms or excludes on the usable range, inside or outside it, for every reason", () => {
      for (const reason of REASONS) {
        const p = valid(openEntry(reason));
        for (const n of [40, 17, 66, 90]) {
          const match = matchProduct(p, counted({ age: n }));
          expect(entry(match)).toMatchObject({ outcome: "manual", detail: "仍有投保年齡條件待確認，現有範圍不足以確認符合或排除，請按原文人工確認。" });
          expect(match.status).toBe("needs_confirmation");
          // The pending check stays, without content; the usable sources stay cited once, age_basis included.
          expect(match.checks.find((c) => c.id === `open:entry_age:${reason}`)).toMatchObject({ outcome: "pending", facts: [] });
          expect(entry(match).facts.map((f) => f.fact_id)).toEqual([p.facts.find((f) => f.fact_type === "entry_age")!.fact_id, basis.fact_id]);
          expect(match.checks.filter((c) => c.facts.some((f) => f.fact_id === basis.fact_id))).toHaveLength(1);
          expect(match.reference_facts.map((f) => f.fact_id)).not.toContain(basis.fact_id);
        }
      }
    });

    it("keeps an unknown client age or basis unknown, never a fail", () => {
      for (const who of [counted({ age: null }), client({ age: 90, age_basis: null })]) {
        const match = matchProduct(valid(openEntry("needs_review")), who);
        expect(entry(match).outcome).toBe("unknown");
        expect(match.status).toBe("needs_confirmation");
      }
    });

    it("keeps the reliable pass and fail without it, and other open conditions do not cancel a reliable fail", () => {
      expect(entry(matchProduct(valid([]), counted({ age: 40 }))).outcome).toBe("pass");
      expect(matchProduct(valid([]), counted({ age: 40 })).status).toBe("eligible");
      expect(entry(matchProduct(valid([]), counted({ age: 66 }))).outcome).toBe("fail");
      const residency = valid([{ fact_type: "residency_requirement", display_name: "居住要求", reason: "needs_review", count: 1 }]);
      const out = matchProduct(residency, counted({ age: 66 }));
      expect(entry(out).outcome).toBe("fail");
      expect(out.checks.find((c) => c.id === "open:residency_requirement:needs_review")).toMatchObject({ outcome: "pending" });
      expect(out.status).toBe("ineligible");
    });
  });

  it("cites the entry-age and age-basis facts with their own ids, sources and verification, once each", () => {
    const basis = ageBasisFact("actual_age", { basis: "human_review", verification: null });
    const p = life([basis]);
    for (const who of [counted(), client({ age_basis: null }), counted({ age_basis: "age_next_birthday" })]) {
      const match = matchProduct(p, who);
      const cited = entry(match).facts;
      expect(cited.map((f) => f.fact_id)).toEqual([p.facts[0].fact_id, basis.fact_id]);
      expect(cited[0]).toMatchObject({ basis: "machine_verification", verification: { policy_version: "mv-1" } });
      expect(cited[1]).toMatchObject({ label: "年齡計算方式", basis: "human_review", verification: null });
      expect(cited[1].citations[0]).toMatchObject({ page_number: 5, sha256: "a".repeat(64), evidence_text: "合成證據：年齡計算方式 actual_age" });
      expect(match.product.version?.version_label).toBe("SYN-1 (01/2026)");
      // Ruled by the age check: never an extra "no rule" check, never repeated as a product detail.
      expect(match.checks.filter((c) => c.facts.some((f) => f.fact_id === basis.fact_id))).toHaveLength(1);
      expect(match.reference_facts.map((f) => f.fact_id)).not.toContain(basis.fact_id);
    }
  });

  it("keeps a reliable goal mismatch apart, whatever the age basis", () => {
    const result = matchCatalog(snapshot(product("ci", "critical_illness", [fact("entry_age", age(18, 65)), ageBasisFact("age_nearest_birthday")])), counted());
    expect(result).toMatchObject({ kind: "results", candidates: [], not_relevant: [{ product: { slug: "ci" } }] });
  });

  it("states that the insurer confirms the age", () => {
    expect(matchProduct(life([ageBasisFact()]), counted()).limitations).toContain("年齡按本次面談記錄；投保年齡仍須由保險公司確認。");
  });
});
