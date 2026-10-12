// Plain-language text for verified product facts (#76). Display only: it restates a fact's own value and conditions,
// never derives a premium, converts a currency, or compares anything with the client's budget.
import type { CatalogFact } from "./catalog.ts";
import { AGE_BASES, AGE_BASIS_LABELS, type AgeBasis } from "./client.ts";

// Used when the vocabulary has no Chinese display name (product_fact_types.display_name_zh_hk is null).
export const FACT_TYPE_LABELS: Readonly<Record<string, string>> = {
  entry_age: "投保年齡",
  coverage_term: "保障年期",
  premium_payment_term: "保費繳付期",
  level_premium_period: "水平保費期",
  whole_life_or_term: "終身／定期",
  savings_component: "儲蓄成分",
  product_type: "產品類型",
  age_basis: "年齡計算方式",
  premium_frequency: "保費繳付方式",
  plan_options: "計劃選項",
  deductible_options: "自付費選項",
  annuity_type: "年金類型",
  vhis_certification: "自願醫保認證",
  minimum_nominal_amount: "最低名義金額",
  minimum_premium: "最低保費",
  issue_region: "簽發地區",
  payment_currencies: "付款貨幣",
  policy_currency: "保單貨幣",
  early_surrender_risk: "提早退保風險",
  liquidity_risk: "流動性風險",
  surrender_charge: "退保費用",
  non_guaranteed_bonus: "非保證紅利",
  non_guaranteed_income_option: "非保證入息選項",
};

const FREQUENCY: Readonly<Record<string, string>> = { annual: "每年", semi_annual: "每半年", quarterly: "每季", monthly: "每月", single: "整付（一次過繳付）" };
export const CURRENCY: Readonly<Record<string, string>> = {
  HKD: "港元", USD: "美元", CNY: "人民幣", CAD: "加元", AUD: "澳元", GBP: "英鎊", SGD: "新加坡元", MOP: "澳門幣",
};
const REGION: Readonly<Record<string, string>> = { HK: "香港", MO: "澳門" };

export const factLabel = (fact: Pick<CatalogFact, "display_name" | "fact_type">) => fact.display_name ?? FACT_TYPE_LABELS[fact.fact_type] ?? fact.fact_type;

function paymentTerm(value: unknown): string | null {
  if (value === "single") return "整付保費";
  if (typeof value === "string" && /^\d+_years$/.test(value)) return `${parseInt(value, 10)}年繳費`;
  if (typeof value === "object" && value !== null && typeof (value as { to_age?: unknown }).to_age === "number") return `繳費至${(value as { to_age: number }).to_age}歲`;
  return null;
}

/** The conditions in words, or null when any key or value is not one this module knows (then nothing is guessed). */
export function conditionText(conditions: Record<string, unknown>): string | null {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(conditions)) {
    const text =
      key === "premium_payment_term" ? paymentTerm(value)
      : key === "payment_frequency" && typeof value === "string" && value in FREQUENCY ? `${FREQUENCY[value]}繳付`
      : key === "issue_region" && typeof value === "string" && value in REGION ? `${REGION[value]}簽發`
      : key === "level_premium_period_years" && typeof value === "number" ? `首個水平保費期${value}年`
      : key === "plan_role" && (value === "base_plan" || value === "rider") ? (value === "base_plan" ? "基本計劃" : "附加保障")
      : null;
    if (text === null) return null;
    parts.push(text);
  }
  return parts.join("，");
}

function amounts(value: unknown): string | null {
  const options = (value as { options?: unknown } | null)?.options;
  if (!Array.isArray(options) || options.length === 0) return null;
  const words = options.map((o) => {
    const { amount, currency } = (o ?? {}) as { amount?: unknown; currency?: unknown };
    return typeof amount === "number" && typeof currency === "string" && currency in CURRENCY ? `${amount.toLocaleString("en-US")}${CURRENCY[currency]}` : null;
  });
  return words.includes(null) ? null : words.join("／");
}

/**
 * A one-line restatement of the fact for the types where the raw value is easy to misread, else null.
 *
 * minimum_premium: the amount is per payment in the stated mode (a monthly minimum is a monthly amount, not a yearly
 * one) and per policy currency, each listed as printed. It is an entry threshold, not a quotation.
 */
export function factText(fact: Pick<CatalogFact, "fact_type" | "value" | "conditions">): string | null {
  const when = conditionText(fact.conditions);
  if (when === null) return null;
  const prefix = when ? `${when}：` : "";
  if (fact.fact_type === "age_basis") {
    const code = (fact.value as { value?: unknown } | null)?.value;
    return (AGE_BASES as readonly unknown[]).includes(code) ? `${prefix}按${AGE_BASIS_LABELS[code as AgeBasis]}計算` : null;
  }
  if (fact.fact_type === "premium_frequency") {
    const options = (fact.value as { options?: unknown } | null)?.options;
    if (!Array.isArray(options) || options.length === 0 || !options.every((o) => typeof o === "string" && o in FREQUENCY)) return null;
    return `${prefix}${(options as string[]).map((o) => FREQUENCY[o]).join("／")}`;
  }
  if (fact.fact_type === "minimum_premium") {
    const list = amounts(fact.value);
    if (list === null) return null;
    const frequency = fact.conditions.payment_frequency;
    const per =
      fact.conditions.premium_payment_term === "single" && frequency === undefined ? "整付保費最低金額"
      : typeof frequency === "string" && frequency in FREQUENCY ? `每期最低保費（${FREQUENCY[frequency]}一期）`
      : null;
    if (per === null) return null;
    return `${prefix}${per} ${list}（按所選保單貨幣，各幣種分別列出，並非換算；只是投保門檻，不是報價）`;
  }
  return null;
}
