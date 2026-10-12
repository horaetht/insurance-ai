// Product introductions from the catalogue (#83, part of #5). Pure and deterministic: it reads only the facts the server
// catalogue already serves (usable under the existing gate, all from the product's one published version) and turns a
// fixed whitelist of fact types into plain wording through fixed templates. No model, no new data.
//
//   positioning  what the product is: type, nature, coverage term, savings component, premium term, currencies, plan
//                options. Only unconditional, conflict-free facts the client may see.
//   features     at most three brochure features, in the whitelist's fixed order (never by client or by count). Each is
//                rendered from its structured value; a feature whose wording needs a condition (an age limit, a trigger,
//                a term, a plan option) is shown only when that condition is present and readable, else it is omitted
//                with the reason, for the adviser. Unknown value keys or condition values are never guessed.
//   limits       sourced statements that weigh against the product for the client (no cash value, premium not
//                guaranteed), shown with the trade-offs.
//
// A guarantee is described only for the benefit the fact names (a premium rate, a renewal, an income), never for the
// product as a whole. Nothing here changes matching, status, order or priority.
import type { CatalogFact, CatalogProduct } from "./catalog.ts";
import { CURRENCY } from "./factText.ts";
import { type FactRef, factRef } from "./matching.ts";

export interface IntroItem {
  id: string;
  fact_type: string;
  /** Plain wording for the client, from the fact's own value. */
  client_text: string;
  facts: FactRef[];
}

export interface IntroOmission {
  fact_type: string;
  /** Adviser wording: why the feature is not shown. */
  reason: string;
  facts: FactRef[];
}

export interface ProductIntroduction {
  positioning: IntroItem[];
  features: IntroItem[];
  limits: IntroItem[];
  omitted: IntroOmission[];
}

export const MAX_FEATURES = 3;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const hasOnly = (v: Obj, keys: readonly string[]) => Object.keys(v).every((k) => keys.includes(k));
// A plain fact: no condition and no aspect. An aspect (eligibility, cap, age limit…) qualifies another fact of the same
// type and is read only where a rule asks for it, never as a feature on its own.
const unconditional = (f: CatalogFact) => Object.keys(f.conditions).length === 0 && f.fact_aspect === null;
const eligibilityOf = (f: CatalogFact) => f.fact_aspect === "eligibility" && Object.keys(f.conditions).length === 0;
const years = (code: unknown) =>
  code === "single" ? "整付" : typeof code === "string" && /^\d+_years$/.test(code) ? `${parseInt(code, 10)} 年` : null;

// Facts the client screen may draw on: served by the gate for explanation or comparison, or a verified product attribute
// (a hard condition usable as a filter). Facts kept for adviser review only and facts in an open conflict never are.
function clientUsable(fact: CatalogFact) {
  if (fact.conflicts_with.length > 0) return false;
  return fact.hard_condition ? fact.use === "hard_filter_candidate" : fact.use === "explanation" || fact.use === "comparison";
}

// ---------------------------------------------------------------------------------------------------------------
// Positioning

function currencies(value: unknown): string | null {
  if (!isObj(value)) return null;
  const list = typeof value.currency === "string" ? [value.currency] : Array.isArray(value.options) ? value.options : null;
  if (!list || list.length === 0 || !list.every((c) => typeof c === "string" && c in CURRENCY)) return null;
  return (list as string[]).map((c) => CURRENCY[c]).join("／");
}

