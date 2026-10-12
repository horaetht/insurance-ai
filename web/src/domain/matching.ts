// Product matching (#64, part of #5). Deterministic and browser-side: the client profile never leaves the page for
// matching. It reads only the catalogue snapshot (catalog.ts), so every reason points at a stored, approved fact with
// its document and page. It never computes premiums, returns or a suitability score, and an unknown is never a pass:
//
//   eligible            every preliminary check that was run passed on usable facts. It is not a suitability, purchase
//                       or underwriting decision, and premium and affordability are not assessed (no formal quotation)
//   needs_confirmation  nothing failed, but something is unknown, unreviewed, missing, in conflict or needs a person
//   ineligible          an approved hard condition is not met
//
// A hard condition the snapshot reports as open (still needs_review, no usable source, not usable as a filter) is a
// "pending" check: the product can be at most needs_confirmation. Conditions attached to a fact (conditions_jsonb) are
// never treated as confirmed: the client's option is not recorded in the interview, and their meaning is not guessed.
//
// Entry age is compared only when the client's age and the product's age are counted the same way (age_basis) and every
// bound is in whole years. Otherwise the check is unknown or manual with the reason, never a pass or a fail: no number
// is converted between bases and no day or month bound is rounded.
//
// Products whose category does not match any recorded goal are listed apart as not relevant, not as candidates.
import { AGE_BASES, AGE_BASIS_LABELS, type AgeBasis, type ClientProfile, ageBasisOf } from "./client.ts";
import { factLabel, factText } from "./factText.ts";
import {
  type CatalogFact, type CatalogProduct, type CatalogSnapshot, type Citation, type OpenCondition, isRecommendable, productName,
} from "./catalog.ts";

export type MatchStatus = "eligible" | "needs_confirmation" | "ineligible";
export type CheckOutcome = "pass" | "fail" | "unknown" | "partial" | "conflict" | "missing" | "manual" | "pending";

export interface FactRef {
  fact_id: string;
  label: string;
  /** The fact restated in words where the raw value is easy to misread (factText.ts), else null. */
  detail: string | null;
  citations: Citation[];
  basis: CatalogFact["basis"];
  verification: CatalogFact["verification"];
}

export interface Check {
  id: string;
  label: string;
  outcome: CheckOutcome;
  detail: string;
  facts: FactRef[];
}

export interface ProductMatch {
  product: CatalogProduct;
  name: string;
  status: MatchStatus;
  // Goals the product category serves that the client recorded; null when the client has no goal yet.
  matched_goals: string[] | null;
  checks: Check[];
  follow_ups: string[];
  limitations: string[];
  // Other approved, cited facts (comparison / explanation / adviser review): shown, never used to pass a check.
  reference_facts: FactRef[];
}

export type MatchingResult =
  | { kind: "empty_catalog" }
  | { kind: "no_recommendable_products"; unavailable: CatalogProduct[] }
  | {
      kind: "results";
      candidates: ProductMatch[];
      ineligible: ProductMatch[];
      not_relevant: ProductMatch[];
      unavailable: CatalogProduct[];
    };

// Catalogue subcategory → interview goals it can serve (GOAL_OPTIONS in client.ts). This is the product's catalogue
// classification (taxonomy.py), not a product fact; an unknown subcategory matches nothing.
export const SUBCATEGORY_GOALS: Record<string, readonly string[]> = {
  life_protection: ["人壽保障", "家庭保障"],
  vhis: ["醫療保障"],
  medical: ["醫療保障"],
  critical_illness: ["危疾保障"],
  savings: ["儲蓄增值", "財富傳承", "子女教育"],
  retirement: ["退休規劃"],
};

const LONG_TERM_SUBCATEGORIES = new Set(["savings", "retirement"]);
const SHORT_TERM_YEARS = 3;

// Every product needs a usable (human-approved or machine-verified) entry-age condition before it can be eligible.
const REQUIRED_HARD_FILTERS = ["entry_age"] as const;

// Hard conditions that describe the product rather than the client (#73): the interview records nothing to check them
// against, so once verified they are product details shown with their source, not checks that can never pass.
// Unverified ones stay open conditions; a type not listed here or ruled below still needs a person.
export const PRODUCT_ATTRIBUTE_TYPES: ReadonlySet<string> = new Set([
  "coverage_term", "premium_payment_term", "whole_life_or_term", "savings_component", "product_type",
  "premium_frequency", "plan_options", "deductible_options", "annuity_type", "vhis_certification", "minimum_nominal_amount",
  "issue_region", "payment_currencies",
]);

