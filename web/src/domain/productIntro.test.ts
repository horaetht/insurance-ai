import { describe, expect, it } from "vitest";
import { blankClient, type ClientProfile } from "./client";
import type { CatalogFact, CatalogProduct, CatalogSnapshot } from "./catalog";
import { personalSummary } from "./clientSummary";
import { introduceProduct } from "./productIntro";
import { RULES, buildOutcome, buildRecommendationReply } from "./recommendation";
import { clientRecommendationView } from "./recommendationText";

// Synthetic catalogue only: invented products, ids, URLs, pages and evidence. The value shapes follow the extraction
// schema; nothing here is a real product fact or a statement about what the database holds.
let n = 0;
const fact = (fact_type: string, value: unknown, extra: Partial<CatalogFact> = {}): CatalogFact => ({
  fact_id: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, fact_type, display_name: null, fact_aspect: null, value, conditions: {},
  use: "comparison", hard_condition: false, basis: "machine_verification", verification: { policy_version: "mv-1", verifier_version: "mv-1.0" },
  conflicts_with: [],
  citations: [{ document_id: "00000000-0000-4000-8000-00000000d0c1", document_type: "product_brochure", source_url: "https://www.example-insurer.test/b.pdf",
    sha256: "e".repeat(64), page_number: extra.citations?.[0]?.page_number ?? 2, source_section: null, evidence_text: `合成原文：${fact_type}` }],
  ...extra,
});
const at = (page: number, f: CatalogFact): CatalogFact => ({ ...f, citations: f.citations.map((c) => ({ ...c, page_number: page })) });
// Verified product attributes (hard conditions usable as filters).
const attr = (fact_type: string, value: unknown, page = 14) => at(page, fact(fact_type, value, { use: "hard_filter_candidate", hard_condition: true }));
const ageFacts = () => [attr("entry_age", { min: { value: 18, unit: "years" }, max: { value: 65, unit: "years" } }), attr("age_basis", { value: "age_nearest_birthday" })];
const positioningFacts = () => [
  attr("product_type", { value: "critical_illness_lump_sum", label_zh: "危疾保障產品" }),
  attr("coverage_term", { to_age: 100 }),
  attr("savings_component", { value: true }, 21),
  attr("premium_payment_term", { options: ["10_years", "20_years", "25_years"] }),
  attr("policy_currency", { options: ["HKD", "USD"] }),
];
const featureFacts = () => [
  at(2, fact("covered_condition_count", { up_to: 123 })),
  at(4, fact("covered_condition_count", { count: 60 }, { conditions: { illness_stage: "major" } })),
  at(4, fact("premium_waiver", { waives: "all_future_basic_plan_premiums" }, { conditions: { trigger: "major_ci_or_icu_level_2_claim" } })),
  at(10, fact("inflation_protection_option", { increase_per_year: { percent: 5, of: "initial_nominal_amount" }, max_years: 10, extra_premium: true })),
  at(19, fact("inflation_protection_option", { insured_age_at_issue_below: 50, standard_policies_only: true }, { fact_aspect: "eligibility" })),
];
let p = 0;
const product = (name: string, subcategory: string, facts: CatalogFact[], extra: Partial<CatalogProduct> = {}): CatalogProduct => ({
  product_id: `00000000-0000-4000-8000-${String(900 + ++p).padStart(12, "0")}`, slug: `syn-${p}`, name_zh_hk: name, name_en: null, category: "synthetic", subcategory,
  status: "active", official_product_url: null,
  version: { version_id: `00000000-0000-4000-8000-${String(800 + p).padStart(12, "0")}`, version_label: "SYN-CI (07/2026)", status: "published", approved_at: null, publish_basis: "machine_verification" },
  exclusions: [], fact_counts: { total: facts.length, approved: 0, needs_review: 0, machine_verified: facts.length, usable: facts.length }, facts, open_conditions: [], ...extra,
});
const snapshot = (...products: CatalogProduct[]): CatalogSnapshot => ({ generated_at: "2026-10-12T00:00:00Z", products });
const client = (patch: Partial<ClientProfile> = {}): ClientProfile => ({
  ...blankClient(), age: 38, age_basis: "age_nearest_birthday", preferred_currency: "HKD", health_summary: "合成", goals: ["危疾保障"], ...patch,
});
const results = (snap: CatalogSnapshot, c: ClientProfile) => {
  const outcome = buildOutcome(snap, c);
  if (outcome.kind !== "results") throw new Error(outcome.kind);
  return outcome;
};