const POSITIONING: { type: string; text: (value: unknown) => string | null }[] = [
  {
    type: "product_nature",
    text: (v) => (isObj(v) && typeof v.description_zh === "string" && v.description_zh.trim() ? `小冊子形容本產品是一份${v.description_zh.trim()}` : null),
  },
  { type: "product_type", text: (v) => (isObj(v) && typeof v.label_zh === "string" && v.label_zh.trim() ? `產品類型：${v.label_zh.trim()}` : null) },
  {
    type: "vhis_certification",
    text: (v) => (isObj(v) && v.certified === true ? `自願醫保認證計劃${v.plan_type === "flexi" ? "（靈活計劃）" : v.plan_type === "standard" ? "（標準計劃）" : ""}` : null),
  },
  { type: "annuity_type", text: (v) => (isObj(v) && v.value === "immediate" ? "即期年金" : isObj(v) && v.value === "deferred" ? "延期年金" : null) },
  {
    type: "coverage_term",
    text: (v) =>
      !isObj(v) ? null
      : v.type === "whole_of_life" ? "終身保障"
      : num(v.to_age) ? `保障至受保人 ${v.to_age} 歲`
      : v.type === "one_year_renewable" ? "保障期一年"
      : null,
  },
  { type: "savings_component", text: (v) => (isObj(v) && v.value === true ? "具儲蓄成分" : isObj(v) && v.value === false ? "沒有儲蓄成分" : null) },
  {
    type: "premium_payment_term",
    text: (v) => {
      if (!isObj(v)) return null;
      if (Array.isArray(v.options)) {
        const terms = v.options.map(years);
        return terms.length > 0 && terms.every(Boolean) ? `保費繳付期：${terms.join("／")}` : null;
      }
      if (num(v.to_age)) return `繳付保費至受保人 ${v.to_age} 歲`;
      if (v.type === "flexible") return "彈性繳付保費";
      if (v.type === "every_policy_year_while_insured_alive") return "受保人在世期間每個保單年度繳付保費";
      return null;
    },
  },
  { type: "policy_currency", text: (v) => (currencies(v) ? `保單貨幣：${currencies(v)}` : null) },
  {
    type: "plan_options",
    text: (v) =>
      isObj(v) && Array.isArray(v.options_zh) && v.options_zh.length > 0 && v.options_zh.every((o) => typeof o === "string" && o.trim())
        ? `計劃選項：${(v.options_zh as string[]).join("／")}`
        : null,
  },
];

// ---------------------------------------------------------------------------------------------------------------
// Features. Each rule renders one feature from the product's facts of its type, or says why it cannot.

type FeatureResult = { ok: true; text: string; facts: CatalogFact[] } | { ok: false; reason: string; facts: CatalogFact[] } | null;

const ILLNESS_STAGES: Record<string, string> = { major: "嚴重危疾", early: "早期危疾", juvenile: "兒童疾病" };

