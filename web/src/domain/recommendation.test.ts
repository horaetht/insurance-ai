import { describe, expect, it } from "vitest";
import { blankClient, type ClientProfile } from "./client";
import type { CatalogFact, CatalogProduct, CatalogSnapshot, Citation } from "./catalog";
import { matchCatalog } from "./matching";
import {
  type NeedItem, type Reason, type RecommendationOutcome, analyzeNeeds, buildOutcome, buildRecommendationReply, canonicalJson, fingerprintOf,
  RECOMMENDATION_RULES_VERSION,
} from "./recommendation";
import { clientRecommendationView } from "./recommendationText";

// Synthetic catalogue and profiles for tests only: invented products, ids, URLs and evidence. Nothing here is real.
const citation = (page: number, text: string, sha = "a"): Citation => ({
  document_id: "00000000-0000-4000-8000-00000000d0c1",
  document_type: "product_brochure",
  source_url: "https://www.example-insurer.test/docs/synthetic.pdf",
  sha256: sha.repeat(64),
  page_number: page,
  source_section: null,
  evidence_text: text,
});

let next = 0;
const fact = (fact_type: string, value: unknown, extra: Partial<CatalogFact> = {}): CatalogFact => ({
  fact_id: `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}`,
  fact_type,
  display_name: null,
  fact_aspect: null,
  value,
  conditions: {},
  use: "hard_filter_candidate",
  hard_condition: true,
  basis: "human_review",
  verification: null,
  conflicts_with: [],
  citations: [citation(3, `合成證據：${fact_type}`)],
  ...extra,
});
const entryAge = (min: number, max: number) => fact("entry_age", { min: { value: min, unit: "years" }, max: { value: max, unit: "years" } });
const nearest = () => fact("age_basis", { value: "age_nearest_birthday" }, { citations: [citation(4, "合成證據：最接近生日年齡")] });
const explanation = (fact_type: string, page: number) =>
  fact(fact_type, { stated: true }, { use: "explanation", hard_condition: false, citations: [citation(page, `合成證據：${fact_type}`)] });

let productN = 0;
const product = (name: string, subcategory: string, facts: CatalogFact[], extra: Partial<CatalogProduct> = {}): CatalogProduct => {
  const n = ++productN;
  return {
    product_id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    slug: `synthetic-${n}`,
    name_zh_hk: name,
    name_en: null,
    category: "synthetic",
    subcategory,
    status: "active",
    official_product_url: null,
    version: { version_id: `00000000-0000-4000-8000-${String(500 + n).padStart(12, "0")}`, version_label: `SYN-${n}`, status: "published", approved_at: "2026-10-01T00:00:00Z", publish_basis: "human_review" },
    exclusions: [],
    fact_counts: { total: facts.length, approved: facts.length, needs_review: 0, machine_verified: 0, usable: facts.length },
    facts,
    open_conditions: [],
    ...extra,
  };
};
const life = (name: string, extra: Partial<CatalogProduct> = {}) => product(name, "life_protection", [entryAge(18, 65), nearest()], extra);
const ci = (name: string) => product(name, "critical_illness", [entryAge(18, 65), nearest()]);
const savings = (name: string, facts: CatalogFact[] = []) => product(name, "savings", [entryAge(0, 70), nearest(), ...facts]);
const snapshot = (...products: CatalogProduct[]): CatalogSnapshot => ({ generated_at: "2026-10-11T00:00:00Z", products });

// A confirmed age nearest birthday and the details matching asks for, so a product can be fully checked.
const profile = (patch: Partial<ClientProfile> = {}): ClientProfile => ({
  ...blankClient(),
  age: 40,
  age_basis: "age_nearest_birthday",
  preferred_currency: "HKD",
  annual_premium_budget: 24000,
  health_summary: "合成：無已知病歷",
  goals: ["人壽保障"],
  ...patch,
});

const results = (outcome: RecommendationOutcome) => {
  if (outcome.kind !== "results") throw new Error(`expected results, got ${outcome.kind}`);
  return outcome;
};
const need = (items: NeedItem[], rule: string, field?: string) =>
  items.filter((i) => i.rule === rule && (field === undefined || i.client_inputs.some((x) => x.field === field)));
