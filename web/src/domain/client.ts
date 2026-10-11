// Mirrors the client contract in docs/DATA_CONTRACTS.md. null always means unknown.
export type Level = "low" | "medium" | "high" | null;

// How the recorded age number is counted (#5). The same codes as the product fact age_basis (product-fact-vocabulary).
// It records how the number was entered; nothing converts the number between bases. null: not confirmed.
export const AGE_BASES = ["actual_age", "age_nearest_birthday", "age_next_birthday"] as const;
export type AgeBasis = (typeof AGE_BASES)[number];
export const AGE_BASIS_LABELS: Record<AgeBasis, string> = {
  actual_age: "實際年齡（已滿周歲）",
  age_nearest_birthday: "最接近生日年齡",
  age_next_birthday: "下次生日年齡",
};

// The interview asks for one basis only: the insured's age nearest birthday, typed by the adviser into a field labelled
// so. A typed age records this basis; an age from the AI analysis, older input or a blank field records none.
export const INTERVIEW_AGE_BASIS: AgeBasis = "age_nearest_birthday";

/** The recorded basis, or null when it is unconfirmed, missing (older input without the field) or not a known code. */
export const ageBasisOf = (client: Pick<ClientProfile, "age_basis">): AgeBasis | null =>
  (AGE_BASES as readonly unknown[]).includes(client.age_basis) ? client.age_basis : null;

export type AgeReadiness = "ready" | "age_missing" | "age_unconfirmed";

/**
 * Whether product matching may run: it needs an age (0 is an age) confirmed as the interview's basis. Matching never
 * runs on an age whose basis is unconfirmed, e.g. one applied from the AI analysis and not yet confirmed.
 */
export function ageReadiness(client: Pick<ClientProfile, "age" | "age_basis">): AgeReadiness {
  if (client.age == null) return "age_missing";
  return ageBasisOf(client) === INTERVIEW_AGE_BASIS ? "ready" : "age_unconfirmed";
}

export interface Coverage {
  coverage_type: string;
  source: "personal" | "employer";
  sum_assured: number | null;
  currency: string;
}

export interface Direction {
  direction: string;
  reason: string;
}

export interface DraftAnalysis {
  status: "draft" | "manager_reviewed";
  label: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  follow_up_questions: string[];
  needs_priority: string[];
  candidate_directions: Direction[];
  not_suitable_directions: Direction[];
  open_items: string[];
}

// What the adviser records in the interview. The working app starts from blankClient() and keeps it in memory only.
export interface ClientProfile {
  age: number | null;
  // Set only from the age field: a typed age records INTERVIEW_AGE_BASIS, a blank one null, and the adviser confirms an
  // age applied from the AI analysis (which never sets it). Nothing converts the number.
  age_basis: AgeBasis | null;
  sex: "male" | "female" | null;
  residence: string | null;
  occupation_summary: string | null;
  dependents: number | null;
  currency: string;
  monthly_income: number | null;
  monthly_expenses: number | null;
  total_debt: number | null;
  liquid_assets: number | null;
  annual_premium_budget: number | null;
  existing_coverage_status: "unknown" | "none" | "some";
  existing_coverage: Coverage[] | null;
  goals: string[];
  years_until_funds_needed: number | null;
  preferred_currency: string | null;
  risk_tolerance: Level;
  loss_capacity: Level;
  smoking_status: string | null;
  health_summary: string | null;
}

// A synthetic evaluation case (data/examples): a profile plus its scenario tags and a developer-drafted analysis.
// Used by the Python validator and the tests only; the adviser app never loads these (#64).
export interface Client extends ClientProfile {
  case_id: string;
  synthetic: true;
  scenarios: string[];
  draft_analysis: DraftAnalysis;
}

// A new interview: everything unknown. HKD and an unconfirmed coverage status are the form's normal defaults.
export function blankClient(): ClientProfile {
  return {
    age: null,
    age_basis: null,
    sex: null,
    residence: null,
    occupation_summary: null,
    dependents: null,
    currency: "HKD",
    monthly_income: null,
    monthly_expenses: null,
    total_debt: null,
    liquid_assets: null,
    annual_premium_budget: null,
    existing_coverage_status: "unknown",
    existing_coverage: null,
    goals: [],
    years_until_funds_needed: null,
    preferred_currency: null,
    risk_tolerance: null,
    loss_capacity: null,
    smoking_status: null,
    health_summary: null,
  };
}