// Product facts about early surrender and liquidity (#5). Explanation only: they are cited on the liquidity check,
// never read for a lock-in period, a surrender loss or an amount, and never a reason to exclude a product. Only uses
// the gate allows as product information qualify; an adviser_review_only fact stays a reference fact.
export const LIQUIDITY_RISK_TYPES: ReadonlySet<string> = new Set(["early_surrender_risk", "liquidity_risk", "surrender_charge"]);
const LIQUIDITY_RISK_USES: ReadonlySet<CatalogFact["use"]> = new Set(["explanation", "comparison"]);

export const NO_QUOTATION = "未經正式報價，保費及負擔能力尚未評估。";

const ALWAYS_LIMITATIONS = [
  NO_QUOTATION,
  "年齡按本次面談記錄；投保年齡仍須由保險公司確認。",
  "「初步條件符合」只表示已檢查的配對條件沒有不符或未知，並非適合購買、核保通過或所有重要條件已確認。",
  "投保及保障條款以保險公司正式核保及保單條款為準。",
];

const LIQUIDITY_SOURCED = "下列產品文件原文與提早退保或流動性有關，只供說明，不作篩選；年期、費用及金額以原文及保單條款為準。";
const LIQUIDITY_GENERAL = "（一般需求分析提示：目前沒有可用的產品來源說明此產品的提早退保或流動性風險，此提示並非產品條款。）";

export const factRef = (fact: CatalogFact): FactRef => ({
  fact_id: fact.fact_id, label: factLabel(fact), detail: factText(fact), citations: fact.citations, basis: fact.basis, verification: fact.verification,
});

const UNIT_YEARS: Record<string, number> = { years: 1, year: 1, months: 1 / 12, month: 1 / 12, days: 1 / 365, day: 1 / 365 };

/** An age bound in years, or undefined when absent, or null when present but unreadable. */
function ageBound(bound: unknown): number | undefined | null {
  if (bound === undefined) return undefined;
  if (typeof bound !== "object" || bound === null) return null;
  const { value, unit } = bound as { value?: unknown; unit?: unknown };
  const factor = typeof unit === "string" ? UNIT_YEARS[unit] : undefined;
  return typeof value === "number" && Number.isFinite(value) && factor !== undefined ? value * factor : null;
}

/** Whether an age is inside an entry_age value: true / false, or null when the value cannot be read. */
export function ageWithin(value: unknown, age: number): boolean | null {
  if (typeof value !== "object" || value === null) return null;
  const { min, max } = value as { min?: unknown; max?: unknown };
  const low = ageBound(min);
  const high = ageBound(max);
  if (low === null || high === null || (low === undefined && high === undefined)) return null;
  return (low === undefined || age >= low) && (high === undefined || age <= high);
}

const describeConditions = (conditions: Record<string, unknown>) =>
  Object.entries(conditions)
    .map(([key, value]) => `${key}=${typeof value === "object" ? JSON.stringify(value) : String(value)}`)
    .join("，");

const hasConditions = (fact: CatalogFact) => Object.keys(fact.conditions).length > 0;

/**
 * Entry age. Only an unconditional range can pass. A range that applies under a condition (e.g. one premium option)
 * says nothing about which option the client takes, so fitting it, or every listed option, is at most "partial"; and
 * fitting none of the listed options is "manual", because nothing says the listed options are all there are.
 */
export function entryAgeCheck(facts: CatalogFact[], age: number | null): Check {
  const base = { id: "entry_age", label: "投保年齡", facts: facts.map(factRef) };
  if (age === null) return { ...base, outcome: "unknown", detail: "客戶年齡未知，未能核對投保年齡。" };
  const results = facts.map((fact) => ({ fact, within: ageWithin(fact.value, age) }));
  if (results.some((r) => r.within === null)) {
    return { ...base, outcome: "manual", detail: "投保年齡的記錄格式未能自動核對，請按原文人工確認。" };
  }
  const plain = results.filter((r) => !hasConditions(r.fact));
  const conditional = results.filter((r) => hasConditions(r.fact));
  if (plain.some((r) => !r.within)) return { ...base, outcome: "fail", detail: `客戶 ${age} 歲，不在已覆核的投保年齡範圍內。` };
  if (conditional.length === 0) return { ...base, outcome: "pass", detail: `客戶 ${age} 歲，在已覆核的投保年齡範圍內。` };
  const fits = conditional.filter((r) => r.within).map((r) => describeConditions(r.fact.conditions));
  if (fits.length === 0) {
    return {
      ...base,
      outcome: "manual",
      detail: `客戶 ${age} 歲不在任何已記錄選項的投保年齡範圍內；是否另有其他選項，需按原文人工確認。`,
    };
  }
  const which = fits.length === conditional.length ? "符合所有已記錄選項" : "只符合部分選項";
  return {
    ...base,
    outcome: "partial",
    detail: `客戶 ${age} 歲${which}的投保年齡（${fits.join("；")}），但這些附帶條件未經確認，需確認客戶所選選項。`,
  };
}