describe("product introduction from usable facts", () => {
  it("builds a positioning from verified attributes alone, with no feature and no specific link", () => {
    const outcome = results(snapshot(product("合成危疾 A", "critical_illness", [...ageFacts(), ...positioningFacts()])), client());
    const [candidate] = outcome.recommendation.candidates;
    expect(candidate.introduction.positioning.map((i) => i.client_text)).toEqual([
      "產品類型：危疾保障產品", "保障至受保人 100 歲", "具儲蓄成分", "保費繳付期：10 年／20 年／25 年", "保單貨幣：港元／美元",
    ]);
    expect(candidate.introduction.features).toEqual([]);
    expect(candidate.relevance.map((r) => r.rule)).toEqual(["goal_category"]);
    const view = clientRecommendationView({ rules_version: "x", snapshot: snapshot(), outcome, fingerprint: "0" })!.tiers[0].candidates[0];
    expect(view.positioning.map((f) => f.pages)).toEqual(["第 14 頁", "第 14 頁", "第 21 頁", "第 14 頁", "第 14 頁"]);
    expect(view.features).toEqual([]);
    expect(view.why_specific).toEqual([]);
    expect(view.why_general.join()).toContain("只是類別上的相關");
  });

  it("adds at most three complete features, in the whitelist's order, each with its own sources", () => {
    const intro = introduceProduct(product("合成危疾 A", "critical_illness", [...ageFacts(), ...positioningFacts(), ...featureFacts(), at(8, fact("guaranteed_cash_value", { available: true }))]));
    expect(intro.features.map((f) => f.client_text)).toEqual([
      "涵蓋多達 123 種危疾及疾病（包括嚴重危疾 60 種）",
      "獲支付嚴重危疾或級別二深切治療保障賠償後，豁免基本計劃所有未來保費",
      "可支付額外保費附加通脹加保：每年按投保時名義金額遞增 5%，最多連續 10 年；只適用於簽發時受保人 50 歲以下的標準保單",
    ]);
    // The inflation feature carries both the benefit and its eligibility fact.
    expect(intro.features[2].facts.map((f) => f.citations[0].page_number)).toEqual([10, 19]);
    expect(intro.omitted).toEqual([]);
  });

  it.each<[string, CatalogFact[], RegExp]>([
    ["an inflation option without its eligibility condition", [at(10, fact("inflation_protection_option", { increase_per_year: { percent: 5, of: "initial_nominal_amount" }, max_years: 10, extra_premium: true }))], /通脹加保：.*適用條件/],
    ["a terminal bonus lock without a source that the bonus is not guaranteed", [fact("terminal_bonus_lock", { from_policy_anniversary: 15, max_cumulative: { percent: 50 } })], /鎖定終期紅利：.*並非保證/],
    ["a level premium guarantee without the adjustment that follows", [fact("premium_guarantee", { guaranteed_during: "first_level_premium_period" }), fact("level_premium_period", { options_years: [10, 20] })], /保費保證：/],
    ["a waiver whose trigger has no template", [fact("premium_waiver", { waives: "all_future_basic_plan_premiums", until_insured_age: 25 }, { conditions: { trigger: "policyholder_death", policyholder_age_at_death_max: 75 } })], /豁免保費：/],
    ["an eligibility condition not carried as the eligibility aspect", [
      at(10, fact("inflation_protection_option", { increase_per_year: { percent: 5, of: "initial_nominal_amount" }, max_years: 10, extra_premium: true })),
      fact("inflation_protection_option", { insured_age_at_issue_below: 50, standard_policies_only: true }, { conditions: { aspect: "eligibility" } }),
    ], /通脹加保：.*適用條件/],
    ["a disease count that only exists per stage", [fact("covered_condition_count", { count: 60 }, { conditions: { illness_stage: "major" } })], /受保疾病數目：/],
    ["a lock with a key the template does not know", [fact("terminal_bonus_lock", { from_policy_anniversary: 3, max_locked: { percent: 50 }, trigger_zh: "x" }), fact("non_guaranteed_bonus", { type: "terminal_bonus", guaranteed: false }, { use: "explanation" })], /鎖定終期紅利：/],
  ])("leaves out %s, with the reason for the adviser", (_, facts, reason) => {
    const intro = introduceProduct(product("合成 A", "savings", [...ageFacts(), ...facts]));
    expect(intro.features).toEqual([]);
    expect(intro.omitted.map((o) => o.reason).join("\n")).toMatch(reason);
  });

  it("states a level premium guarantee only with its period and the adjustment after it", () => {
    const intro = introduceProduct(product("合成定期", "life_protection", [
      ...ageFacts(),
      fact("premium_guarantee", { guaranteed_during: "first_level_premium_period" }),
      fact("level_premium_period", { options_years: [10, 20] }),
      fact("premium_adjustment", { after: "first_level_premium_period", every_years: 10 }),
    ]));
    expect(intro.features.map((f) => f.client_text)).toEqual(["首 10 或 20 年水平保費期內保費保證不變，其後每 10 年調整"]);
  });

  it("uses no fact kept for adviser review, in conflict, or with a value that reads two ways", () => {
    const intro = introduceProduct(product("合成 A", "critical_illness", [
      ...ageFacts(),
      { ...attr("product_type", { label_zh: "危疾保障產品" }), use: "adviser_review_only" },
      { ...fact("covered_condition_count", { up_to: 123 }), use: "adviser_review_only" },
      { ...fact("premium_waiver", { waives: "all_future_basic_plan_premiums" }, { conditions: { trigger: "major_ci_or_icu_level_2_claim" } }), conflicts_with: ["00000000-0000-4000-8000-000000000001"] },
      attr("coverage_term", { to_age: 100 }),
      attr("coverage_term", { to_age: 85 }),
    ]));
    expect(intro.positioning).toEqual([]);
    expect(intro.features).toEqual([]);
  });

  it("describes a guarantee only for the benefit it names", () => {
    const intro = introduceProduct(product("合成 A", "savings", [...ageFacts(), fact("guaranteed_cash_value", { available: true }), fact("premium_guarantee", { structure: "level", rate_guaranteed_from_issue: true })]));
    expect(intro.features.map((f) => f.client_text)).toEqual([
      "保費結構固定，保費率於投保時獲保證（實際保費以正式報價為準）",
      "提供保證現金價值（只指此項價值，並非整份計劃的回報）",
    ]);
    const limits = introduceProduct(product("合成 B", "medical", [...ageFacts(), fact("guaranteed_cash_value", { available: false }), fact("premium_guarantee", { guaranteed: false })])).limits;
    expect(limits.map((l) => l.client_text)).toEqual(["小冊子載明本產品沒有現金價值", "小冊子載明保費並非保證，日後可能調整"]);
  });
});

