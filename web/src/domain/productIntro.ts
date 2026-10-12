// Product introductions from the catalogue (#83, part of #5). Pure and deterministic: it reads only the facts the server
// catalogue already serves (usable under the existing gate, all from the product's one published version) and turns a
// fixed whitelist of fact types into plain wording through fixed templates. No model, no new data.
//
//   positioning  what the product is: nature, type, VHIS certification, annuity type, coverage term, savings component,
//                premium term, currencies, plan options.
//   features     at most three brochure features, in the whitelist's fixed order (never by client or by count).
//   limits       sourced statements that weigh against the product (no cash value, premium not guaranteed).
//
// Completeness (#84 review). Every usable fact of a feature's type, and of each type it depends on, must fit exactly one
// declared role: the value keys, the conditions and the fact_aspect it may have are listed, with nothing else allowed.
// A rule may also name a variant it deliberately does not present (e.g. a waiver triggered by another event); such facts
// are set aside by that explicit rule, never by accident. Within a role, identical records are one reading and keep all
// their sources; two different readings, a record that fits no role, or a missing required role leave the feature out,
// with the reason for the adviser. Facts are read in fact-id order, so their order in the catalogue changes nothing.
//
// A guarantee is described only for the benefit the fact names, never for the product as a whole. Nothing here changes
// matching, status, order or priority.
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
  /** Adviser wording: why it is not shown. */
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
/** Exactly these keys may be present (and each listed key must be present). */
const keysAre = (v: unknown, keys: readonly string[]): v is Obj =>
  isObj(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const noConditions = (f: CatalogFact) => Object.keys(f.conditions).length === 0;
const plain = (f: CatalogFact) => noConditions(f) && f.fact_aspect === null;
const years = (code: unknown) =>
  code === "single" ? "整付" : typeof code === "string" && /^\d+_years$/.test(code) ? `${parseInt(code, 10)} 年` : null;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObj(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
const readingKey = (f: CatalogFact) => canonical({ value: f.value, conditions: f.conditions, aspect: f.fact_aspect });
const byId = (a: CatalogFact, b: CatalogFact) => (a.fact_id < b.fact_id ? -1 : a.fact_id > b.fact_id ? 1 : 0);

// Facts the client screen may draw on: served by the gate for explanation or comparison, or a verified product attribute
// (a hard condition usable as a filter). Facts kept for adviser review only and facts in an open conflict never are.
function clientUsable(fact: CatalogFact) {
  if (fact.conflicts_with.length > 0) return false;
  return fact.hard_condition ? fact.use === "hard_filter_candidate" : fact.use === "explanation" || fact.use === "comparison";
}

// ---------------------------------------------------------------------------------------------------------------
// Classification: every fact of a type into exactly one declared role, one reading per role (or per key of a keyed role).

/** One reading: identical records (value, conditions, aspect) with all their sources. */
interface Reading {
  fact: CatalogFact; // the first by fact id; every member has the same value, conditions and aspect
  facts: CatalogFact[];
}

interface Role {
  name: string;
  match: (f: CatalogFact) => boolean;
  /** Several readings allowed, one per key (e.g. one count per illness stage). */
  keyedBy?: (f: CatalogFact) => string;
}

interface TypeSpec {
  roles: Role[];
  /** A variant this rule deliberately does not present, named explicitly. */
  separate?: (f: CatalogFact) => boolean;
}

type Classified =
  | { ok: true; roles: Map<string, Reading[]>; facts: CatalogFact[]; separate: CatalogFact[] }
  | { ok: false; reason: string; facts: CatalogFact[] };

function classify(facts: CatalogFact[], spec: TypeSpec): Classified {
  const groups = new Map<string, Map<string, CatalogFact[]>>(); // role -> reading key -> facts
  const used: CatalogFact[] = [];
  const separate: CatalogFact[] = [];
  for (const fact of [...facts].sort(byId)) {
    if (spec.separate?.(fact)) {
      separate.push(fact);
      continue;
    }
    const roles = spec.roles.filter((r) => r.match(fact));
    if (roles.length !== 1) {
      return { ok: false, reason: roles.length === 0 ? "有未處理的記錄（值、條件或 aspect 不在已定義的格式內）" : "記錄可對應多於一種用途", facts: [fact] };
    }
    const role = roles[0];
    const readings = groups.get(role.name) ?? new Map<string, CatalogFact[]>();
    const key = readingKey(fact);
    readings.set(key, [...(readings.get(key) ?? []), fact]);
    groups.set(role.name, readings);
    used.push(fact);
  }
  const result = new Map<string, Reading[]>();
  for (const role of spec.roles) {
    const readings = [...(groups.get(role.name)?.values() ?? [])].map((members) => ({ fact: members[0], facts: members }));
    if (readings.length === 0) continue;
    const slots = new Map<string, Reading[]>();
    for (const r of readings) {
      const slot = role.keyedBy ? role.keyedBy(r.fact) : "";
      slots.set(slot, [...(slots.get(slot) ?? []), r]);
    }
    if ([...slots.values()].some((s) => s.length > 1)) {
      return { ok: false, reason: "同一用途有多於一種讀法，未有已定義的組合規則", facts: readings.flatMap((r) => r.facts) };
    }
    result.set(role.name, readings.sort((a, b) => byId(a.fact, b.fact)));
  }
  return { ok: true, roles: result, facts: used, separate };
}

type Ok = Extract<Classified, { ok: true }>;
const one = (c: Ok, role: string) => c.roles.get(role)?.[0] ?? null;

// ---------------------------------------------------------------------------------------------------------------
// Positioning: one reading, no conditions or aspect, exact value keys.

function currencies(value: unknown): string | null {
  const list = keysAre(value, ["currency"]) ? [value.currency] : keysAre(value, ["options"]) && Array.isArray(value.options) ? value.options : null;
  if (!list || list.length === 0 || !list.every((c) => typeof c === "string" && c in CURRENCY)) return null;
  return (list as string[]).map((c) => CURRENCY[c]).join("／");
}

const POSITIONING: { type: string; text: (value: unknown) => string | null }[] = [
  {
    type: "product_nature",
    text: (v) =>
      keysAre(v, ["description_zh", "participating", "long_term"]) && typeof v.description_zh === "string" && v.description_zh.trim()
        ? `小冊子形容本產品是一份${v.description_zh.trim()}`
        : null,
  },
  { type: "product_type", text: (v) => (keysAre(v, ["value", "label_zh"]) && typeof v.label_zh === "string" && v.label_zh.trim() ? `產品類型：${v.label_zh.trim()}` : null) },
  {
    type: "vhis_certification",
    text: (v) =>
      keysAre(v, ["certified", "plan_type"]) && v.certified === true && (v.plan_type === "flexi" || v.plan_type === "standard")
        ? `自願醫保認證計劃（${v.plan_type === "flexi" ? "靈活計劃" : "標準計劃"}）`
        : null,
  },
  { type: "annuity_type", text: (v) => (keysAre(v, ["value"]) ? (v.value === "immediate" ? "即期年金" : v.value === "deferred" ? "延期年金" : null) : null) },
  {
    type: "coverage_term",
    text: (v) =>
      keysAre(v, ["type"]) ? (v.type === "whole_of_life" ? "終身保障" : v.type === "one_year_renewable" ? "保障期一年" : null)
      : keysAre(v, ["to_age"]) && num(v.to_age) ? `保障至受保人 ${v.to_age} 歲`
      : null,
  },
  { type: "savings_component", text: (v) => (keysAre(v, ["value"]) && typeof v.value === "boolean" ? (v.value ? "具儲蓄成分" : "沒有儲蓄成分") : null) },
  {
    type: "premium_payment_term",
    text: (v) => {
      if (keysAre(v, ["options"]) && Array.isArray(v.options)) {
        const terms = v.options.map(years);
        return terms.length > 0 && terms.every(Boolean) ? `保費繳付期：${terms.join("／")}` : null;
      }
      if (keysAre(v, ["to_age"]) && num(v.to_age)) return `繳付保費至受保人 ${v.to_age} 歲`;
      if (keysAre(v, ["type"])) return v.type === "flexible" ? "彈性繳付保費" : v.type === "every_policy_year_while_insured_alive" ? "受保人在世期間每個保單年度繳付保費" : null;
      return null;
    },
  },
  { type: "policy_currency", text: (v) => (currencies(v) ? `保單貨幣：${currencies(v)}` : null) },
  {
    type: "plan_options",
    text: (v) =>
      keysAre(v, ["options_zh"]) && Array.isArray(v.options_zh) && v.options_zh.length > 0 && v.options_zh.every((o) => typeof o === "string" && o.trim())
        ? `計劃選項：${(v.options_zh as string[]).join("／")}`
        : null,
  },
];

type PositionResult = { ok: true; text: string; facts: CatalogFact[] } | { ok: false; reason: string; facts: CatalogFact[] } | null;

function position(own: CatalogFact[], text: (value: unknown) => string | null): PositionResult {
  if (own.length === 0) return null;
  const sorted = [...own].sort(byId);
  if (sorted.some((f) => !plain(f))) return { ok: false, reason: "有附帶條件或 aspect 的記錄，未能以一句定位表達", facts: sorted };
  if (new Set(sorted.map(readingKey)).size > 1) return { ok: false, reason: "有多於一種讀法", facts: sorted };
  const t = text(sorted[0].value);
  return t === null ? { ok: false, reason: "值的格式未能辨識", facts: sorted } : { ok: true, text: t, facts: sorted };
}

// ---------------------------------------------------------------------------------------------------------------
// Features and limits. Each rule declares its roles and dependencies; render() sees only classified readings.

const ILLNESS_STAGES: Record<string, string> = { major: "嚴重危疾", early: "早期危疾", juvenile: "兒童疾病" };

type Render = { kind: "feature" | "limit"; text: string; readings: Reading[] } | { kind: "omit"; reason: string } | null;
type Deps = Record<string, Ok | null>;

interface FeatureRule {
  type: string;
  label: string;
  spec: TypeSpec;
  /** Types this feature draws on; their facts are classified with the same strictness. */
  deps?: { type: string; spec: TypeSpec }[];
  render: (own: Ok, deps: Deps) => Render;
}

export const FEATURE_RULES: FeatureRule[] = [
  {
    type: "covered_condition_count",
    label: "受保疾病數目",
    spec: {
      roles: [
        { name: "total", match: (f) => plain(f) && keysAre(f.value, ["up_to"]) && num(f.value.up_to) },
        {
          name: "stage",
          match: (f) =>
            f.fact_aspect === null && keysAre(f.conditions, ["illness_stage"]) && String(f.conditions.illness_stage) in ILLNESS_STAGES &&
            keysAre(f.value, ["count"]) && num(f.value.count),
          keyedBy: (f) => String(f.conditions.illness_stage),
        },
      ],
      // A count scoped to another benefit (e.g. the illnesses of a bonus-lock benefit) is a different statement.
      separate: (f) => f.fact_aspect === null && Object.hasOwn(f.conditions, "benefit_scope"),
    },
    render: (own) => {
      const total = one(own, "total");
      if (!total) return own.facts.length ? { kind: "omit", reason: "未有不附條件的受保疾病總數" } : null;
      const order = Object.keys(ILLNESS_STAGES);
      const stages = [...(own.roles.get("stage") ?? [])].sort(
        (a, b) => order.indexOf(String(a.fact.conditions.illness_stage)) - order.indexOf(String(b.fact.conditions.illness_stage)),
      );
      const detail = stages.length
        ? `（包括${stages.map((s) => `${ILLNESS_STAGES[String(s.fact.conditions.illness_stage)]} ${(s.fact.value as Obj).count} 種`).join("、")}）`
        : "";
      return { kind: "feature", text: `涵蓋多達 ${(total.fact.value as Obj).up_to} 種危疾及疾病${detail}`, readings: [total, ...stages] };
    },
  },
  {
    type: "premium_waiver",
    label: "豁免保費",
    spec: {
      roles: [
        {
          name: "claim",
          match: (f) =>
            f.fact_aspect === null && keysAre(f.conditions, ["trigger"]) && f.conditions.trigger === "major_ci_or_icu_level_2_claim" &&
            keysAre(f.value, ["waives"]) && f.value.waives === "all_future_basic_plan_premiums",
        },
      ],
      // The waiver on the policyholder's death (and its eligibility) is a separate benefit; it is not presented.
      separate: (f) => f.conditions.trigger === "policyholder_death",
    },
    render: (own) => {
      const r = one(own, "claim");
      return r ? { kind: "feature", text: "獲支付嚴重危疾或級別二深切治療保障賠償後，豁免基本計劃所有未來保費", readings: [r] } : null;
    },
  },
  {
    type: "guaranteed_renewal",
    label: "保證續保",
    spec: {
      roles: [
        {
          name: "main",
          match: (f) =>
            plain(f) && keysAre(f.value, ["guaranteed", "renewal_period_years", "until", "condition"]) && f.value.guaranteed === true &&
            f.value.renewal_period_years === 1 && f.value.until === "insured_lifetime" && f.value.condition === "premium_paid",
        },
      ],
    },
    render: (own) => {
      const r = one(own, "main");
      return r ? { kind: "feature", text: "繳付保費後，受保人在世期間保證每年續保", readings: [r] } : null;
    },
  },
  {
    type: "conversion_options",
    label: "轉換權益",
    spec: {
      roles: [
        {
          name: "main",
          match: (f) =>
            plain(f) && keysAre(f.value, ["convert_to", "insured_age_below", "evidence_of_insurability_required"]) && f.value.convert_to === "whole_life_plan" &&
            num(f.value.insured_age_below) && f.value.evidence_of_insurability_required === false,
        },
      ],
    },
    render: (own) => {
      const r = one(own, "main");
      return r ? { kind: "feature", text: `受保人 ${(r.fact.value as Obj).insured_age_below} 歲前，可把計劃轉換為終身壽險計劃，無須提供健康證明`, readings: [r] } : null;
    },
  },
  {
    type: "income_guarantee",
    label: "保證入息",
    spec: {
      roles: [
        {
          name: "main",
          match: (f) =>
            plain(f) && keysAre(f.value, ["guaranteed", "level", "while"]) && f.value.guaranteed === true && f.value.level === "fixed" && f.value.while === "insured_alive",
        },
      ],
    },
    deps: [{ type: "income_start", spec: { roles: [{ name: "start", match: (f) => plain(f) && keysAre(f.value, ["from_policy_monthiversary"]) && num(f.value.from_policy_monthiversary) }] } }],
    render: (own, deps) => {
      const r = one(own, "main");
      if (!r) return null;
      const start = deps.income_start ? one(deps.income_start, "start") : null;
      const from = start ? `，由第 ${(start.fact.value as Obj).from_policy_monthiversary} 個保單月結日起派發` : "";
      return { kind: "feature", text: `受保人在世期間支付保證入息，金額保證不變${from}`, readings: start ? [r, start] : [r] };
    },
  },
  {
    type: "premium_guarantee",
    label: "保費保證",
    spec: {
      roles: [
        {
          name: "level",
          match: (f) =>
            plain(f) &&
            ((keysAre(f.value, ["structure", "rate_guaranteed"]) && f.value.rate_guaranteed === true) ||
              (keysAre(f.value, ["structure", "rate_guaranteed_from_issue"]) && f.value.rate_guaranteed_from_issue === true)) &&
            (f.value as Obj).structure === "level",
        },
        { name: "period", match: (f) => plain(f) && keysAre(f.value, ["guaranteed_during"]) && f.value.guaranteed_during === "first_level_premium_period" },
        { name: "not_guaranteed", match: (f) => plain(f) && keysAre(f.value, ["guaranteed"]) && f.value.guaranteed === false },
      ],
    },
    deps: [
      {
        type: "level_premium_period",
        spec: {
          roles: [
            {
              name: "options",
              match: (f) => plain(f) && keysAre(f.value, ["options_years"]) && Array.isArray(f.value.options_years) && f.value.options_years.length > 0 && f.value.options_years.every(num),
            },
          ],
        },
      },
      {
        type: "premium_adjustment",
        spec: { roles: [{ name: "after", match: (f) => plain(f) && keysAre(f.value, ["after", "every_years"]) && f.value.after === "first_level_premium_period" && num(f.value.every_years) }] },
      },
    ],
    render: (own, deps) => {
      const level = one(own, "level");
      const period = one(own, "period");
      const not = one(own, "not_guaranteed");
      if ([level, period, not].filter(Boolean).length > 1) return { kind: "omit", reason: "保費保證的記錄互相矛盾或未有組合規則" };
      if (not) return { kind: "limit", text: "小冊子載明保費並非保證，日後可能調整", readings: [not] };
      if (level) return { kind: "feature", text: "保費結構固定，保費率於投保時獲保證（實際保費以正式報價為準）", readings: [level] };
      if (!period) return null;
      const lp = deps.level_premium_period ? one(deps.level_premium_period, "options") : null;
      const adj = deps.premium_adjustment ? one(deps.premium_adjustment, "after") : null;
      if (!lp || !adj) return { kind: "omit", reason: "保費保證期或其後的調整安排未有完整記錄" };
      return {
        kind: "feature",
        text: `首 ${((lp.fact.value as Obj).options_years as number[]).join(" 或 ")} 年水平保費期內保費保證不變，其後每 ${(adj.fact.value as Obj).every_years} 年調整`,
        readings: [period, lp, adj],
      };
    },
  },
  {
    type: "inflation_protection_option",
    label: "通脹加保",
    spec: {
      roles: [
        {
          name: "benefit",
          match: (f) => {
            const v = f.value;
            const conditionsOk =
              noConditions(f) ||
              (keysAre(f.conditions, ["premium_payment_term"]) && Array.isArray(f.conditions.premium_payment_term) &&
                f.conditions.premium_payment_term.length > 0 && f.conditions.premium_payment_term.every((t) => years(t)));
            return (
              f.fact_aspect === null && conditionsOk && keysAre(v, ["increase_per_year", "max_years", "extra_premium"]) &&
              keysAre(v.increase_per_year, ["percent", "of"]) && num(v.increase_per_year.percent) && v.increase_per_year.of === "initial_nominal_amount" &&
              num(v.max_years) && v.extra_premium === true
            );
          },
        },
        {
          name: "eligibility",
          match: (f) =>
            f.fact_aspect === "eligibility" && noConditions(f) && keysAre(f.value, ["insured_age_at_issue_below", "standard_policies_only"]) &&
            num(f.value.insured_age_at_issue_below) && f.value.standard_policies_only === true,
        },
      ],
    },
    render: (own) => {
      const benefit = one(own, "benefit");
      const eligibility = one(own, "eligibility");
      if (!benefit) return { kind: "omit", reason: "通脹加保的遞增幅度或年期未有完整記錄" };
      if (!eligibility) return { kind: "omit", reason: "通脹加保的適用條件（簽發年齡、標準保單）未有可用來源，不展示此特色" };
      const v = benefit.fact.value as Obj;
      const terms = Array.isArray(benefit.fact.conditions.premium_payment_term)
        ? `；只適用於繳費期 ${(benefit.fact.conditions.premium_payment_term as string[]).map(years).join("／")} 的計劃`
        : "";
      return {
        kind: "feature",
        text: `可支付額外保費附加通脹加保：每年按投保時名義金額遞增 ${(v.increase_per_year as Obj).percent}%，最多連續 ${v.max_years} 年${terms}；只適用於簽發時受保人 ${(eligibility.fact.value as Obj).insured_age_at_issue_below} 歲以下的標準保單`,
        readings: [benefit, eligibility],
      };
    },
  },
  {
    type: "terminal_bonus_lock",
    label: "鎖定終期紅利",
    spec: {
      roles: [
        {
          name: "main",
          match: (f) => {
            const v = f.value;
            if (!plain(f) || !isObj(v) || !num(v.from_policy_anniversary)) return false;
            const known = ["from_policy_anniversary", "max_locked", "max_cumulative", "every_years", "until_insured_age", "max_exercises"];
            if (!Object.keys(v).every((k) => known.includes(k)) || Object.hasOwn(v, "max_locked") === Object.hasOwn(v, "max_cumulative")) return false;
            if (["every_years", "until_insured_age", "max_exercises"].some((k) => Object.hasOwn(v, k) && !num(v[k]))) return false;
            const cap = isObj(v.max_locked) ? v.max_locked : v.max_cumulative;
            return (
              (keysAre(cap, ["percent"]) || keysAre(cap, ["percent", "per"])) && num((cap as Obj).percent) &&
              ((cap as Obj).per === undefined || (cap as Obj).per === "policy_year" || (cap as Obj).per === "any_25_consecutive_policy_years")
            );
          },
        },
      ],
      // A lock triggered by a diagnosis is a separate benefit with its own conditions; it is not presented.
      separate: (f) => f.conditions.trigger === "specified_illness",
    },
    deps: [
      {
        type: "non_guaranteed_bonus",
        spec: { roles: [{ name: "terminal_bonus", match: (f) => plain(f) && keysAre(f.value, ["type", "guaranteed"]) && f.value.type === "terminal_bonus" && f.value.guaranteed === false }] },
      },
    ],
    render: (own, deps) => {
      const r = one(own, "main");
      if (!r) return null;
      const bonus = deps.non_guaranteed_bonus ? one(deps.non_guaranteed_bonus, "terminal_bonus") : null;
      if (!bonus) return { kind: "omit", reason: "未有可用來源說明終期紅利並非保證，不單獨展示鎖定權益" };
      const v = r.fact.value as Obj;
      const cap = (isObj(v.max_locked) ? v.max_locked : v.max_cumulative) as Obj;
      const per = cap.per === "policy_year" ? "每個保單年度" : cap.per === "any_25_consecutive_policy_years" ? "任何連續 25 個保單年度合計" : isObj(v.max_cumulative) ? "累計" : "";
      const when = num(v.every_years) ? `由第 ${v.from_policy_anniversary} 個保單周年日起每 ${v.every_years} 年` : `由第 ${v.from_policy_anniversary} 個保單周年日起`;
      const until = num(v.until_insured_age) ? `直至受保人 ${v.until_insured_age} 歲` : "";
      const times = num(v.max_exercises) ? `，最多 ${v.max_exercises} 次` : "";
      return { kind: "feature", text: `${when}${until}，可選擇鎖定終期紅利，${per}上限 ${cap.percent}%${times}（終期紅利並非保證）`, readings: [r, bonus] };
    },
  },
  {
    type: "currency_conversion_option",
    label: "轉換保單貨幣",
    spec: {
      roles: [
        {
          name: "main",
          match: (f) =>
            plain(f) && keysAre(f.value, ["from_policy_anniversary", "max_per_policy_year", "evidence_of_insurability_required"]) && num(f.value.from_policy_anniversary) &&
            f.value.max_per_policy_year === 1 && f.value.evidence_of_insurability_required === false,
        },
      ],
    },
    render: (own) => {
      const r = one(own, "main");
      return r
        ? { kind: "feature", text: `由第 ${(r.fact.value as Obj).from_policy_anniversary} 個保單周年日起，每個保單年度可透過轉換至指定計劃，轉換保單貨幣一次，無須另外驗身`, readings: [r] }
        : null;
    },
  },
  {
    type: "deductible_reduction_option",
    label: "下調自付費",
    spec: {
      roles: [
        {
          name: "main",
          match: (f) =>
            plain(f) && keysAre(f.value, ["at_insured_ages", "max_times", "evidence_of_insurability_required"]) && Array.isArray(f.value.at_insured_ages) &&
            f.value.at_insured_ages.length > 0 && f.value.at_insured_ages.every(num) && f.value.max_times === 1 && f.value.evidence_of_insurability_required === false,
        },
      ],
    },
    render: (own) => {
      const r = one(own, "main");
      return r ? { kind: "feature", text: `受保人 ${((r.fact.value as Obj).at_insured_ages as number[]).join("、")} 歲時，可一次性下調每年自付費，無須提供額外健康狀況證明`, readings: [r] } : null;
    },
  },
  {
    type: "flexible_premium",
    label: "彈性繳費",
    spec: {
      roles: [
        {
          name: "main",
          match: (f) =>
            plain(f) && keysAre(f.value, ["increase", "decrease", "suspend", "resume", "condition_zh"]) && f.value.increase === true && f.value.decrease === true &&
            f.value.suspend === true && f.value.resume === true && typeof f.value.condition_zh === "string" && f.value.condition_zh.trim() !== "",
        },
      ],
    },
    render: (own) => {
      const r = one(own, "main");
      return r ? { kind: "feature", text: `可增加、減少、暫停及恢復繳付保費，但${((r.fact.value as Obj).condition_zh as string).trim()}`, readings: [r] } : null;
    },
  },
  {
    type: "coverage_beyond_age_100",
    label: "百歲後保障",
    spec: {
      roles: [
        {
          name: "main",
          match: (f) =>
            plain(f) && keysAre(f.value, ["coverage_continues_after_age", "no_further_premium_required"]) && num(f.value.coverage_continues_after_age) &&
            f.value.no_further_premium_required === true,
        },
      ],
    },
    render: (own) => {
      const r = one(own, "main");
      return r ? { kind: "feature", text: `受保人年屆 ${(r.fact.value as Obj).coverage_continues_after_age} 歲後保障繼續，無須再繳付保費`, readings: [r] } : null;
    },
  },
  {
    type: "guaranteed_cash_value",
    label: "保證現金價值",
    spec: {
      roles: [
        { name: "available", match: (f) => plain(f) && keysAre(f.value, ["available"]) && f.value.available === true },
        { name: "none", match: (f) => plain(f) && keysAre(f.value, ["available"]) && f.value.available === false },
      ],
    },
    render: (own) => {
      const yes = one(own, "available");
      const no = one(own, "none");
      if (yes && no) return { kind: "omit", reason: "現金價值的記錄互相矛盾" };
      if (no) return { kind: "limit", text: "小冊子載明本產品沒有現金價值", readings: [no] };
      return yes ? { kind: "feature", text: "提供保證現金價值（只指此項價值，並非整份計劃的回報）", readings: [yes] } : null;
    },
  },
];

const readingFacts = (readings: Reading[]) => readings.flatMap((r) => r.facts).sort(byId).map(factRef);

export function introduceProduct(product: CatalogProduct): ProductIntroduction {
  const facts = product.facts.filter(clientUsable).sort(byId);
  const id = (kind: string, type: string) => `${product.product_id}:intro:${kind}:${type}`;
  const omitted: IntroOmission[] = [];

  const positioning: IntroItem[] = [];
  const addPosition = (type: string, result: PositionResult) => {
    if (result === null) return;
    if (result.ok) positioning.push({ id: id("positioning", type), fact_type: type, client_text: result.text, facts: result.facts.map(factRef) });
    else omitted.push({ fact_type: type, reason: `定位（${type}）：${result.reason}`, facts: result.facts.map(factRef) });
  };
  for (const rule of POSITIONING) addPosition(rule.type, position(facts.filter((f) => f.fact_type === rule.type), rule.text));
  // "Whole life" and "term" only when the coverage term is not already stated.
  if (!positioning.some((p) => p.fact_type === "coverage_term")) {
    addPosition(
      "whole_life_or_term",
      position(facts.filter((f) => f.fact_type === "whole_life_or_term"), (v) =>
        keysAre(v, ["value"]) ? (v.value === "whole_life" ? "終身壽險" : v.value === "term" ? "定期壽險" : null) : null,
      ),
    );
  }

  const features: IntroItem[] = [];
  const limits: IntroItem[] = [];
  const nonHard = facts.filter((f) => !f.hard_condition);
  for (const rule of FEATURE_RULES) {
    const ownFacts = nonHard.filter((f) => f.fact_type === rule.type);
    if (ownFacts.length === 0) continue;
    const omit = (reason: string, list: CatalogFact[]) =>
      omitted.push({ fact_type: rule.type, reason: `${rule.label}：${reason}`, facts: [...list].sort(byId).map(factRef) });
    const own = classify(ownFacts, rule.spec);
    if (!own.ok) {
      omit(own.reason, own.facts);
      continue;
    }
    // A variant the rule deliberately does not present is named for the adviser, never dropped silently.
    if (own.separate.length > 0) omit("另有記錄屬按規則不向客戶展示的變體（例如其他觸發事件或另一項利益）", own.separate);
    // Dependencies get the same checks: an ambiguous or unhandled dependency leaves the feature out.
    const deps: Deps = {};
    let depProblem: { reason: string; facts: CatalogFact[] } | null = null;
    for (const dep of rule.deps ?? []) {
      const depFacts = nonHard.filter((f) => f.fact_type === dep.type);
      if (depFacts.length === 0) {
        deps[dep.type] = null;
        continue;
      }
      const c = classify(depFacts, dep.spec);
      if (!c.ok) {
        depProblem = { reason: `所需的 ${dep.type}：${c.reason}`, facts: c.facts };
        break;
      }
      deps[dep.type] = c;
    }
    if (depProblem) {
      omit(depProblem.reason, depProblem.facts);
      continue;
    }
    const result = rule.render(own, deps);
    if (result === null) continue;
    if (result.kind === "omit") omit(result.reason, own.facts);
    else if (result.kind === "limit") limits.push({ id: id("limit", rule.type), fact_type: rule.type, client_text: result.text, facts: readingFacts(result.readings) });
    else if (features.length < MAX_FEATURES) features.push({ id: id("feature", rule.type), fact_type: rule.type, client_text: result.text, facts: readingFacts(result.readings) });
  }

  return { positioning, features, limits, omitted };
}
