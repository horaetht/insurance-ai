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
// Complete features with every dependency #85 requires. The policy-confirmation dependencies (claim_benefit,
// death_benefit, termination_conditions) stand for a future usable contractual source; a brochure cannot provide them.
const diseaseCount = () => [
  at(2, fact("covered_condition_count", { up_to: 123 })),
  at(4, fact("covered_condition_count", { count: 60 }, { conditions: { illness_stage: "major" } })),
  at(4, fact("covered_condition_count", { count: 44 }, { conditions: { illness_stage: "early" } })),
  at(4, fact("covered_condition_count", { count: 19 }, { conditions: { illness_stage: "juvenile" } })),
  at(18, fact("claim_benefit", { policy_issued_before_insured_age: 16, diagnosed_before_age: 18 }, { fact_aspect: "eligibility", conditions: { illness_stage: "juvenile" } })),
];
const waiver = () => [
  at(4, fact("premium_waiver", { waives: "all_future_basic_plan_premiums" }, { conditions: { trigger: "major_ci_or_icu_level_2_claim" } })),
  at(19, fact("death_benefit", { not_payable: ["guaranteed_cash_value", "maturity_benefit", "death_benefit"] }, { conditions: { after: "major_ci_or_icu_level_2_claim" } })),
];
const inflation = () => [
  at(10, fact("inflation_protection_option", { increase_per_year: { percent: 5, of: "initial_nominal_amount" }, max_years: 10, extra_premium: true })),
  at(19, fact("inflation_protection_option", { insured_age_at_issue_below: 50, standard_policies_only: true }, { fact_aspect: "eligibility" })),
  at(19, fact("inflation_protection_option", { election: "at_application_only", extra_premium_each_exercise: true, extra_premium_basis: "age_and_premium_rate_at_exercise", premium_rates_may_change: true }, { fact_aspect: "terms" })),
  at(22, fact("termination_conditions", { items_zh: ["合成終止情況甲", "合成終止情況乙"] }, { conditions: { benefit_scope: [{ code: "inflation_protection_option", label_zh_hk: null }] } })),
];
const featureFacts = () => [...diseaseCount(), ...waiver(), ...inflation()];
const DISEASES = "涵蓋多達 123 種危疾及疾病（包括嚴重危疾 60 種、早期危疾 44 種、兒童疾病 19 種；兒童疾病保障只適用於受保人 16 歲前簽發、並於 18 歲前確診的情況）";
const WAIVER = "獲支付嚴重危疾或級別二深切治療保障賠償後，豁免基本計劃所有未來保費；但作出這些賠償後，不會再支付保證現金價值、期滿利益及身故賠償";
const INFLATION = "可支付額外保費附加通脹加保：每年按投保時名義金額遞增 5%，最多連續 10 年；只適用於簽發時受保人 50 歲以下的標準保單；必須於申請時附加，其後不可加入；每次遞增均需支付額外保費，按當時年齡及保費率釐定（保費率或會更改）；此權益會在產品文件列明的情況下提早終止";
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
    expect(intro.features.map((f) => f.client_text)).toEqual([DISEASES, WAIVER, INFLATION]);
    // Each feature carries every fact it rests on.
    expect(intro.features[2].facts.map((f) => f.citations[0].page_number).sort((a, b) => a - b)).toEqual([10, 19, 19, 22]);
    expect(intro.features[1].facts.map((f) => f.citations[0].page_number).sort((a, b) => a - b)).toEqual([4, 19]);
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
    ], /通脹加保：/],
    ["a disease count that only exists per stage", [fact("covered_condition_count", { count: 60 }, { conditions: { illness_stage: "major" } })], /受保疾病數目：/],
    ["a lock with a key the template does not know", [fact("terminal_bonus_lock", { from_policy_anniversary: 3, max_locked: { percent: 50 }, trigger_zh: "x" }), fact("non_guaranteed_bonus", { type: "terminal_bonus", guaranteed: false }, { use: "explanation" })], /鎖定終期紅利：/],
  ])("leaves out %s, with the reason for the adviser", (_, facts, reason) => {
    const intro = introduceProduct(product("合成 A", "savings", [...ageFacts(), ...facts]));
    expect(intro.features).toEqual([]);
    expect(intro.omitted.map((o) => o.reason).join("\n")).toMatch(reason);
  });

  it("states a level premium guarantee only with its period, the adjustment after it and the adjustment's basis", () => {
    const facts = [
      ...ageFacts(),
      fact("premium_guarantee", { guaranteed_during: "first_level_premium_period" }),
      fact("level_premium_period", { options_years: [10, 20] }),
      fact("premium_adjustment", { after: "first_level_premium_period", every_years: 10 }),
    ];
    const basis = fact("premium_adjustment", { basis: "attained_age_and_current_premium_rates", level_years_after_each_adjustment: 10 }, { fact_aspect: "basis" });
    expect(introduceProduct(product("合成定期", "life_protection", [...facts, basis])).features.map((f) => f.client_text)).toEqual([
      "首 10 或 20 年水平保費期內保費保證不變；其後每 10 年按受保人當時已達年齡及當時適用的保費率調整，每次調整後 10 個保單年度內維持不變（實際保費以正式報價為準）",
    ]);
    const without = introduceProduct(product("合成定期", "life_protection", facts));
    expect(without.features).toEqual([]);
    expect(without.omitted.map((o) => o.reason).join()).toMatch(/保費保證：.*調整依據/);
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
    const exception = fact("premium_guarantee", {
      premium_guaranteed_during: "premium_payment_term", not_guaranteed_when: "nominal_amount_increase",
      not_guaranteed_items: ["premium", "guaranteed_cash_value"], includes_inflation_protection_option: true,
    }, { fact_aspect: "exception" });
    const level = fact("premium_guarantee", { structure: "level", rate_guaranteed_from_issue: true });
    const intro = introduceProduct(product("合成 A", "savings", [...ageFacts(), fact("guaranteed_cash_value", { available: true }), level, exception]));
    expect(intro.features.map((f) => f.client_text)).toEqual([
      "保費結構固定，投保時的保費率獲保證，基本計劃保費在保費繳付期內保證不變；但因增加名義金額（包括行使通脹加保權益）而產生的保費及保證現金價值並非保證不變（實際保費以正式報價為準）",
      "提供保證現金價值（只指此項價值，並非整份計劃的回報）",
    ]);
    // The known exception is required, never optional.
    const bare = introduceProduct(product("合成 A", "savings", [...ageFacts(), level]));
    expect(bare.features).toEqual([]);
    expect(bare.omitted.map((o) => o.reason).join()).toMatch(/保費保證：保費保證的已知例外/);
    const limits = introduceProduct(product("合成 B", "medical", [...ageFacts(), fact("guaranteed_cash_value", { available: false }), fact("premium_guarantee", { guaranteed: false })])).limits;
    expect(limits.map((l) => l.client_text)).toEqual(["小冊子載明保費並非保證，日後可能調整", "小冊子載明本產品沒有現金價值"]);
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
    expect(view.features.map((f) => f.pages)).toEqual(["第 2、4、18 頁", "第 4、19 頁", "第 10、19、22 頁"]);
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

describe("feature completeness (#84 review): one reading per role, nothing unhandled, order-independent", () => {
  const intro = (facts: CatalogFact[]) => introduceProduct(product("合成 A", "critical_illness", [...ageFacts(), ...facts]));
  const reasons = (facts: CatalogFact[]) => intro(facts).omitted.map((o) => o.reason).join("\n");
  const conversion = (age: number, extra: Partial<CatalogFact> = {}) =>
    fact("conversion_options", { convert_to: "whole_life_plan", insured_age_below: age, evidence_of_insurability_required: false }, extra);
  const renewal = (extra: Partial<CatalogFact> = {}) =>
    fact("guaranteed_renewal", { guaranteed: true, renewal_period_years: 1, until: "insured_lifetime", condition: "premium_paid" }, extra);
  const lock = () => fact("terminal_bonus_lock", { from_policy_anniversary: 15, max_cumulative: { percent: 50 } });
  const bonus = (extra: Partial<CatalogFact> = {}) => fact("non_guaranteed_bonus", { type: "terminal_bonus", guaranteed: false }, { use: "explanation", ...extra });

  it.each<[string, CatalogFact[], RegExp]>([
    ["two different values of the same feature", [conversion(65), conversion(60)], /轉換權益：同一用途有多於一種讀法/],
    ["two different disease totals", [fact("covered_condition_count", { up_to: 123 }), fact("covered_condition_count", { up_to: 120 })], /受保疾病數目：同一用途有多於一種讀法/],
    ["two counts for the same illness stage", [
      fact("covered_condition_count", { up_to: 123 }),
      fact("covered_condition_count", { count: 60 }, { conditions: { illness_stage: "major" } }),
      fact("covered_condition_count", { count: 58 }, { conditions: { illness_stage: "major" } }),
    ], /受保疾病數目：同一用途有多於一種讀法/],
    ["an inflation benefit read two ways (different premium terms)", [
      fact("inflation_protection_option", { increase_per_year: { percent: 10, of: "initial_nominal_amount" }, max_years: 10, extra_premium: true }, { conditions: { premium_payment_term: ["10_years"] } }),
      fact("inflation_protection_option", { increase_per_year: { percent: 10, of: "initial_nominal_amount" }, max_years: 10, extra_premium: true }, { conditions: { premium_payment_term: ["20_years"] } }),
      fact("inflation_protection_option", { insured_age_at_issue_below: 59, standard_policies_only: true }, { fact_aspect: "eligibility" }),
    ], /通脹加保：同一用途有多於一種讀法/],
    ["a level guarantee and a not-guaranteed record together", [
      fact("premium_guarantee", { structure: "level", rate_guaranteed: true }), fact("premium_guarantee", { guaranteed: false }),
    ], /保費保證：.*矛盾/],
  ])("leaves out %s", (_, facts, reason) => {
    const result = intro(facts);
    expect(result.features).toEqual([]);
    expect(result.limits).toEqual([]);
    expect(reasons(facts)).toMatch(reason);
  });

  it("treats identical records as one reading and keeps every source", () => {
    const result = intro([at(11, renewal()), at(12, renewal())]);
    expect(result.features.map((f) => f.client_text)).toEqual(["繳付保費後，受保人在世期間保證每年續保"]);
    expect(result.features[0].facts.map((f) => f.citations[0].page_number).sort()).toEqual([11, 12]);
    expect(result.omitted).toEqual([]);
  });

  it.each<[string, CatalogFact[], RegExp]>([
    ["an extra key in the value", [fact("conversion_options", { convert_to: "whole_life_plan", insured_age_below: 65, evidence_of_insurability_required: false, standard_policies_only: true })], /轉換權益：有未處理的記錄/],
    ["a condition the rule does not handle", [renewal({ conditions: { plan_option: "智選" } })], /保證續保：有未處理的記錄/],
    ["an aspect the rule does not handle", [fact("flexible_premium", { increase: true, decrease: true, suspend: true, resume: true, condition_zh: "合成條件" }, { fact_aspect: "cap" })], /彈性繳費：有未處理的記錄/],
    ["an unhandled record next to a complete one", [conversion(65), conversion(65, { conditions: { issue_region: "MO" } })], /轉換權益：有未處理的記錄/],
    ["a positioning attribute with a condition", [attr("premium_payment_term", { options: ["single"] }), { ...attr("premium_payment_term", { options: ["5_years"] }), conditions: { issue_region: "MO" } }], /定位（premium_payment_term）：有附帶條件/],
  ])("never ignores %s: the feature is left out", (_, facts, reason) => {
    const result = intro(facts);
    expect(result.features).toEqual([]);
    expect(result.positioning.map((p) => p.fact_type)).not.toContain("premium_payment_term");
    expect(reasons(facts)).toMatch(reason);
  });

  it.each<[string, CatalogFact[], RegExp]>([
    ["a lock whose non-guaranteed bonus is read two ways", [lock(), bonus(), bonus({ value: { type: "terminal_bonus", guaranteed: false }, conditions: { plan_option: "x" } })], /鎖定終期紅利：所需的 non_guaranteed_bonus：有未處理的記錄/],
    ["a level-period guarantee with two level periods", [
      fact("premium_guarantee", { guaranteed_during: "first_level_premium_period" }),
      fact("level_premium_period", { options_years: [10, 20] }), fact("level_premium_period", { options_years: [10] }),
      fact("premium_adjustment", { after: "first_level_premium_period", every_years: 10 }),
    ], /保費保證：所需的 level_premium_period：同一用途有多於一種讀法/],
    ["a guaranteed income whose start is read two ways", [
      fact("income_guarantee", { guaranteed: true, level: "fixed", while: "insured_alive" }),
      fact("income_start", { from_policy_monthiversary: 1 }), fact("income_start", { from_policy_monthiversary: 2 }),
    ], /保證入息：所需的 income_start：同一用途有多於一種讀法/],
  ])("leaves out %s (dependencies get the same checks)", (_, facts, reason) => {
    expect(intro(facts).features).toEqual([]);
    expect(reasons(facts)).toMatch(reason);
  });

  it("shows a separately declared variant to the adviser only, and still the feature it does handle", () => {
    const result = intro([
      ...waiver(),
      fact("premium_waiver", { policyholder_max_age_at_issue: 50 }, { fact_aspect: "eligibility", conditions: { trigger: "policyholder_death" } }),
    ]);
    expect(result.features.map((f) => f.fact_type)).toEqual(["premium_waiver"]);
    expect(result.features[0].facts).toHaveLength(2); // the waiver and the benefits it ends, not the separate variant
    expect(result.omitted.map((o) => o.reason).join()).toMatch(/豁免保費：另有記錄屬按規則不向客戶展示的變體/);
  });

  it("gives the same introduction whatever the order of the facts", () => {
    const facts = [
      ...ageFacts(), ...positioningFacts(), ...featureFacts(), at(11, renewal()), at(12, renewal()), lock(), bonus(),
      fact("premium_guarantee", { structure: "level", rate_guaranteed_from_issue: true }), conversion(65), conversion(60),
    ];
    const reference = introduceProduct(product("合成 A", "critical_illness", facts));
    const base = { ...product("合成 A", "critical_illness", facts), product_id: "00000000-0000-4000-8000-000000000aaa" };
    const orders = [facts, [...facts].reverse(), [...facts.slice(7), ...facts.slice(0, 7)], [...facts].sort((a, b) => a.fact_type.localeCompare(b.fact_type))];
    const results = orders.map((list) => introduceProduct({ ...base, facts: list }));
    for (const r of results) expect(r).toEqual(results[0]);
    expect(reference.features.length).toBe(3);
    expect(results[0].omitted.map((o) => o.fact_type)).toContain("conversion_options");
  });
});

describe("required dependencies (#85): a feature is shown complete or not at all", () => {
  const without = (facts: CatalogFact[], type: string, aspect: string | null = null) => facts.filter((f) => !(f.fact_type === type && f.fact_aspect === aspect));
  const conversion = () => [
    fact("conversion_options", { convert_to: "whole_life_plan", insured_age_below: 65, evidence_of_insurability_required: false }),
    at(3, fact("conversion_options", { new_policy_death_benefit_max: "converted_plan_death_benefit_on_conversion_date", new_policy_terms_set_on_conversion_date: true }, { fact_aspect: "terms" })),
  ];
  const shown = (facts: CatalogFact[]) => introduceProduct(product("合成 A", "critical_illness", [...ageFacts(), ...facts]));

  it.each<[string, CatalogFact[], string, RegExp]>([
    ["the disease count without the juvenile limit (a brochure cannot make it usable)", without(diseaseCount(), "claim_benefit", "eligibility"), "covered_condition_count", /受保疾病數目：總數包括兒童疾病.*需保單確認/],
    ["the disease count when the stages do not add up to the total", diseaseCount().filter((f) => f.conditions.illness_stage !== "early"), "covered_condition_count", /受保疾病數目：未能確認總數的組成/],
    ["the disease count with no stage breakdown", diseaseCount().slice(0, 1), "covered_condition_count", /受保疾病數目：未能確認總數的組成/],
    ["the waiver without what ends after the claim", without(waiver(), "death_benefit"), "premium_waiver", /豁免保費：.*暫緩展示以免漏掉重大取捨/],
    ["inflation protection without its terms", without(inflation(), "inflation_protection_option", "terms"), "inflation_protection_option", /通脹加保：.*申請時間及額外保費/],
    ["inflation protection without its early termination", without(inflation(), "termination_conditions"), "inflation_protection_option", /通脹加保：.*提早終止.*需保單確認/],
    ["inflation protection without its eligibility", without(inflation(), "inflation_protection_option", "eligibility"), "inflation_protection_option", /通脹加保：.*適用條件/],
    ["conversion without its terms", without(conversion(), "conversion_options", "terms"), "conversion_options", /轉換權益：轉換條款/],
  ])("leaves out %s", (_, facts, type, reason) => {
    const result = shown(facts);
    expect(result.features.map((f) => f.fact_type)).not.toContain(type);
    expect(result.omitted.map((o) => o.reason).join("\n")).toMatch(reason);
  });

  it("shows conversion with its terms", () => {
    expect(shown(conversion()).features.map((f) => f.client_text)).toEqual([
      "受保人 65 歲前，可把計劃轉換為終身壽險計劃，無須提供健康證明；新保單的身故賠償不會高於轉換日本計劃的身故賠償，新保單及其條款於轉換日釐定",
    ]);
  });

  it("shows a disease count with no juvenile stage without a juvenile limit", () => {
    const adult = [at(2, fact("covered_condition_count", { up_to: 104 })), ...diseaseCount().slice(1, 3)];
    expect(shown(adult).features.map((f) => f.client_text)).toEqual(["涵蓋多達 104 種危疾及疾病（包括嚴重危疾 60 種、早期危疾 44 種）"]);
  });

  it("keeps an omitted feature's claims off the client screen", async () => {
    // Brochure-only: none of the policy-confirmation dependencies exist.
    const brochureOnly = [
      ...without(diseaseCount(), "claim_benefit", "eligibility"), ...without(waiver(), "death_benefit"), ...without(inflation(), "termination_conditions"),
    ];
    const reply = await buildRecommendationReply(snapshot(product("合成危疾 A", "critical_illness", [...ageFacts(), ...positioningFacts(), ...brochureOnly])), client({ dependents: 2 }));
    const view = clientRecommendationView(reply)!.tiers[0].candidates[0];
    expect(view.features).toEqual([]);
    expect(view.why_specific).toEqual([]);
    const text = JSON.stringify({ ...view, product_id: undefined });
    for (const claim of ["123", "兒童疾病", "豁免", "通脹加保", "期滿利益", "提早終止", "需保單確認"]) expect(text, claim).not.toContain(claim);
  });

  it("gives the same features whatever the order of every dependency", () => {
    const facts = [...ageFacts(), ...featureFacts(), ...conversion()];
    const base = { ...product("合成 A", "critical_illness", facts), product_id: "00000000-0000-4000-8000-000000000bbb" };
    const results = [facts, [...facts].reverse(), [...facts].sort((a, b) => b.fact_type.localeCompare(a.fact_type))].map((list) => introduceProduct({ ...base, facts: list }));
    for (const r of results) expect(r).toEqual(results[0]);
    expect(results[0].features.map((f) => f.client_text)).toEqual([DISEASES, WAIVER, expect.stringContaining("轉換為終身壽險")]);
  });
});