export type NumberField =
  | "age"
  | "dependents"
  | "monthly_income"
  | "monthly_expenses"
  | "total_debt"
  | "liquid_assets"
  | "annual_premium_budget"
  | "years_until_funds_needed";

// Canonical goals offered in the interview form. Stored as-is in `goals`; array order is priority.
// Older records may hold other goal text; those stay displayed and removable but cannot be added anew.
export const GOAL_OPTIONS = [
  "醫療保障",
  "危疾保障",
  "家庭保障",
  "人壽保障",
  "儲蓄增值",
  "退休規劃",
  "子女教育",
  "財富傳承",
] as const;

export function addGoal(goals: string[], goal: string): string[] {
  return goals.includes(goal) ? goals : [...goals, goal];
}

export const LEVEL_LABELS: Record<Exclude<Level, null>, string> = { low: "低", medium: "中", high: "高" };

export const SMOKING_LABELS: Record<string, string> = { non_smoker: "不吸煙", smoker: "吸煙" };

export const SEX_LABELS = { male: "男", female: "女" } as const;

export function coverageLabel(client: ClientProfile): string {
  if (client.existing_coverage_status === "unknown") return "待確認";
  if (client.existing_coverage_status === "none") return "確認沒有保障";
  return client.existing_coverage?.length
    ? client.existing_coverage.map((c) => c.coverage_type).join("、")
    : "有保障，詳情待補";
}

export const SOURCE_LABELS: Record<Coverage["source"], string> = { personal: "個人", employer: "僱主" };

// Fields that must be known before a needs summary is meaningful; label is the follow-up wording.
export const REQUIRED_FIELDS: { key: keyof ClientProfile; label: string }[] = [
  { key: "age", label: "投保年齡（最接近生日）" },
  // Asked only once an age is entered: confirming that number, not choosing a way of counting.
  { key: "age_basis", label: "確認投保年齡（最接近生日）" },
  { key: "sex", label: "性別" },
  { key: "occupation_summary", label: "職業概況" },
  { key: "dependents", label: "受養人數目" },
  { key: "monthly_income", label: "每月收入" },
  { key: "monthly_expenses", label: "每月開支" },
  { key: "total_debt", label: "負債總額" },
  { key: "liquid_assets", label: "流動資產" },
  { key: "annual_premium_budget", label: "每年保費預算" },
  { key: "existing_coverage", label: "現有保障" },
  { key: "risk_tolerance", label: "風險意願" },
  { key: "loss_capacity", label: "損失承受能力" },
  { key: "health_summary", label: "健康狀況摘要" },
];

// == null: a field missing from older input counts as unknown, never as recorded.
const isMissing = (client: ClientProfile, key: keyof ClientProfile) =>
  key === "age_basis" ? ageReadiness(client) === "age_unconfirmed" : client[key] == null;

export function missingFields(client: ClientProfile): string[] {
  const missing = REQUIRED_FIELDS.filter(({ key }) => isMissing(client, key)).map(({ label }) => label);
  if (client.existing_coverage_status === "some" && client.existing_coverage?.length === 0) missing.push("現有保障詳情");
  if (client.goals.length === 0) missing.push("保障或財務目標");
  return missing;
}

export function monthlySurplus(client: ClientProfile): number | null {
  if (client.monthly_income === null || client.monthly_expenses === null) return null;
  return client.monthly_income - client.monthly_expenses;
}

// Months of expenses covered by liquid assets, rounded down to one decimal.
export function emergencyMonths(client: ClientProfile): number | null {
  if (client.liquid_assets === null || client.monthly_expenses === null || client.monthly_expenses === 0) return null;
  return Math.floor((client.liquid_assets / client.monthly_expenses) * 10) / 10;
}

export function monthlyBudget(client: ClientProfile): number | null {
  return client.annual_premium_budget === null ? null : Math.round(client.annual_premium_budget / 12);
}

export interface Flag {
  id: string;
  tone: "warn" | "info";
  text: string; // advisor wording
  clientText: string; // plain wording for the presentation screen
}