export const FEATURE_RULES: { type: string; label: string; render: (facts: CatalogFact[], all: CatalogFact[]) => FeatureResult }[] = [
  {
    type: "covered_condition_count",
    label: "受保疾病數目",
    render: (facts) => {
      const total = facts.find((f) => unconditional(f) && isObj(f.value) && hasOnly(f.value, ["up_to"]) && num(f.value.up_to));
      if (!total) return facts.length ? { ok: false, reason: "未有不附條件的受保疾病總數", facts } : null;
      const stages = facts.filter(
        (f) => f.fact_aspect === null && hasOnly(f.conditions, ["illness_stage"]) && String(f.conditions.illness_stage) in ILLNESS_STAGES && isObj(f.value) && hasOnly(f.value, ["count"]) && num(f.value.count),
      );
      const detail = stages.length
        ? `（包括${stages
            .sort((a, b) => Object.keys(ILLNESS_STAGES).indexOf(String(a.conditions.illness_stage)) - Object.keys(ILLNESS_STAGES).indexOf(String(b.conditions.illness_stage)))
            .map((f) => `${ILLNESS_STAGES[String(f.conditions.illness_stage)]} ${(f.value as Obj).count} 種`)
            .join("、")}）`
        : "";
      return { ok: true, text: `涵蓋多達 ${(total.value as Obj).up_to} 種危疾及疾病${detail}`, facts: [total, ...stages] };
    },
  },
  {
    type: "premium_waiver",
    label: "豁免保費",
    render: (facts) => {
      const claim = facts.find(
        (f) => f.fact_aspect === null && hasOnly(f.conditions, ["trigger"]) && f.conditions.trigger === "major_ci_or_icu_level_2_claim" && isObj(f.value) && hasOnly(f.value, ["waives"]) && f.value.waives === "all_future_basic_plan_premiums",
      );
      if (claim) return { ok: true, text: "獲支付嚴重危疾或級別二深切治療保障賠償後，豁免基本計劃所有未來保費", facts: [claim] };
      return facts.length ? { ok: false, reason: "豁免保費的觸發事件或適用條件未有可展示的完整記錄", facts } : null;
    },
  },
  {
    type: "guaranteed_renewal",
    label: "保證續保",
    render: (facts) => {
      const f = facts.find(
        (x) => unconditional(x) && isObj(x.value) && x.value.guaranteed === true && x.value.renewal_period_years === 1 && x.value.until === "insured_lifetime" && x.value.condition === "premium_paid",
      );
      return f ? { ok: true, text: "繳付保費後，受保人在世期間保證每年續保", facts: [f] } : facts.length ? { ok: false, reason: "續保的年期或條件未有完整記錄", facts } : null;
    },
  },
  {
    type: "conversion_options",
    label: "轉換權益",
    render: (facts) => {
      const f = facts.find(
        (x) => unconditional(x) && isObj(x.value) && x.value.convert_to === "whole_life_plan" && num(x.value.insured_age_below) && x.value.evidence_of_insurability_required === false,
      );
      return f
        ? { ok: true, text: `受保人 ${(f.value as Obj).insured_age_below} 歲前，可把計劃轉換為終身壽險計劃，無須提供健康證明`, facts: [f] }
        : facts.length ? { ok: false, reason: "轉換的年齡上限或條件未有完整記錄", facts } : null;
    },
  },
  {
    type: "income_guarantee",
    label: "保證入息",
    render: (facts, all) => {
      const f = facts.find((x) => unconditional(x) && isObj(x.value) && x.value.guaranteed === true && x.value.level === "fixed" && x.value.while === "insured_alive");
      if (!f) return facts.length ? { ok: false, reason: "保證入息的期限或金額性質未有完整記錄", facts } : null;
      const start = all.find((x) => x.fact_type === "income_start" && unconditional(x) && isObj(x.value) && num(x.value.from_policy_monthiversary));
      const from = start ? `，由第 ${(start.value as Obj).from_policy_monthiversary} 個保單月結日起派發` : "";
      return { ok: true, text: `受保人在世期間支付保證入息，金額保證不變${from}`, facts: start ? [f, start] : [f] };
    },
  },
  {
    type: "premium_guarantee",
    label: "保費保證",
    render: (facts, all) => {
      const level = facts.find((x) => unconditional(x) && isObj(x.value) && x.value.structure === "level" && (x.value.rate_guaranteed === true || x.value.rate_guaranteed_from_issue === true));
      if (level) return { ok: true, text: "保費結構固定，保費率於投保時獲保證（實際保費以正式報價為準）", facts: [level] };
      const period = facts.find((x) => unconditional(x) && isObj(x.value) && x.value.guaranteed_during === "first_level_premium_period");
      if (period) {
        const lp = all.find((x) => x.fact_type === "level_premium_period" && unconditional(x) && isObj(x.value) && Array.isArray(x.value.options_years) && x.value.options_years.every(num));
        const adj = all.find((x) => x.fact_type === "premium_adjustment" && unconditional(x) && isObj(x.value) && x.value.after === "first_level_premium_period" && num(x.value.every_years));
        if (!lp || !adj) return { ok: false, reason: "保費保證期或其後的調整安排未有完整記錄", facts: [period, ...(lp ? [lp] : []), ...(adj ? [adj] : [])] };
        const options = ((lp.value as Obj).options_years as number[]).join(" 或 ");
        return { ok: true, text: `首 ${options} 年水平保費期內保費保證不變，其後每 ${(adj.value as Obj).every_years} 年調整`, facts: [period, lp, adj] };
      }
      return null; // a premium that is not guaranteed is a limit, not a feature
    },
  },
  {
    type: "inflation_protection_option",
    label: "通脹加保",
    render: (facts) => {
      const benefit = facts.find((x) => {
        const v = x.value;
        const condOk =
          unconditional(x) ||
          (x.fact_aspect === null && hasOnly(x.conditions, ["premium_payment_term"]) && Array.isArray(x.conditions.premium_payment_term) && x.conditions.premium_payment_term.every((t) => years(t)));
        return condOk && isObj(v) && isObj(v.increase_per_year) && num(v.increase_per_year.percent) && v.increase_per_year.of === "initial_nominal_amount" && num(v.max_years) && v.extra_premium === true;
      });
      const eligibility = facts.find((x) => eligibilityOf(x) && isObj(x.value) && num(x.value.insured_age_at_issue_below) && x.value.standard_policies_only === true);
      if (!benefit) return facts.length ? { ok: false, reason: "通脹加保的遞增幅度或年期未有完整記錄", facts } : null;
      if (!eligibility) return { ok: false, reason: "通脹加保的適用條件（簽發年齡、標準保單）未有可用來源，不展示此特色", facts: [benefit] };
      const v = benefit.value as Obj;
      const terms = Array.isArray(benefit.conditions.premium_payment_term)
        ? `；只適用於繳費期 ${(benefit.conditions.premium_payment_term as string[]).map(years).join("／")} 的計劃`
        : "";
      return {
        ok: true,
        text: `可支付額外保費附加通脹加保：每年按投保時名義金額遞增 ${(v.increase_per_year as Obj).percent}%，最多連續 ${v.max_years} 年${terms}；只適用於簽發時受保人 ${(eligibility.value as Obj).insured_age_at_issue_below} 歲以下的標準保單`,
        facts: [benefit, eligibility],
      };
    },
  },
  {
    type: "terminal_bonus_lock",
    label: "鎖定終期紅利",
    render: (facts, all) => {
      const known = ["from_policy_anniversary", "max_locked", "max_cumulative", "every_years", "until_insured_age", "max_exercises"];
      const f = facts.find((x) => {
        const v = x.value;
        if (!unconditional(x) || !isObj(v) || !hasOnly(v, known) || !num(v.from_policy_anniversary)) return false;
        const cap = isObj(v.max_locked) ? v.max_locked : isObj(v.max_cumulative) ? v.max_cumulative : null;
        return !!cap && hasOnly(cap, ["percent", "per"]) && num(cap.percent) && (cap.per === undefined || cap.per === "policy_year" || cap.per === "any_25_consecutive_policy_years");
      });
      if (!f) return facts.length ? { ok: false, reason: "終期紅利鎖定的時間或上限未有可展示的完整記錄", facts } : null;
      const bonus = all.find((x) => x.fact_type === "non_guaranteed_bonus" && isObj(x.value) && x.value.type === "terminal_bonus" && x.value.guaranteed === false);
      if (!bonus) return { ok: false, reason: "未有可用來源說明終期紅利並非保證，不單獨展示鎖定權益", facts: [f] };
      const v = f.value as Obj;
      const cap = (isObj(v.max_locked) ? v.max_locked : v.max_cumulative) as Obj;
      const per = cap.per === "policy_year" ? "每個保單年度" : cap.per === "any_25_consecutive_policy_years" ? "任何連續 25 個保單年度合計" : isObj(v.max_cumulative) ? "累計" : "";
      const when = num(v.every_years) ? `由第 ${v.from_policy_anniversary} 個保單周年日起每 ${v.every_years} 年` : `由第 ${v.from_policy_anniversary} 個保單周年日起`;
      const until = num(v.until_insured_age) ? `直至受保人 ${v.until_insured_age} 歲` : "";
      const times = num(v.max_exercises) ? `，最多 ${v.max_exercises} 次` : "";
      return {
        ok: true,
        text: `${when}${until}，可選擇鎖定終期紅利，${per}上限 ${cap.percent}%${times}（終期紅利並非保證）`,
        facts: [f, bonus],
      };
    },
  },
  {
    type: "currency_conversion_option",
    label: "轉換保單貨幣",
    render: (facts) => {
      const f = facts.find(
        (x) => unconditional(x) && isObj(x.value) && num(x.value.from_policy_anniversary) && x.value.max_per_policy_year === 1 && x.value.evidence_of_insurability_required === false,
      );
      return f
        ? { ok: true, text: `由第 ${(f.value as Obj).from_policy_anniversary} 個保單周年日起，每個保單年度可透過轉換至指定計劃，轉換保單貨幣一次，無須另外驗身`, facts: [f] }
        : facts.length ? { ok: false, reason: "轉換貨幣的時間或次數未有完整記錄", facts } : null;
    },
  },
  {
    type: "deductible_reduction_option",
    label: "下調自付費",
    render: (facts) => {
      const f = facts.find(
        (x) => unconditional(x) && isObj(x.value) && Array.isArray(x.value.at_insured_ages) && x.value.at_insured_ages.length > 0 && x.value.at_insured_ages.every(num) && x.value.max_times === 1 && x.value.evidence_of_insurability_required === false,
      );
      return f
        ? { ok: true, text: `受保人 ${((f.value as Obj).at_insured_ages as number[]).join("、")} 歲時，可一次性下調每年自付費，無須提供額外健康狀況證明`, facts: [f] }
        : facts.length ? { ok: false, reason: "下調自付費的年齡或次數未有完整記錄", facts } : null;
    },
  },
  {
    type: "flexible_premium",
    label: "彈性繳費",
    render: (facts) => {
      const f = facts.find(
        (x) => unconditional(x) && isObj(x.value) && x.value.increase === true && x.value.decrease === true && x.value.suspend === true && x.value.resume === true && typeof x.value.condition_zh === "string" && x.value.condition_zh.trim() !== "",
      );
      return f
        ? { ok: true, text: `可增加、減少、暫停及恢復繳付保費，但${((f.value as Obj).condition_zh as string).trim()}`, facts: [f] }
        : facts.length ? { ok: false, reason: "彈性繳費的條件未有完整記錄", facts } : null;
    },
  },
  {
    type: "coverage_beyond_age_100",
    label: "百歲後保障",
    render: (facts) => {
      const f = facts.find((x) => unconditional(x) && isObj(x.value) && num(x.value.coverage_continues_after_age) && x.value.no_further_premium_required === true);
      return f
        ? { ok: true, text: `受保人年屆 ${(f.value as Obj).coverage_continues_after_age} 歲後保障繼續，無須再繳付保費`, facts: [f] }
        : facts.length ? { ok: false, reason: "百歲後保障的條件未有完整記錄", facts } : null;
    },
  },
  {
    type: "guaranteed_cash_value",
    label: "保證現金價值",
    render: (facts) => {
      const f = facts.find((x) => unconditional(x) && isObj(x.value) && x.value.available === true);
      return f ? { ok: true, text: "提供保證現金價值（只指此項價值，並非整份計劃的回報）", facts: [f] } : null;
    },
  },
];