/** The product's age basis, ruled by the age check rather than shown as a product attribute. */
export const AGE_BASIS_TYPE = "age_basis";

type ProductAgeBasis = { ok: true; basis: AgeBasis; facts: CatalogFact[] } | { ok: false; reason: string; facts: CatalogFact[] };

/**
 * The single age basis a product's entry ages can be compared on: from usable age_basis facts the gate allows as a
 * filter, one supported code, no conditions, no conflicts, and no other age_basis fact still open or kept for review.
 * Anything else is a reason for a person to confirm; one of several values is never picked.
 */
export function productAgeBasis(product: CatalogProduct): ProductAgeBasis {
  const all = product.facts.filter((f) => f.fact_type === AGE_BASIS_TYPE);
  const usable = all.filter((f) => f.hard_condition && f.use === "hard_filter_candidate");
  const fail = (reason: string): ProductAgeBasis => ({ ok: false, reason, facts: usable });
  if (product.open_conditions.some((c) => c.fact_type === AGE_BASIS_TYPE)) return fail("產品的年齡計算方式仍待核驗或沒有可用來源");
  if (usable.length < all.length) return fail("產品的年齡計算方式未可用作篩選");
  if (usable.length === 0) return fail("沒有已核驗的產品年齡計算方式");
  if (usable.some(hasConditions)) return fail("產品的年齡計算方式附帶條件，未能確定適用哪一項");
  if (usable.some((f) => f.conflicts_with.length > 0)) return fail("產品的年齡計算方式有未解決的資料衝突");
  const codes = usable.map((f) => (f.value as { value?: unknown } | null)?.value);
  if (!codes.every((c) => (AGE_BASES as readonly unknown[]).includes(c))) return fail("產品的年齡計算方式不是可識別的方式");
  const distinct = [...new Set(codes as AgeBasis[])];
  if (distinct.length > 1) return fail("產品記錄了多於一種年齡計算方式");
  return { ok: true, basis: distinct[0], facts: usable };
}

/**
 * Whether an entry_age value can be compared with a whole-year age, before any number is compared:
 *   "ok"        every present bound is a finite, nonnegative whole number of years, at least one bound is present
 *               (as ageWithin has always required), and min <= max when both are present
 *   "precision" readable, but a bound is in days or months, or not a whole number of years
 *   "invalid"   not a readable range: no bound, an unreadable bound or unit, a non-finite or negative number, or min > max
 * Nothing is repaired: no bound is swapped, rounded or made positive.
 */
export function ageRangeShape(value: unknown): "ok" | "precision" | "invalid" {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "invalid";
  const { min, max } = value as { min?: unknown; max?: unknown };
  const read = (bound: unknown): { n: number; years: boolean } | null | undefined => {
    if (bound === undefined) return undefined;
    if (typeof bound !== "object" || bound === null || Array.isArray(bound)) return null;
    const { value: n, unit } = bound as { value?: unknown; unit?: unknown };
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || typeof unit !== "string" || !(unit in UNIT_YEARS)) return null;
    return { n, years: unit === "years" || unit === "year" };
  };
  const low = read(min);
  const high = read(max);
  if (low === null || high === null || (low === undefined && high === undefined)) return "invalid";
  // Only compared when both are in years: an order across units would need a conversion.
  if (low && high && low.years && high.years && low.n > high.n) return "invalid";
  return [low, high].every((b) => b === undefined || (b.years && Number.isInteger(b.n))) ? "ok" : "precision";
}

/**
 * Entry age with the age basis checked first. Only when the client's basis is recorded, the product's basis is usable
 * and the same, and every bound of every option is in whole years, does entryAgeCheck compare the numbers (keeping its
 * caution about conditional options). The check cites the entry-age and age-basis facts either way.
 */