const allReasons = (outcome: ReturnType<typeof results>): Reason[] => [
  ...outcome.needs.items,
  ...outcome.recommendation.tiers.map((t) => t.reason),
  ...outcome.recommendation.candidates.flatMap((c) => [...c.relevance, ...c.tradeoffs, ...c.open_items]),
];
// Wording that would assert something the data cannot support.
const CLAIMS = /保障不足|保障缺口為|應買保額|建議保額|可負擔|負擔得起|核保通過|可以投保|保證回報|保本|安全的|最適合|適合您購買|評分/;

describe("needs: unknown is never zero, none or a pass", () => {
  it("separates unknown from zero for income, expenses, debt and liquid assets", () => {
    const unknown = analyzeNeeds(profile()).items;
    for (const field of ["monthly_income", "monthly_expenses", "total_debt", "liquid_assets"]) {
      expect(need(unknown, "unknown_field", field), field).toHaveLength(1);
    }
    expect(need(unknown, "monthly_balance")).toHaveLength(0);
    expect(need(unknown, "no_surplus")).toHaveLength(0);

    const zero = analyzeNeeds(profile({ monthly_income: 0, monthly_expenses: 0, total_debt: 0, liquid_assets: 0 })).items;
    expect(need(zero, "unknown_field").map((i) => i.client_inputs[0].field)).not.toEqual(expect.arrayContaining(["monthly_income", "monthly_expenses", "total_debt", "liquid_assets"]));
    // 0 income and 0 expenses: a known balance of 0, a funding prompt, never "unknown".
    expect(need(zero, "no_surplus")).toHaveLength(1);
    expect(need(zero, "debt_recorded")[0].adviser_text).toContain("沒有負債（0）");
    expect(need(zero, "liquid_assets")[0].client_inputs[0].value).toBe("HKD 0");
  });

  it("records an unknown income as unknown, never as a zero income with a deficit", () => {
    const items = analyzeNeeds(profile({ monthly_income: null, monthly_expenses: 20000 })).items;
    expect(need(items, "no_surplus")).toHaveLength(0);
    expect(need(items, "unknown_field", "monthly_income")[0].adviser_text).toContain("不當作 0");
  });

  it("gives funding prompts from arithmetic only, never a ratio, reserve months or a purchase threshold", () => {
    const items = analyzeNeeds(profile({ monthly_income: 30000, monthly_expenses: 28000, annual_premium_budget: 36000, liquid_assets: 10000 })).items;
    expect(need(items, "budget_over_surplus")).toHaveLength(1); // HKD 3,000/month budget against HKD 2,000/month left
    expect(need(items, "liquid_assets")[0].adviser_text).toContain("不設備用金門檻");
    expect(need(items, "liquid_assets")[0].client_text).toBeNull(); // no reserve-month judgement reaches the client
    for (const item of items) expect(item.adviser_text).not.toMatch(/少於\s*\d+\s*個月|收入的\s*\d+\s*[%％]|\d+\s*倍/);
  });

  it("never reads a budget as affordability: there is no quotation", () => {
    const item = need(analyzeNeeds(profile({ annual_premium_budget: 50000 })).items, "budget_recorded")[0];
    expect(item.adviser_text).toContain("不判斷任何產品的保費是否在預算內");
  });
});