// ---------------------------------------------------------------------------------------------------------------
// Limits: sourced statements that weigh against the product.

const LIMITS: { type: string; text: (f: CatalogFact) => string | null }[] = [
  { type: "guaranteed_cash_value", text: (f) => (isObj(f.value) && f.value.available === false ? "小冊子載明本產品沒有現金價值" : null) },
  { type: "premium_guarantee", text: (f) => (isObj(f.value) && f.value.guaranteed === false ? "小冊子載明保費並非保證，日後可能調整" : null) },
];

export function introduceProduct(product: CatalogProduct): ProductIntroduction {
  const facts = product.facts.filter(clientUsable);
  const id = (kind: string, type: string) => `${product.product_id}:intro:${kind}:${type}`;

  const positioning: IntroItem[] = [];
  for (const rule of POSITIONING) {
    const own = facts.filter((f) => f.fact_type === rule.type && unconditional(f));
    const texts = [...new Set(own.map((f) => rule.text(f.value)))];
    // One reading only: several facts that say different things are left to the adviser.
    if (own.length === 0 || texts.length !== 1 || texts[0] === null) continue;
    positioning.push({ id: id("positioning", rule.type), fact_type: rule.type, client_text: texts[0], facts: own.map(factRef) });
  }
  // "Whole life" and "term" only when the coverage term is not already stated.
  if (!positioning.some((p) => p.fact_type === "coverage_term")) {
    const own = facts.filter((f) => f.fact_type === "whole_life_or_term" && unconditional(f) && isObj(f.value));
    const values = [...new Set(own.map((f) => (f.value as Obj).value))];
    if (own.length > 0 && values.length === 1 && (values[0] === "whole_life" || values[0] === "term")) {
      positioning.push({ id: id("positioning", "whole_life_or_term"), fact_type: "whole_life_or_term", client_text: values[0] === "whole_life" ? "終身壽險" : "定期壽險", facts: own.map(factRef) });
    }
  }

  const features: IntroItem[] = [];
  const omitted: IntroOmission[] = [];
  const nonHard = facts.filter((f) => !f.hard_condition);
  for (const rule of FEATURE_RULES) {
    const own = nonHard.filter((f) => f.fact_type === rule.type);
    if (own.length === 0) continue;
    const result = rule.render(own, nonHard);
    if (result === null) continue;
    if (!result.ok) {
      omitted.push({ fact_type: rule.type, reason: `${rule.label}：${result.reason}`, facts: result.facts.map(factRef) });
    } else if (features.length < MAX_FEATURES) {
      features.push({ id: id("feature", rule.type), fact_type: rule.type, client_text: result.text, facts: result.facts.map(factRef) });
    }
  }

  const limits: IntroItem[] = [];
  for (const rule of LIMITS) {
    const own = nonHard.filter((f) => f.fact_type === rule.type && unconditional(f));
    const hit = own.find((f) => rule.text(f) !== null);
    if (hit) limits.push({ id: id("limit", rule.type), fact_type: rule.type, client_text: rule.text(hit)!, facts: [factRef(hit)] });
  }

  return { positioning, features, limits, omitted };
}