// Observations derived only from the client's own figures; no product or return assumptions.
// Each rule carries separate advisor and client wording so the client view never shows internal notes.
export function needsFlags(client: ClientProfile): Flag[] {
  const flags: Flag[] = [];
  if (client.existing_coverage_status === "unknown") {
    flags.push({
      id: "coverage_unknown",
      tone: "warn",
      text: "現有保障未確認，不能視為沒有保障。",
      clientText: "我們會先了解您現有的保障，避免重複投保。",
    });
  } else if (client.existing_coverage_status === "none") {
    flags.push({
      id: "coverage_none",
      tone: "info",
      text: "客戶已確認目前沒有任何保障。",
      clientText: "您表示目前沒有任何保險保障。",
    });
  } else if (!client.existing_coverage?.length) {
    flags.push({
      id: "coverage_details_missing",
      tone: "warn",
      text: "客戶表示已有保障，保障類型及來源尚待補充。",
      clientText: "您表示已有保險保障，我們會再了解保障的內容。",
    });
  } else if (client.existing_coverage.some((c) => c.source === "employer")) {
    flags.push({
      id: "coverage_employer",
      tone: "info",
      text: "部分保障來自僱主，轉工或離職後可能失效，需確認。",
      clientText: "部分保障由公司提供，轉工時可能會有變化。",
    });
  }
  const surplus = monthlySurplus(client);
  const budget = monthlyBudget(client);
  if (surplus !== null && surplus <= 0) {
    flags.push({
      id: "no_surplus",
      tone: "warn",
      text: "每月收入未能覆蓋開支，先處理收支再談新增供款。",
      clientText: "目前每月收入未能完全應付開支，我們會先一起看看日常收支。",
    });
  } else if (surplus !== null && budget !== null && budget > surplus) {
    flags.push({
      id: "budget_over_surplus",
      tone: "warn",
      text: "保費預算高於每月盈餘，需確認能否持續供款。",
      clientText: "預算比每月結餘略高，我們會先確認預算能否長期維持。",
    });
  }
  const months = emergencyMonths(client);
  if (months !== null && months < 3) {
    flags.push({
      id: "low_emergency_fund",
      tone: "warn",
      text: "流動資產不足三個月開支，需考慮先保留備用金。",
      clientText: "建議先預留足夠的緊急備用金。",
    });
  }
  if (client.years_until_funds_needed !== null && client.years_until_funds_needed <= 3) {
    flags.push({
      id: "short_term_funds",
      tone: "warn",
      text: `${client.years_until_funds_needed} 年內需要用錢，留意有鎖定期或提早退保損失的方案。`,
      clientText: `您在 ${client.years_until_funds_needed} 年內需要動用資金，討論時會優先考慮資金的靈活性。`,
    });
  }
  if (client.loss_capacity === null) {
    flags.push({
      id: "loss_capacity_unknown",
      tone: "warn",
      text: "損失承受能力未收集；風險意願不能代替損失承受能力。",
      clientText: "我們會了解如資金出現損失，您在財務上可以承受的程度。",
    });
  }
  if (client.health_summary === null) {
    flags.push({
      id: "health_unknown",
      tone: "info",
      text: "健康狀況未收集，不能推斷可承保。",
      clientText: "如需了解健康狀況，我們會另行詢問；投保結果以保險公司正式核保為準。",
    });
  }
  return flags;
}

// Plain-language topics for missing fields, used only on the client presentation screen.
const CLIENT_TOPICS: Partial<Record<keyof ClientProfile, string>> = {
  age: "您的投保年齡（按最接近生日計算）",
  age_basis: "確認您的投保年齡（按最接近生日計算）",
  sex: "您的性別（按投保文件所需資料確認）",
  occupation_summary: "您的工作情況",
  dependents: "有沒有需要您照顧或供養的家人",
  monthly_income: "您每月大約的收入",
  monthly_expenses: "您每月大約的開支",
  total_debt: "您現時的貸款或其他負債",
  liquid_assets: "您可隨時動用的儲蓄",
  annual_premium_budget: "您每年可長期負擔的保費預算",
  existing_coverage: "您現有的保險，包括公司提供的保障",
  risk_tolerance: "您對投資波動的接受程度",
  loss_capacity: "如資金出現損失，您在財務上可以承受的程度",
};

