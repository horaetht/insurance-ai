import { describe, expect, it } from "vitest";
import { blankClient, type ClientProfile } from "./client";
import type { CatalogFact, CatalogProduct, CatalogSnapshot } from "./catalog";
import { LIQUIDITY_GENERAL_CLIENT, LIQUIDITY_SOURCED_CLIENT, buildRecommendationReply, RULES } from "./recommendation";
import { clientRecommendationView } from "./recommendationText";

// Synthetic only: invented products and evidence.
let n = 0;
const fact = (fact_type: string, value: unknown, extra: Partial<CatalogFact> = {}): CatalogFact => ({
  fact_id: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, fact_type, display_name: null, fact_aspect: null, value, conditions: {},
  use: "hard_filter_candidate", hard_condition: true, basis: "machine_verification", verification: { policy_version: "mv-1", verifier_version: "mv-1.0" },
  conflicts_with: [],
  citations: [{ document_id: "00000000-0000-4000-8000-00000000d0c1", document_type: "product_brochure", source_url: "https://www.example-insurer.test/s.pdf",
    sha256: "e".repeat(64), page_number: 3, source_section: "第二節", evidence_text: `合成原文：${fact_type}` }],
  ...extra,
});
const product = (name: string, subcategory: string, facts: CatalogFact[], extra: Partial<CatalogProduct> = {}): CatalogProduct => ({
  product_id: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, slug: `syn-${n}`, name_zh_hk: name, name_en: null, category: "synthetic", subcategory,
  status: "active", official_product_url: null,
  version: { version_id: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, version_label: "SYN-V1", status: "published", approved_at: null, publish_basis: "machine_verification" },
  exclusions: [], fact_counts: { total: 2, approved: 0, needs_review: 0, machine_verified: 2, usable: 2 }, facts, open_conditions: [], ...extra,
});
const age = () => fact("entry_age", { min: { value: 18, unit: "years" }, max: { value: 65, unit: "years" } });
const basis = () => fact("age_basis", { value: "age_nearest_birthday" });
const snapshot = (...products: CatalogProduct[]): CatalogSnapshot => ({ generated_at: "2026-10-11T00:00:00Z", products });
const client = (patch: Partial<ClientProfile> = {}): ClientProfile => ({
  ...blankClient(), age: 38, age_basis: "age_nearest_birthday", preferred_currency: "HKD", ...patch,
});

const flatten = (value: unknown): string => JSON.stringify(value);