export function ageCheck(entryFacts: CatalogFact[], product: CatalogProduct, client: Pick<ClientProfile, "age" | "age_basis">): Check {
  const productBasis = productAgeBasis(product);
  const base = { id: "entry_age", label: "投保年齡", facts: [...entryFacts, ...productBasis.facts].map(factRef) };
  const clientBasis = ageBasisOf(client);
  if (client.age === null) return { ...base, outcome: "unknown", detail: "客戶年齡未知，未能核對投保年齡。" };
  if (clientBasis === null) {
    return { ...base, outcome: "unknown", detail: `客戶年齡的計算方式未確認，未能核對投保年齡（不會按任何方式換算）。` };
  }
  // Another entry-age condition of this version is still open (needs review, no usable source, or not a filter): its
  // content is withheld and may widen or narrow the ages, so the usable ranges can neither confirm nor exclude (#5).
  // The open condition keeps its own pending check; nothing about it is read or assumed here.
  if (product.open_conditions.some((c) => c.fact_type === "entry_age")) {
    return { ...base, outcome: "manual", detail: "仍有投保年齡條件待確認，現有範圍不足以確認符合或排除，請按原文人工確認。" };
  }
  if (!productBasis.ok) {
    return { ...base, outcome: "manual", detail: `${productBasis.reason}，未能核對投保年齡，請按原文人工確認。` };
  }
  if (clientBasis !== productBasis.basis) {
    return {
      ...base,
      outcome: "manual",
      detail: `客戶年齡按${AGE_BASIS_LABELS[clientBasis]}記錄，產品按${AGE_BASIS_LABELS[productBasis.basis]}計算；計算方式不同，不作換算，請人工確認。`,
    };
  }
  // Every entry-age fact and option is checked, not just the first one that reads well.
  const shapes = entryFacts.map((f) => ageRangeShape(f.value));
  if (shapes.includes("invalid")) {
    return { ...base, outcome: "manual", detail: "產品的投保年齡資料無法辨識或範圍無效（例如下限大於上限或為負數），需按原文確認，未能核對投保年齡。" };
  }
  if (shapes.includes("precision")) {
    return { ...base, outcome: "manual", detail: "投保年齡有以日或月計算、或並非整年的上下限，記錄的整數年齡不足以判斷，請人工確認。" };
  }
  const check = entryAgeCheck(entryFacts, client.age);
  return { ...check, facts: base.facts, detail: `（雙方均按${AGE_BASIS_LABELS[clientBasis]}）${check.detail}` };
}

/** Currencies named by a policy_currency value ({currency} or {currencies}/{options}), or null when unreadable. */
function currencies(value: unknown): string[] | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as { currency?: unknown; currencies?: unknown; options?: unknown };
  if (typeof v.currency === "string") return [v.currency];
  const list = Array.isArray(v.currencies) ? v.currencies : Array.isArray(v.options) ? v.options : null;
  return list && list.length > 0 && list.every((c) => typeof c === "string") ? (list as string[]) : null;
}

function currencyCheck(facts: CatalogFact[], preferred: string | null): Check {
  const base = { id: "policy_currency", label: "保單貨幣", facts: facts.map(factRef) };
  const offered = facts.map((f) => currencies(f.value));
  if (offered.some((c) => c === null)) return { ...base, outcome: "manual", detail: "保單貨幣的記錄格式未能自動核對，請按原文確認。" };
  const all = [...new Set(offered.flat() as string[])];
  if (preferred === null) return { ...base, outcome: "unknown", detail: `已覆核保單貨幣：${all.join("、")}；客戶偏好幣種未知。` };
  const wanted = preferred.trim().toUpperCase();
  if (!all.includes(wanted)) {
    return { ...base, outcome: "partial", detail: `已覆核保單貨幣為 ${all.join("、")}，與客戶偏好的 ${wanted} 不同，需與客戶確認。` };
  }
  // A currency offered only under a condition is not confirmed for this client.
  const conditional = facts.filter(hasConditions);
  return conditional.length > 0
    ? {
        ...base,
        outcome: "partial",
        detail: `已覆核保單貨幣包括客戶偏好的 ${wanted}，但部分記錄附帶條件（${conditional.map((f) => describeConditions(f.conditions)).join("；")}），需確認。`,
      }
    : { ...base, outcome: "pass", detail: `已覆核保單貨幣包括客戶偏好的 ${wanted}。` };
}

const OPEN_DETAIL: Record<OpenCondition["reason"], (count: number) => string> = {
  needs_review: (n) => `有 ${n} 項此類硬性條件尚未經人工覆核或機器核驗；內容不在此顯示，核驗前不能視為符合。`,
  no_usable_source: (n) => `有 ${n} 項此類硬性條件已核准，但沒有可核對的官方來源，不能使用。`,
  not_usable_for_filtering: (n) => `有 ${n} 項此類硬性條件已核准，但仍未可用作篩選（例如須保單條款確認）。`,
};