describe("reasons that link the client to a feature", () => {
  const catalogue = () => snapshot(product("合成危疾 A", "critical_illness", [...ageFacts(), ...positioningFacts(), ...featureFacts()]));

  it("keeps the client inputs and the product facts of each link apart", () => {
    const [candidate] = results(catalogue(), client({ dependents: 2, goals: ["人壽保障", "危疾保障"] })).recommendation.candidates;
    const links = candidate.relevance.filter((r) => r.rule === "feature_link");
    expect(links.map((r) => r.id.split(":").pop())).toEqual(["covered_condition_count", "premium_waiver"]);
    expect(links[0].client_inputs.map((i) => i.field)).toEqual(["goals"]);
    expect(links[1].client_inputs).toEqual([{ field: "dependents", label: "受養人數目", value: "2 人" }]);
    expect(links.every((r) => r.facts.length > 0 && r.facts.every((f) => f.citations.length > 0))).toBe(true);
    expect(links[0].client_text).toContain("第 2 位目標");
  });

  it("makes no link without the client input, and none from a category alone", () => {
    const [candidate] = results(catalogue(), client({ dependents: null, goals: ["危疾保障"] })).recommendation.candidates;
    expect(candidate.relevance.filter((r) => r.rule === "feature_link").map((r) => r.id.split(":").pop())).toEqual(["covered_condition_count"]);
    const zero = results(catalogue(), client({ dependents: 0 })).recommendation.candidates[0];
    expect(zero.relevance.some((r) => r.id.endsWith("premium_waiver"))).toBe(false);
  });

  it("changes no status, group, order or tie: introductions are explanation only", () => {
    const withFeatures = snapshot(
      product("合成危疾 甲", "critical_illness", [...ageFacts(), ...positioningFacts(), ...featureFacts()]),
      product("合成危疾 乙", "critical_illness", [...ageFacts()]),
    );
    const bare = snapshot(...withFeatures.products.map((pr) => ({ ...pr, facts: pr.facts.filter((f) => ["entry_age", "age_basis"].includes(f.fact_type)) })));
    const a = results(withFeatures, client()).recommendation;
    const b = results(bare, client()).recommendation;
    const shape = (r: typeof a) => r.tiers.map((t) => [t.group, t.lead_goal?.order, t.tied, t.product_ids]);
    expect(shape(a)).toEqual(shape(b));
    expect(a.candidates.map((c) => [c.product_id, c.status, c.group])).toEqual(b.candidates.map((c) => [c.product_id, c.status, c.group]));
    expect(a.tiers[0].tied).toBe(true); // a richer introduction does not break the tie
  });

  it("binds the introduction to the confirmation: a feature or its source changing changes the fingerprint", async () => {
    const base = catalogue();
    const before = (await buildRecommendationReply(base, client())).fingerprint;
    const [pr] = base.products;
    const resourced = snapshot({ ...pr, facts: pr.facts.map((f) => (f.fact_type === "premium_waiver" ? { ...f, citations: f.citations.map((c) => ({ ...c, sha256: "f".repeat(64) })) } : f)) });
    const withoutFeature = snapshot({ ...pr, facts: pr.facts.filter((f) => f.fact_type !== "covered_condition_count") });
    expect((await buildRecommendationReply(resourced, client())).fingerprint).not.toBe(before);
    expect((await buildRecommendationReply(withoutFeature, client())).fingerprint).not.toBe(before);
  });
});

