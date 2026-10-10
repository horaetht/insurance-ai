import { describe, expect, it } from "vitest";
import { conditionText, factLabel, factText } from "./factText";

// Synthetic values in the shapes the importer stores (#76); not real product data.
const money = (...pairs: [number, string][]) => ({ options: pairs.map(([amount, currency]) => ({ amount, currency })) });

describe("factText", () => {
  it("states a per-instalment minimum premium as per payment, per currency, without converting or totalling", () => {
    const text = factText({ fact_type: "minimum_premium", value: money([315, "USD"], [2700, "HKD"]), conditions: { premium_payment_term: "3_years", payment_frequency: "monthly" } });
    expect(text).toBe("3年繳費，每月繳付：每期最低保費（每月一期） 315美元／2,700港元（按所選保單貨幣，各幣種分別列出，並非換算；只是投保門檻，不是報價）");
    // Never a yearly figure (315 × 12) and never a single total across currencies.
    expect(text).not.toContain("3,780");
    expect(text).not.toContain("每年");
  });

  it("states the single-premium minimum as a one-off amount, not a payment mode", () => {
    expect(factText({ fact_type: "minimum_premium", value: money([6500, "USD"]), conditions: { premium_payment_term: "single" } }))
      .toBe("整付保費：整付保費最低金額 6,500美元（按所選保單貨幣，各幣種分別列出，並非換算；只是投保門檻，不是報價）");
  });

  it("lists payment modes per payment term", () => {
    expect(factText({ fact_type: "premium_frequency", value: { options: ["annual", "semi_annual", "quarterly", "monthly"] }, conditions: { premium_payment_term: "5_years" } }))
      .toBe("5年繳費：每年／每半年／每季／每月");
    expect(factText({ fact_type: "premium_frequency", value: { options: ["single"] }, conditions: { premium_payment_term: "single" } }))
      .toBe("整付保費：整付（一次過繳付）");
  });

  it("restates a supported age basis and says nothing for any other code (#5)", () => {
    expect(factText({ fact_type: "age_basis", value: { value: "age_nearest_birthday", label_zh: "合成" }, conditions: {} })).toBe("按最接近生日年齡計算");
    expect(factText({ fact_type: "age_basis", value: { value: "age_last_birthday" }, conditions: {} })).toBeNull();
  });

  it("says nothing rather than guess", () => {
    expect(factText({ fact_type: "minimum_premium", value: money([1, "XYZ"]), conditions: {} })).toBeNull();
    expect(factText({ fact_type: "minimum_premium", value: money([1, "USD"]), conditions: { premium_payment_term: "3_years" } })).toBeNull(); // no mode
    expect(factText({ fact_type: "premium_frequency", value: { options: ["weekly"] }, conditions: {} })).toBeNull();
    expect(factText({ fact_type: "premium_frequency", value: { options: ["annual"] }, conditions: { unknown_key: 1 } })).toBeNull();
    expect(factText({ fact_type: "entry_age", value: {}, conditions: {} })).toBeNull();
    expect(conditionText({ premium_payment_term: { to_age: 75 }, issue_region: "MO" })).toBe("繳費至75歲，澳門簽發");
  });

  it("labels a type without a vocabulary display name in Chinese, and keeps a stored display name", () => {
    expect(factLabel({ display_name: null, fact_type: "premium_frequency" })).toBe("保費繳付方式");
    expect(factLabel({ display_name: "自訂名稱", fact_type: "premium_frequency" })).toBe("自訂名稱");
    expect(factLabel({ display_name: null, fact_type: "unlisted_type" })).toBe("unlisted_type");
  });
});