const openCheck = (condition: OpenCondition): Check => ({
  id: `open:${condition.fact_type}:${condition.reason}`,
  label: condition.display_name ?? condition.fact_type,
  outcome: "pending",
  detail: OPEN_DETAIL[condition.reason](condition.count),
  facts: [],
});

export function matchProduct(product: CatalogProduct, client: ClientProfile): ProductMatch {
  const checks: Check[] = [];
  const followUps = new Set<string>();
  const limitations = [...ALWAYS_LIMITATIONS];
  // Hard conditions, and the ones the gate allows as filters. Only the latter can make a check pass.
  const hardFacts = product.facts.filter((f) => f.hard_condition);
  const hard = hardFacts.filter((f) => f.use === "hard_filter_candidate");
  const byType = (type: string) => hard.filter((f) => f.fact_type === type);

  // Goals: the catalogue category against the recorded goals.
  const served = product.subcategory ? SUBCATEGORY_GOALS[product.subcategory] ?? null : null;
  let matchedGoals: string[] | null = null;
  if (client.goals.length === 0) {
    followUps.add("客戶希望處理的保障或財務目標");
    checks.push({ id: "goals", label: "目標", outcome: "unknown", detail: "未記錄客戶目標，未能判斷產品類別是否相關。", facts: [] });
  } else if (served === null) {
    matchedGoals = [];
    checks.push({ id: "goals", label: "目標", outcome: "manual", detail: "產品類別未能對應面談目標，需人工判斷。", facts: [] });
  } else {
    matchedGoals = client.goals.filter((goal) => served.includes(goal));
    checks.push(
      matchedGoals.length > 0
        ? { id: "goals", label: "目標", outcome: "pass", detail: `產品類別對應客戶目標：${matchedGoals.join("、")}。`, facts: [] }
        : { id: "goals", label: "目標", outcome: "fail", detail: "產品類別與已記錄的客戶目標無關。", facts: [] },
    );
  }

  // Required hard conditions: absent or unapproved means it cannot pass.
  for (const type of REQUIRED_HARD_FILTERS) {
    const facts = byType(type);
    if (facts.length === 0) {
      // A usable age basis is still cited here, so it neither disappears nor shows twice.
      checks.push({ id: type, label: "投保年齡", outcome: "missing", detail: "沒有已核准的投保年齡事實，未能確認是否符合。", facts: productAgeBasis(product).facts.map(factRef) });
    } else {
      const check = ageCheck(facts, product, client);
      if (client.age === null) followUps.add("客戶年齡");
      else if (ageBasisOf(client) === null) followUps.add("確認投保年齡（最接近生日）");
      checks.push(check);
    }
  }

  // Any other approved hard condition has no automatic rule yet: it needs a person, never a silent pass.
  const ruled = new Set<string>([...REQUIRED_HARD_FILTERS, AGE_BASIS_TYPE, "policy_currency", ...PRODUCT_ATTRIBUTE_TYPES]);
  for (const fact of hard.filter((f) => !ruled.has(f.fact_type))) {
    checks.push({ id: fact.fact_id, label: factLabel(fact), outcome: "manual", detail: "此條件未有自動核對規則，請按原文人工確認。", facts: [factRef(fact)] });
  }
  // An approved hard condition the gate keeps for adviser review only: shown with its source, never a pass.
  for (const fact of hardFacts.filter((f) => f.use !== "hard_filter_candidate")) {
    checks.push({ id: fact.fact_id, label: factLabel(fact), outcome: "manual", detail: "此硬性條件只供顧問參考，未可自動篩選，請按原文人工確認。", facts: [factRef(fact)] });
  }
  // Hard conditions of this version that are not usable yet (content withheld by the server).
  for (const condition of product.open_conditions) checks.push(openCheck(condition));

  // Policy currency, whichever gate use it has: a difference from the preference is something to confirm.
  const currencyFacts = product.facts.filter((f) => f.fact_type === "policy_currency");
  if (currencyFacts.length > 0) {
    const check = currencyCheck(currencyFacts, client.preferred_currency);
    if (check.outcome === "unknown") followUps.add("客戶偏好的保單幣種");
    checks.push(check);
  }

  // Unresolved conflicts among the facts used for checks.
  const conflicted = [...hardFacts, ...currencyFacts].filter((f) => f.conflicts_with.length > 0);
  if (conflicted.length > 0) {
    checks.push({
      id: "conflicts",
      label: "資料衝突",
      outcome: "conflict",
      detail: "以下事實與另一項事實有未解決的衝突，須由覆核者處理後才可作準。",
      facts: conflicted.map(factRef),
    });
  }

  // Liquidity, from the client's own figures and the product category. An unknown time frame is an unknown check, not
  // a silent pass. Usable early-surrender / liquidity facts are cited for explanation; without any, the text says it is
  // a general needs-analysis prompt and names no product term.
  const liquidityFacts = product.facts.filter((f) => LIQUIDITY_RISK_TYPES.has(f.fact_type) && !f.hard_condition && LIQUIDITY_RISK_USES.has(f.use));
  let liquidityCited = false;
  if (product.subcategory && LONG_TERM_SUBCATEGORIES.has(product.subcategory)) {
    const years = client.years_until_funds_needed;
    const source = liquidityFacts.length > 0 ? LIQUIDITY_SOURCED : LIQUIDITY_GENERAL;
    const liquidity = { id: "liquidity", label: "資金流動性", facts: liquidityFacts.map(factRef) };
    if (years === null) {
      followUps.add("客戶幾年後需要動用資金");
      checks.push({ ...liquidity, outcome: "unknown", detail: `客戶幾年後需要動用資金未知；長期儲蓄類產品需先確認客戶的資金安排。${source}` });
      liquidityCited = true;
    } else if (years <= SHORT_TERM_YEARS) {
      checks.push({
        ...liquidity,
        outcome: "partial",
        detail: `客戶 ${years} 年內需要用錢；一般而言長期儲蓄類產品提早退保可能有損失，需與客戶確認資金安排。${source}`,
      });
      liquidityCited = true;
    }
  }
  // No quotation: a known budget is never checked against anything, an unknown one is asked for.
  if (client.annual_premium_budget === null) followUps.add("客戶每年可長期負擔的保費預算");
  if (client.health_summary === null && client.smoking_status === null) followUps.add("健康及吸煙狀況（只供核保參考）");

  const failed = checks.some((c) => c.outcome === "fail" && c.id !== "goals");
  const open = checks.some((c) => c.outcome !== "pass" && c.outcome !== "fail");
  const status: MatchStatus = failed ? "ineligible" : open ? "needs_confirmation" : "eligible";
  if (status === "needs_confirmation") limitations.unshift("有條件未能確認：不可視為符合資格。");

  // Usable product attributes are reference details (with their sources), never silent passes of a client check.
  const used = new Set(
    [
      ...hardFacts.filter((f) => !(PRODUCT_ATTRIBUTE_TYPES.has(f.fact_type) && f.use === "hard_filter_candidate")),
      ...currencyFacts,
      ...(liquidityCited ? liquidityFacts : []),
    ].map((f) => f.fact_id),
  );
  return {
    product,
    name: productName(product),
    status,
    matched_goals: matchedGoals,
    checks,
    follow_ups: [...followUps],
    limitations,
    reference_facts: product.facts.filter((f) => !used.has(f.fact_id)).map(factRef),
  };
}