export function clientTopics(client: ClientProfile): string[] {
  const topics = REQUIRED_FIELDS.filter(({ key }) => isMissing(client, key) && CLIENT_TOPICS[key]).map(
    ({ key }) => CLIENT_TOPICS[key]!,
  );
  if (client.existing_coverage_status === "some" && !client.existing_coverage?.length) topics.push("您已有保障的類型及來源");
  if (client.goals.length === 0) topics.unshift("您最希望先處理的保障或財務目標");
  return topics;
}

// ---------------------------------------------------------------------------------------------------------------
// Strict check of a profile sent to the server (#81, POST /api/recommendation). Exactly the ClientProfile keys, with the
// types the form produces; anything else is refused as a whole, never repaired. Numbers are whole and nonnegative (as
// parseWholeNumber accepts), null is unknown, and text is bounded so the request stays small.

export const MAX_PROFILE_TEXT = 1000;
const MAX_GOALS = 20;
const MAX_GOAL_TEXT = 50;
const MAX_COVERAGE_ITEMS = 30;
const PROFILE_KEYS = Object.keys(blankClient()) as (keyof ClientProfile)[];
const NUMBER_FIELDS: NumberField[] = [
  "age", "dependents", "monthly_income", "monthly_expenses", "total_debt", "liquid_assets", "annual_premium_budget", "years_until_funds_needed",
];
const TEXT_FIELDS = ["residence", "occupation_summary", "preferred_currency", "smoking_status", "health_summary"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const hasExactly = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const isWhole = (value: unknown) => value === null || (Number.isSafeInteger(value) && (value as number) >= 0);
const isText = (value: unknown, max = MAX_PROFILE_TEXT) => value === null || (typeof value === "string" && value.length <= max);
const isLevel = (value: unknown) => value === null || value === "low" || value === "medium" || value === "high";
const CURRENCY_CODE = /^[A-Z]{3}$/;

function validCoverage(value: unknown): value is Coverage {
  return (
    isRecord(value) &&
    hasExactly(value, ["coverage_type", "source", "sum_assured", "currency"]) &&
    typeof value.coverage_type === "string" &&
    value.coverage_type.trim().length > 0 &&
    value.coverage_type.length <= MAX_GOAL_TEXT * 2 &&
    (value.source === "personal" || value.source === "employer") &&
    isWhole(value.sum_assured) &&
    typeof value.currency === "string" &&
    CURRENCY_CODE.test(value.currency)
  );
}

export function parseClientProfile(value: unknown): { ok: true; value: ClientProfile } | { ok: false } {
  if (!isRecord(value) || !hasExactly(value, PROFILE_KEYS)) return { ok: false };
  const goals = value.goals;
  const coverage = value.existing_coverage;
  const valid =
    NUMBER_FIELDS.every((key) => isWhole(value[key])) &&
    TEXT_FIELDS.every((key) => isText(value[key])) &&
    (value.age_basis === null || (AGE_BASES as readonly unknown[]).includes(value.age_basis)) &&
    (value.sex === null || value.sex === "male" || value.sex === "female") &&
    typeof value.currency === "string" &&
    CURRENCY_CODE.test(value.currency) &&
    ["unknown", "none", "some"].includes(value.existing_coverage_status as string) &&
    (coverage === null || (Array.isArray(coverage) && coverage.length <= MAX_COVERAGE_ITEMS && coverage.every(validCoverage))) &&
    Array.isArray(goals) &&
    goals.length <= MAX_GOALS &&
    goals.every((g) => typeof g === "string" && g.trim().length > 0 && g.length <= MAX_GOAL_TEXT) &&
    new Set(goals).size === goals.length &&
    isLevel(value.risk_tolerance) &&
    isLevel(value.loss_capacity);
  return valid ? { ok: true, value: value as unknown as ClientProfile } : { ok: false };
}

// True when anything has been recorded since the interview started from blankClient().
export function hasEntries(profile: ClientProfile): boolean {
  return JSON.stringify(profile) !== JSON.stringify(blankClient());
}

export function formatMoney(value: number | null, currency: string, period?: "月" | "年"): string {
  if (value === null) return "未知";
  const amount = `${currency} ${value.toLocaleString("zh-HK")}`;
  return period ? `${amount}／${period}` : amount;
}

export function formatValue(value: string | number | null, suffix = ""): string {
  return value === null || value === "" ? "未知" : `${value}${suffix}`;
}

export function formatLevel(value: Level): string {
  return value === null ? "未知" : LEVEL_LABELS[value];
}