describe("client screen wording", () => {
  it("shows the introduction with document, version and pages, and nothing internal", async () => {
    const reply = await buildRecommendationReply(snapshot(product("合成危疾 A", "critical_illness", [...ageFacts(), ...positioningFacts(), ...featureFacts()])), client({ dependents: 2 }));
    const view = clientRecommendationView(reply)!.tiers[0].candidates[0];
    expect(view.document).toBe("產品冊子（SYN-CI (07/2026)）");
    expect(view.features.map((f) => f.pages)).toEqual(["第 2、4 頁", "第 4 頁", "第 10、19 頁"]);
    expect(view.quotes.map((q) => q.page)).toEqual([...view.quotes.map((q) => q.page)].sort((x, y) => x - y));
    expect(view.quotes.some((q) => q.text === "合成原文：inflation_protection_option")).toBe(true);
    const { product_id: _key, ...shown } = view; // the id is a React key, never rendered
    const text = JSON.stringify(shown);
    const factIds = reply.snapshot.products[0].facts.map((f) => f.fact_id);
    for (const word of ["e".repeat(12), "SHA", "mv-1", "機器核驗", "人工覆核", "00000000-0000", ...factIds, ...Object.keys(RULES)]) expect(text, word).not.toContain(word);
    expect(text).not.toMatch(/保費為|回報率|核保通過|保障缺口|最適合|足以|可負擔/);
  });
});

describe("personal summary", () => {
  it("states known entries only, in the recorded goal order", () => {
    expect(personalSummary(client({
      goals: ["危疾保障", "人壽保障", "儲蓄增值"], dependents: 2, existing_coverage_status: "some",
      existing_coverage: [{ coverage_type: "合成團體醫療", source: "employer", sum_assured: null, currency: "HKD" }], annual_premium_budget: 24000, years_until_funds_needed: 10,
    }))).toEqual([
      "您最希望先處理的是「危疾保障」，其次是「人壽保障」，然後是「儲蓄增值」。",
      "您有 2 位需要照顧或供養的家人。",
      "您現有的保障包括合成團體醫療，部分由公司提供。",
      "您預計每年可長期負擔約 HKD 24,000 的保費；實際保費以保險公司正式報價為準，現階段未能判斷任何產品是否在預算之內。",
      "您預計約 10 年後需要動用這筆資金。",
    ]);
  });

  it("never turns an unknown into none or 0, and never implies affordability", () => {
    const unknown = personalSummary(client({ goals: [], dependents: null, existing_coverage_status: "unknown", annual_premium_budget: null, monthly_income: 80000, monthly_expenses: 20000 }));
    expect(unknown).toEqual(["我們會先了解您的需要，再一起看可以討論的方向。"]);
    expect(personalSummary(client({ dependents: 0, existing_coverage_status: "none" }))).toEqual(
      expect.arrayContaining(["您表示沒有需要供養的家人。", "您表示目前沒有任何保險保障。"]),
    );
    const all = personalSummary(client({ annual_premium_budget: 500000, monthly_income: 100000, monthly_expenses: 10000 })).join();
    expect(all).not.toMatch(/結餘|足夠|足以|可負擔|整付|負擔得起/);
  });

  it("does not restate the age, whatever basis it was recorded on", () => {
    for (const basis of ["age_nearest_birthday", "actual_age", null] as const) {
      expect(personalSummary(client({ age: 38, age_basis: basis })).join()).not.toMatch(/38|歲|年齡/);
    }
  });
});