const ORDER: Record<MatchStatus, number> = { eligible: 0, needs_confirmation: 1, ineligible: 2 };
const byStatusThenName = (a: ProductMatch, b: ProductMatch) => ORDER[a.status] - ORDER[b.status] || a.name.localeCompare(b.name, "zh-HK");

export function matchCatalog(snapshot: CatalogSnapshot, client: ClientProfile): MatchingResult {
  if (snapshot.products.length === 0) return { kind: "empty_catalog" };
  const usable = snapshot.products.filter(isRecommendable);
  const unavailable = snapshot.products.filter((p) => !isRecommendable(p));
  if (usable.length === 0) return { kind: "no_recommendable_products", unavailable };
  const matches = usable.map((product) => matchProduct(product, client));
  const notRelevant = matches.filter((m) => m.matched_goals !== null && m.matched_goals.length === 0 && m.checks.some((c) => c.id === "goals" && c.outcome === "fail"));
  const relevant = matches.filter((m) => !notRelevant.includes(m));
  return {
    kind: "results",
    candidates: relevant.filter((m) => m.status !== "ineligible").sort(byStatusThenName),
    ineligible: relevant.filter((m) => m.status === "ineligible").sort(byStatusThenName),
    not_relevant: notRelevant.sort(byStatusThenName),
    unavailable,
  };
}