describe("needs: family responsibilities and existing cover", () => {
  it("turns dependents into a discussion direction, kept apart from the stated goals, with no sum assured or gap", () => {
    const derived = analyzeNeeds(profile({ dependents: 2, goals: ["儲蓄增值"] }));
    const item = need(derived.items, "family_dependents")[0];
    expect(item.kind).toBe("derived_direction");
    expect(item.adviser_text).toContain("並非客戶提出的目標");
    expect(derived.stated_goals).toEqual([{ goal: "儲蓄增值", order: 1 }]); // the derived direction did not become a goal

    const stated = need(analyzeNeeds(profile({ dependents: 2, goals: ["家庭保障"] })).items, "family_dependents")[0];
    expect(stated.kind).toBe("observation");
    for (const text of [item.client_text, stated.client_text]) expect(text).not.toMatch(CLAIMS);
    for (const text of [item.adviser_text, stated.adviser_text]) expect(text).toMatch(/未計算(應買)?保額/);

    expect(need(analyzeNeeds(profile({ dependents: 0 })).items, "family_none")).toHaveLength(1);
    expect(need(analyzeNeeds(profile({ dependents: null })).items, "unknown_field", "dependents")[0].adviser_text).toContain("不當作沒有受養人");
  });

  it("keeps the derived direction from changing the candidates", () => {
    const catalogue = snapshot(life("合成人壽 A"), savings("合成儲蓄 B"));
    const outcome = results(buildOutcome(catalogue, profile({ dependents: 3, goals: ["儲蓄增值"], years_until_funds_needed: 15 })));
    expect(outcome.recommendation.candidates.map((c) => c.name)).toEqual(["合成儲蓄 B"]);
    expect(outcome.recommendation.excluded.map((e) => [e.name, e.why])).toEqual([["合成人壽 A", "not_relevant"]]);
  });

  it("treats unknown, none and some cover differently, and never calls cover enough or not enough", () => {
    const run = (patch: Partial<ClientProfile>) => results(buildOutcome(snapshot(life("合成人壽 A")), profile(patch))).recommendation.candidates[0];
    const unknown = run({ existing_coverage_status: "unknown" });
    expect(unknown.open_items.map((r) => r.rule)).toContain("coverage_unknown");
    const none = run({ existing_coverage_status: "none" });
    expect(none.open_items.map((r) => r.rule)).not.toContain("coverage_unknown");
    expect(none.open_items.map((r) => r.rule)).not.toContain("coverage_overlap");
    const some = run({ existing_coverage_status: "some", existing_coverage: [{ coverage_type: "合成團體醫療", source: "employer", sum_assured: null, currency: "HKD" }] });
    const overlap = some.open_items.find((r) => r.rule === "coverage_overlap")!;
    expect(overlap.adviser_text).toContain("部分未記錄，未判斷是否足夠");
    expect(overlap.client_text).toContain("合成團體醫療");
    for (const r of [...unknown.open_items, ...some.open_items]) expect(`${r.adviser_text}${r.client_text}`).not.toMatch(CLAIMS);

    const coverNeeds = analyzeNeeds(profile({ existing_coverage_status: "some", existing_coverage: [] })).items;
    expect(need(coverNeeds, "coverage_details_missing")).toHaveLength(1);
  });

  it("supports a life candidate with the dependents only as a discussion start", () => {
    const candidate = results(buildOutcome(snapshot(life("合成人壽 A")), profile({ dependents: 2, goals: ["家庭保障"] }))).recommendation.candidates[0];
    const reason = candidate.relevance.find((r) => r.rule === "family_dependents")!;
    expect(reason.client_inputs).toEqual([{ field: "dependents", label: "受養人數目", value: "2 人" }]);
    expect(reason.adviser_text).toContain("未計算保額");
  });
});