describe("client wording", () => {
  it("explains needs, directions, each candidate, trade-offs and items to confirm in plain words", async () => {
    const reply = await buildRecommendationReply(
      snapshot(
        product("合成定期 A", "life_protection", [age(), basis()], { open_conditions: [{ fact_type: "residency_requirement", display_name: "居住要求", reason: "needs_review", count: 1 }] }),
        product("合成儲蓄 B", "savings", [age(), basis(), fact("liquidity_risk", { stated: true }, { use: "explanation", hard_condition: false })]),
      ),
      client({ goals: ["家庭保障", "儲蓄增值"], dependents: 2, monthly_income: 60000, monthly_expenses: 42000, years_until_funds_needed: 2 }),
    );
    const view = clientRecommendationView(reply)!;
    expect(view.directions.slice(0, 2).map((d) => d.title)).toEqual(["第 1 位：家庭保障", "第 2 位：儲蓄增值"]);
    const [first, second] = view.tiers;
    expect(first.candidates[0]).toMatchObject({ name: "合成定期 A", relation: "與您排第 1 位的目標「家庭保障」相關", status_text: "仍有事項需要確認，現階段不代表適合您。" });
    expect(first.candidates[0].why_general.join()).toContain("家庭保障");
    expect(first.candidates[0].why_general.join()).toContain("只是類別上的相關");
    expect(first.candidates[0].why_specific).toEqual([]); // no brochure feature, so no specific link
    expect(first.candidates[0].to_confirm.join()).toContain("仍在核對中");
    expect(first.candidates[0].source).toBe("資料來源：合成定期 A（產品版本 SYN-V1）・產品冊子第 3 頁");
    expect(second.candidates[0].to_confirm.join()).toContain("2 年內需要用錢");
    expect(view.closing.join()).toContain("並非最終建議");
  });

  it("never shows adviser-only content: SHA-256, verification, rule ids, statuses, evidence or adviser notes", async () => {
    const reply = await buildRecommendationReply(snapshot(product("合成定期 A", "life_protection", [age(), basis()])), client({ goals: ["人壽保障"] }));
    const text = flatten(clientRecommendationView(reply));
    const forbidden = [
      "e".repeat(12), "SHA", "mv-1", "機器核驗", "人工覆核", "needs_confirmation", "eligible", "初步條件符合", "合成原文", "第二節",
      ...Object.keys(RULES), "規則", "類別層面", "fact", "check_open",
    ];
    for (const word of forbidden) expect(text, word).not.toContain(word);
    expect(text).not.toMatch(/保費為|回報率|保證回報|核保通過|最適合|適合您購買/);
  });

  it("does not word a product that still needs confirmation as suitable", async () => {
    const reply = await buildRecommendationReply(snapshot(product("合成定期 A", "life_protection", [age()])), client({ goals: ["人壽保障"] }));
    const candidate = clientRecommendationView(reply)!.tiers[0].candidates[0];
    expect(candidate.status_text).toBe("仍有事項需要確認，現階段不代表適合您。");
    expect(candidate.to_confirm).toContain("投保年齡需按產品文件再確認。");
  });

  it("shows nothing product-related without a candidate tied to a stated goal", async () => {
    expect(clientRecommendationView(await buildRecommendationReply(snapshot(product("合成定期 A", "life_protection", [age(), basis()])), client({ goals: [] })))).toBeNull();
    expect(clientRecommendationView(await buildRecommendationReply(snapshot(), client()))).toBeNull();
    expect(clientRecommendationView(await buildRecommendationReply(snapshot(product("合成定期 A", "life_protection", [age(), basis()])), client({ age: 70, goals: ["人壽保障"] })))).toBeNull();
  });

  it("labels a derived direction as not the client's goal", async () => {
    const reply = await buildRecommendationReply(snapshot(product("合成儲蓄 B", "savings", [age(), basis()])), client({ goals: ["儲蓄增值"], dependents: 1, years_until_funds_needed: 12 }));
    const derived = clientRecommendationView(reply)!.directions.find((d) => d.derived)!;
    expect(derived.title).toBe("另外可以考慮");
    expect(derived.text).toContain("不是您提出的目標");
  });

  describe("risk wording stays within what the product source supports", () => {
    const explanation = (fact_type: string) => fact(fact_type, { stated: true }, { use: "explanation", hard_condition: false });
    const candidateOf = async (facts: CatalogFact[], patch: Partial<ClientProfile>) => {
      const reply = await buildRecommendationReply(snapshot(product("合成儲蓄 B", "savings", [age(), basis(), ...facts])), client({ goals: ["儲蓄增值"], ...patch }));
      if (reply.outcome.kind !== "results") throw new Error(reply.outcome.kind);
      return { client: clientRecommendationView(reply)!.tiers[0].candidates[0], adviser: reply.outcome.recommendation.candidates[0] };
    };
    // Specific consequences no cited fact type establishes by itself.
    const OVERREACH = /少於已繳保費|有損失|退保損失|收費|鎖定期|保本|實際可取回|整份計劃屬/;

    it.each([["a short time frame", 2], ["a long time frame", 15], ["an unknown time frame", null]])(
      "calls liquidity a general prompt, with the product's terms unconfirmed, when no product source exists (%s)",
      async (_, years) => {
        const { client: view } = await candidateOf([], { years_until_funds_needed: years as number | null, risk_tolerance: "low", loss_capacity: "low" });
        const text = [...view.tradeoffs, ...view.to_confirm].join(" / ");
        expect(text).toContain(LIQUIDITY_GENERAL_CLIENT);
        expect(text).toContain("此產品的相關條款尚待確認");
        expect(text).not.toContain(LIQUIDITY_SOURCED_CLIENT);
        expect(text).not.toMatch(OVERREACH);
      },
    );

    it.each([["early_surrender_risk", 2], ["liquidity_risk", 15]])("says only that the documents cover the subject when a %s fact is cited", async (type, years) => {
      const { client: view, adviser } = await candidateOf([explanation(type)], { years_until_funds_needed: years, risk_tolerance: "low", loss_capacity: "low" });
      const text = [...view.tradeoffs, ...view.to_confirm].join(" / ");
      expect(text).toContain(LIQUIDITY_SOURCED_CLIENT);
      expect(text).not.toContain("一般資金安排提示");
      expect(text).not.toMatch(OVERREACH);
      // The adviser keeps the fact, its source, page and original text.
      const cited = [...adviser.tradeoffs, ...adviser.open_items].flatMap((r) => r.facts).find((f) => f.citations[0].evidence_text === `合成原文：${type}`)!;
      expect(cited.citations[0]).toMatchObject({ page_number: 3, sha256: "e".repeat(64) });
    });

    it("does not stretch a non-guaranteed benefit to the whole plan or to amounts", async () => {
      const { client: view, adviser } = await candidateOf([explanation("non_guaranteed_bonus")], { years_until_funds_needed: 15, risk_tolerance: "medium", loss_capacity: "medium" });
      const line = view.tradeoffs.find((t) => t.includes("非保證"))!;
      expect(line).toContain("只涉及文件所列的相關利益");
      expect(line).toContain("並不代表整份計劃的性質");
      expect(view.tradeoffs.join(" / ")).not.toMatch(OVERREACH);
      const reason = adviser.tradeoffs.find((r) => r.rule === "non_guaranteed")!;
      expect(reason.adviser_text).toContain("非保證紅利");
      expect(reason.facts.map((f) => f.citations[0].evidence_text)).toEqual(["合成原文：non_guaranteed_bonus"]);
      expect(JSON.stringify(view)).not.toMatch(/non_guaranteed|e{12}|mv-1/);
    });
  });
});