describe("needs: risk and time frame", () => {
  it("does not read a low risk tolerance as a safe or capital-protected product", () => {
    const outcome = results(
      buildOutcome(snapshot(savings("合成儲蓄 B", [explanation("non_guaranteed_bonus", 9)])), profile({ goals: ["儲蓄增值"], risk_tolerance: "low", loss_capacity: "low", years_until_funds_needed: 20 })),
    );
    const candidate = outcome.recommendation.candidates[0];
    const risk = candidate.tradeoffs.find((r) => r.rule === "risk_profile")!;
    expect(risk.adviser_text).toContain("不會因此視為產品保本或安全");
    const nonGuaranteed = candidate.tradeoffs.find((r) => r.rule === "non_guaranteed")!;
    expect(nonGuaranteed.facts.map((f) => f.citations[0].page_number)).toEqual([9]);
    for (const r of allReasons(outcome)) expect(r.client_text ?? "").not.toMatch(CLAIMS);
  });

  it("asks for an unknown loss capacity and flags a mismatch, without deciding anything", () => {
    expect(need(analyzeNeeds(profile({ risk_tolerance: "high" })).items, "unknown_field", "loss_capacity")).toHaveLength(1);
    expect(need(analyzeNeeds(profile({ risk_tolerance: "high", loss_capacity: "low" })).items, "risk_mismatch")).toHaveLength(1);
    const outcome = results(buildOutcome(snapshot(savings("合成儲蓄 B")), profile({ goals: ["儲蓄增值"], years_until_funds_needed: 20 })));
    expect(outcome.recommendation.candidates[0].open_items.map((r) => r.id)).toContain(`${outcome.recommendation.candidates[0].product_id}:risk_profile:unknown`);
  });

  it("asks when a long-term goal has no time frame, and keeps the product to confirm first", () => {
    const outcome = results(buildOutcome(snapshot(savings("合成儲蓄 B", [explanation("liquidity_risk", 7)])), profile({ goals: ["儲蓄增值"] })));
    expect(need(outcome.needs.items, "unknown_field", "years_until_funds_needed")).toHaveLength(1);
    const candidate = outcome.recommendation.candidates[0];
    expect(candidate.group).toBe("confirm_first");
    const liquidity = candidate.open_items.find((r) => r.id.endsWith("check_open:liquidity"))!;
    expect(liquidity.facts.map((f) => f.label)).toEqual(["流動性風險"]);
  });

  it("states the liquidity trade-off with its source when the time frame is long", () => {
    const candidate = results(buildOutcome(snapshot(savings("合成儲蓄 B", [explanation("liquidity_risk", 7)])), profile({ goals: ["儲蓄增值"], years_until_funds_needed: 15, risk_tolerance: "medium", loss_capacity: "medium" })))
      .recommendation.candidates[0];
    const trade = candidate.tradeoffs.find((r) => r.rule === "liquidity_tradeoff")!;
    expect(trade.facts[0].citations[0].evidence_text).toBe("合成證據：liquidity_risk");
    expect(trade.client_text).toContain("15 年後");
  });
});

describe("explainable order", () => {
  it("follows the order of the stated goals, with the reason shown", () => {
    const catalogue = snapshot(life("合成人壽 A"), ci("合成危疾 C"));
    const lifeFirst = results(buildOutcome(catalogue, profile({ goals: ["人壽保障", "危疾保障"] }))).recommendation;
    const ciFirst = results(buildOutcome(catalogue, profile({ goals: ["危疾保障", "人壽保障"] }))).recommendation;
    expect(lifeFirst.candidates.map((c) => c.name)).toEqual(["合成人壽 A", "合成危疾 C"]);
    expect(ciFirst.candidates.map((c) => c.name)).toEqual(["合成危疾 C", "合成人壽 A"]);
    expect(ciFirst.tiers[0].reason.adviser_text).toContain("排第 1 位的目標「危疾保障」");
    expect(ciFirst.tiers.every((t) => !t.tied)).toBe(true);
  });

  it("ties products that serve the same earliest goal: no evidence tells them apart", () => {
    const outcome = results(buildOutcome(snapshot(life("合成人壽 乙"), life("合成人壽 甲")), profile()));
    const [tier] = outcome.recommendation.tiers;
    expect(outcome.recommendation.tiers).toHaveLength(1);
    expect(tier.tied).toBe(true);
    expect(tier.product_ids).toHaveLength(2);
    expect(tier.reason.adviser_text).toContain("沒有證據區分優劣，並列");
    expect(clientRecommendationView(await_(outcome))!.tiers[0].tie_note).toContain("排列不分先後");
  });

  it("puts every-check-met before to-confirm-first, whatever the goal order", () => {
    const open = life("合成人壽 待核", { open_conditions: [{ fact_type: "residency_requirement", display_name: "居住要求", reason: "needs_review", count: 1 }] });
    const outcome = results(buildOutcome(snapshot(open, ci("合成危疾 C")), profile({ goals: ["人壽保障", "危疾保障"] })));
    expect(outcome.recommendation.tiers.map((t) => [t.group, t.lead_goal?.goal])).toEqual([["discuss", "危疾保障"], ["confirm_first", "人壽保障"]]);
  });

  it("keeps matching's status: the recommendation never upgrades a product", () => {
    const catalogue = snapshot(life("合成人壽 A"), savings("合成儲蓄 B"), ci("合成危疾 C"));
    const client = profile({ goals: ["儲蓄增值", "人壽保障", "危疾保障"] });
    const outcome = results(buildOutcome(catalogue, client));
    const matching = matchCatalog(catalogue, client);
    if (matching.kind !== "results") throw new Error();
    expect(outcome.matching).toEqual(matching);
    for (const candidate of outcome.recommendation.candidates) {
      expect(candidate.status).toBe(matching.candidates.find((m) => m.product.product_id === candidate.product_id)!.status);
      if (candidate.group === "discuss") expect(candidate.status).toBe("eligible");
    }
  });
});

describe("gates are not bypassed", () => {
  it("never lists a product outside the entry age, or one the catalogue cannot use", () => {
    const excluded = life("合成人壽 停用", { status: "draft", version: null, exclusions: ["product_not_active"], facts: [] });
    const outcome = results(buildOutcome(snapshot(life("合成人壽 A"), excluded), profile({ age: 70 })));
    expect(outcome.recommendation.candidates).toEqual([]);
    expect(outcome.recommendation.excluded.map((e) => [e.name, e.why])).toEqual([["合成人壽 A", "ineligible"]]);
    expect(JSON.stringify(outcome.recommendation)).not.toContain("合成人壽 停用");
    expect(clientRecommendationView(await_(outcome))).toBeNull();
  });

  it("produces no candidate on a missing or unconfirmed age", () => {
    expect(buildOutcome(snapshot(life("合成人壽 A")), profile({ age: null })).kind).toBe("age_not_ready");
    const unconfirmed = buildOutcome(snapshot(life("合成人壽 A")), profile({ age_basis: null }));
    expect(unconfirmed).toMatchObject({ kind: "age_not_ready", readiness: "age_unconfirmed" });
  });

  it("reports an empty catalogue and one with nothing usable as such", () => {
    expect(buildOutcome(snapshot(), profile()).kind).toBe("empty_catalog");
    const draft = life("合成人壽 停用", { status: "draft", version: null, exclusions: ["product_not_active"], facts: [] });
    expect(buildOutcome(snapshot(draft), profile()).kind).toBe("no_recommendable_products");
  });

  it("keeps an open hard condition, an unknown currency and no quotation as items to confirm", () => {
    const open = life("合成人壽 待核", { open_conditions: [{ fact_type: "residency_requirement", display_name: "居住要求", reason: "needs_review", count: 1 }] });
    const candidate = results(buildOutcome(snapshot(open), profile())).recommendation.candidates[0];
    expect(candidate.group).toBe("confirm_first");
    expect(candidate.open_items.map((r) => r.rule)).toEqual(expect.arrayContaining(["check_open", "no_quotation"]));
    expect(candidate.open_items.find((r) => r.rule === "check_open")!.client_text).toContain("仍在核對中");
  });
});

describe("reasons and citations agree", () => {
  it("cites only facts of the product, with their own citations, and summarises exactly those pages", () => {
    const catalogue = snapshot(savings("合成儲蓄 B", [explanation("liquidity_risk", 7), explanation("non_guaranteed_bonus", 9)]), life("合成人壽 A"));
    const outcome = results(buildOutcome(catalogue, profile({ goals: ["儲蓄增值", "人壽保障"], years_until_funds_needed: 2 })));
    for (const candidate of outcome.recommendation.candidates) {
      const product = catalogue.products.find((p) => p.product_id === candidate.product_id)!;
      const reasons = [...candidate.relevance, ...candidate.tradeoffs, ...candidate.open_items];
      const cited = reasons.flatMap((r) => r.facts);
      for (const ref of cited) expect(product.facts.find((f) => f.fact_id === ref.fact_id)?.citations).toEqual(ref.citations);
      const checkFacts = outcome.matching.candidates.find((m) => m.product.product_id === candidate.product_id)!.checks.flatMap((c) => c.facts);
      const pages = [...new Set([...cited, ...checkFacts].flatMap((f) => f.citations.map((c) => c.page_number)))].sort((a, b) => a - b);
      expect(candidate.sources.flatMap((s) => s.pages)).toEqual(pages);
      // Every reason has the rule and the client inputs it rests on; ids are unique.
      expect(new Set(reasons.map((r) => r.id)).size).toBe(reasons.length);
    }
  });

  it("says category relevance is category level only", () => {
    const candidate = results(buildOutcome(snapshot(life("合成人壽 A")), profile())).recommendation.candidates[0];
    expect(candidate.relevance[0]).toMatchObject({ rule: "goal_category", facts: [] });
    expect(candidate.relevance[0].adviser_text).toContain("類別層面的相關");
    expect(candidate.relevance[0].adviser_text).toContain("未有證據顯示此產品比同類產品更合適");
  });

  it("makes no claim the data cannot support, whatever is unknown", () => {
    const catalogue = snapshot(life("合成人壽 A"), savings("合成儲蓄 B", [explanation("liquidity_risk", 7)]), ci("合成危疾 C"));
    for (const client of [
      { ...blankClient(), age: 40, age_basis: "age_nearest_birthday" as const, goals: ["人壽保障", "儲蓄增值", "危疾保障"] },
      profile({ goals: ["家庭保障", "儲蓄增值"], dependents: 3, monthly_income: 0, monthly_expenses: 50000, existing_coverage_status: "none" }),
    ]) {
      const outcome = results(buildOutcome(catalogue, client));
      for (const r of allReasons(outcome)) expect(r.client_text ?? "", r.id).not.toMatch(CLAIMS);
    }
  });
});

describe("fingerprint binds the whole result", () => {
  const catalogue = snapshot(life("合成人壽 A"));
  it("is stable for the same content and ignores the read time", async () => {
    const a = await buildRecommendationReply(catalogue, profile());
    const b = await buildRecommendationReply({ ...catalogue, generated_at: "2026-10-12T00:00:00Z" }, profile());
    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(a.rules_version).toBe(RECOMMENDATION_RULES_VERSION);
  });

  it("changes with the profile, the product version and a source document", async () => {
    const base = (await buildRecommendationReply(catalogue, profile())).fingerprint;
    expect((await buildRecommendationReply(catalogue, profile({ dependents: 1 }))).fingerprint).not.toBe(base);
    const [p] = catalogue.products;
    const relabelled = snapshot({ ...p, version: { ...p.version!, version_label: "SYN-NEW" } });
    expect((await buildRecommendationReply(relabelled, profile())).fingerprint).not.toBe(base);
    const resourced = snapshot({ ...p, facts: p.facts.map((f, i) => (i === 0 ? { ...f, citations: [citation(3, f.citations[0].evidence_text, "b")] } : f)) });
    expect((await buildRecommendationReply(resourced, profile())).fingerprint).not.toBe(base);
  });

  it("hashes a canonical form: key order does not matter", async () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: null }] })).toBe('{"a":[{"c":null,"d":2}],"b":1}');
    const outcome = buildOutcome(catalogue, profile());
    const reordered = Object.fromEntries(Object.entries(profile()).reverse()) as ClientProfile;
    expect(await fingerprintOf("x", reordered, catalogue, outcome)).toBe(await fingerprintOf("x", profile(), catalogue, outcome));
  });
});

// The client view only needs the outcome; the reply wrapper is built synchronously here.
function await_(outcome: RecommendationOutcome) {
  return { rules_version: RECOMMENDATION_RULES_VERSION, snapshot: snapshot(), outcome, fingerprint: "0".repeat(64) };
}
