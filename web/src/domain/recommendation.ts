// Needs-based recommendation reasons (#81, part of #5). Pure and deterministic: the server runs it on the catalogue it
// loaded itself (POST /api/recommendation) and the browser runs the same code on the reply only to refuse a reply that
// does not follow from it. It sits on top of matching.ts and never changes a matching status:
//
//   needs        what the client's own figures say, area by area. Unknown is never zero, none or a pass; a figure gives
//                a funding prompt or context, never a purchase threshold, a coverage gap, a sum assured or affordability.
//                The client's stated goals (in recorded order) are kept apart from directions derived from the data.
//   candidates   matching's candidates, each with structured reasons: the client inputs used, the rule, the product facts
//                and citations, trade-offs, unknowns and items to confirm. Relevance is the product's catalogue category
//                against the stated goals: category level only, never "this product is better than that one".
//   tiers        "discuss" (every checked condition met) before "confirm_first" (something to confirm). Inside a group,
//                the earliest stated goal a product serves decides the order; products serving the same earliest goal
//                are tied, and their display order (by name) says nothing about which is better. No score, no weight,
//                no commission, no premium.
//
// Every reason carries adviser wording and, where the client may see it, plain client wording. Rule ids, verification
// details and SHA-256 stay in the adviser view.
import {
  type ClientProfile, type Level, LEVEL_LABELS, ageReadiness, emergencyMonths, formatMoney, monthlyBudget, monthlySurplus,
} from "./client.ts";
import { type CatalogFact, type CatalogSnapshot, isRecommendable } from "./catalog.ts";
import { type ProductIntroduction, introduceProduct } from "./productIntro.ts";
import {
  type Check, type FactRef, type MatchStatus, type MatchingResult, type ProductMatch, LIQUIDITY_RISK_TYPES, NO_QUOTATION, factRef,
  matchCatalog,
} from "./matching.ts";

export const RECOMMENDATION_RULES_VERSION = "rec-2";

// Every rule that can produce a reason. The id is shown to the adviser only.
export const RULES = {
  goal_stated: "客戶明確目標（按記錄次序）",
  goal_missing: "未記錄目標",
  goal_category: "產品類別對應客戶目標（類別層面）",
  goal_order: "按客戶目標次序排列",
  family_dependents: "有受養人：家庭保障討論方向",
  family_none: "已記錄沒有受養人",
  monthly_balance: "每月收支差額",
  no_surplus: "收入未能覆蓋開支",
  budget_over_surplus: "按月預算高於每月結餘",
  budget_recorded: "已記錄保費預算（未有報價）",
  debt_recorded: "已記錄負債",
  liquid_assets: "已記錄流動資產",
  coverage_unknown: "現有保障未確認",
  coverage_none: "確認沒有保障",
  coverage_some: "已有保障",
  coverage_details_missing: "已有保障但詳情未補",
  coverage_overlap: "與現有保障比較",
  risk_profile: "風險意願及損失承受能力",
  risk_mismatch: "風險意願與損失承受能力不同",
  funds_horizon: "動用資金的時間",
  liquidity_tradeoff: "長期產品的流動性取捨",
  non_guaranteed: "非保證部分（產品文件）",
  feature_link: "客戶輸入與小冊子特色的關聯",
  product_limit: "小冊子載明的限制",
  check_open: "配對條件需確認",
  follow_up: "需要補問",
  no_quotation: "未有正式報價",
  unknown_field: "資料未知",
} as const;
export type RuleId = keyof typeof RULES;

export interface InputRef {
  field: keyof ClientProfile;
  label: string;
  /** The recorded value in words, or null when unknown. */
  value: string | null;
}

export interface Reason {
  id: string;
  rule: RuleId;
  client_inputs: InputRef[];
  facts: FactRef[];
  adviser_text: string;
  /** Plain wording for the client screen; null keeps the reason in the adviser view only. */
  client_text: string | null;
}

export type NeedArea = "goals" | "finances" | "family" | "coverage" | "risk" | "liquidity" | "health";
export type NeedKind = "stated_goal" | "derived_direction" | "observation" | "funding_prompt" | "follow_up";

export interface NeedItem extends Reason {
  area: NeedArea;
  kind: NeedKind;
}

export interface StatedGoal {
  goal: string;
  order: number; // 1 = recorded first
}

export interface NeedsAnalysis {
  stated_goals: StatedGoal[];
  items: NeedItem[];
}

export type Group = "discuss" | "confirm_first";

export interface SourceSummary {
  document_type: string;
  pages: number[];
}

export interface CandidateRecommendation {
  product_id: string;
  name: string;
  subcategory: string | null;
  category_label: string | null;
  version_label: string | null;
  publish_basis: "human_review" | "machine_verification" | null;
  status: Exclude<MatchStatus, "ineligible">;
  group: Group;
  /** The earliest stated goal the product's category serves, or null (no goal recorded, or category not mapped). */
  lead_goal: StatedGoal | null;
  matched_goals: StatedGoal[];
  relevance: Reason[];
  tradeoffs: Reason[];
  open_items: Reason[];
  sources: SourceSummary[];
  /** What the product is and its brochure features, from usable facts only (productIntro.ts). */
  introduction: ProductIntroduction;
}

export interface Tier {
  group: Group;
  position: number; // 1-based across all tiers
  lead_goal: StatedGoal | null;
  product_ids: string[];
  tied: boolean;
  reason: Reason;
}

export interface ExcludedProduct {
  product_id: string;
  name: string;
  why: "ineligible" | "not_relevant";
  reason: Reason;
}

export interface Recommendation {
  tiers: Tier[];
  candidates: CandidateRecommendation[]; // in tier order
  excluded: ExcludedProduct[];
  limitations: string[];
}

export type RecommendationOutcome =
  | { kind: "empty_catalog"; needs: NeedsAnalysis }
  | { kind: "no_recommendable_products"; needs: NeedsAnalysis }
  | { kind: "age_not_ready"; readiness: "age_missing" | "age_unconfirmed"; needs: NeedsAnalysis }
  | { kind: "results"; needs: NeedsAnalysis; matching: Extract<MatchingResult, { kind: "results" }>; recommendation: Recommendation };

export interface RecommendationReply {
  rules_version: string;
  snapshot: CatalogSnapshot;
  outcome: RecommendationOutcome;
  /** SHA-256 over the client profile, the whole snapshot (versions, facts, citations) and the outcome. */
  fingerprint: string;
}

// Catalogue subcategory in words (the catalogue classification, not a product fact).
export const SUBCATEGORY_LABELS: Record<string, string> = {
  life_protection: "人壽保障",
  vhis: "自願醫保",
  medical: "醫療保障",
  critical_illness: "危疾保障",
  savings: "儲蓄",
  retirement: "退休",
};

const LONG_TERM = new Set(["savings", "retirement"]);
const PROTECTION = new Set(["life_protection", "vhis", "medical", "critical_illness"]);
const FAMILY_GOALS = new Set(["家庭保障", "人壽保障"]);
const LONG_TERM_GOALS = new Set(["儲蓄增值", "退休規劃", "子女教育", "財富傳承"]);
// Product facts that state a part is not guaranteed. Cited as a trade-off for explanation only.
export const NON_GUARANTEED_TYPES: ReadonlySet<string> = new Set(["non_guaranteed_bonus", "non_guaranteed_income_option"]);
const EXPLANATION_USES: ReadonlySet<CatalogFact["use"]> = new Set(["explanation", "comparison"]);

const FIELD_LABELS: Partial<Record<keyof ClientProfile, string>> = {
  age: "投保年齡（最接近生日）",
  dependents: "受養人數目",
  monthly_income: "每月收入",
  monthly_expenses: "每月開支",
  total_debt: "負債總額",
  liquid_assets: "流動資產",
  annual_premium_budget: "每年保費預算",
  existing_coverage_status: "現有保障狀態",
  existing_coverage: "現有保障",
  goals: "目標",
  years_until_funds_needed: "幾年後需要用錢",
  preferred_currency: "偏好保單幣種",
  risk_tolerance: "風險意願",
  loss_capacity: "損失承受能力",
  health_summary: "健康狀況摘要",
  smoking_status: "吸煙狀況",
};

const money = (client: ClientProfile, value: number | null, period?: "月" | "年") => (value === null ? null : formatMoney(value, client.currency, period));
const level = (value: Level) => (value === null ? null : LEVEL_LABELS[value]);

function input(client: ClientProfile, field: keyof ClientProfile): InputRef {
  const label = FIELD_LABELS[field] ?? field;
  const raw = client[field];
  let value: string | null;
  switch (field) {
    case "monthly_income":
    case "monthly_expenses":
      value = money(client, raw as number | null, "月");
      break;
    case "annual_premium_budget":
      value = money(client, raw as number | null, "年");
      break;
    case "total_debt":
    case "liquid_assets":
      value = money(client, raw as number | null);
      break;
    case "risk_tolerance":
    case "loss_capacity":
      value = level(raw as Level);
      break;
    case "goals":
      value = client.goals.length ? client.goals.map((g, i) => `${i + 1}. ${g}`).join("；") : null;
      break;
    case "existing_coverage_status":
      value = { unknown: null, none: "確認沒有", some: "有" }[client.existing_coverage_status];
      break;
    case "existing_coverage":
      value = client.existing_coverage?.length ? client.existing_coverage.map((c) => c.coverage_type).join("、") : null;
      break;
    case "dependents":
      value = raw === null ? null : `${raw} 人`;
      break;
    case "years_until_funds_needed":
      value = raw === null ? null : `${raw} 年`;
      break;
    case "age":
      value = raw === null ? null : `${raw} 歲`;
      break;
    default:
      value = raw === null || raw === "" ? null : String(raw);
  }
  return { field, label, value };
}

const quote = (goals: StatedGoal[]) => goals.map((g) => `「${g.goal}」`).join("、");
const ordinal = (goals: StatedGoal[]) => goals.map((g) => `「${g.goal}」（第 ${g.order} 位）`).join("、");

// ---------------------------------------------------------------------------------------------------------------
// Needs analysis

export function analyzeNeeds(client: ClientProfile): NeedsAnalysis {
  const items: NeedItem[] = [];
  const add = (area: NeedArea, kind: NeedKind, rule: RuleId, fields: (keyof ClientProfile)[], adviser: string, clientText: string | null, suffix = "") =>
    items.push({ id: `need:${rule}${suffix}`, area, kind, rule, client_inputs: fields.map((f) => input(client, f)), facts: [], adviser_text: adviser, client_text: clientText });
  const unknown = (area: NeedArea, field: keyof ClientProfile, adviser: string, clientText: string) =>
    add(area, "follow_up", "unknown_field", [field], adviser, clientText, `:${field}`);

  // Goals: the client's own, in recorded order.
  const stated = client.goals.map((goal, index) => ({ goal, order: index + 1 }));
  if (stated.length === 0) {
    add("goals", "follow_up", "goal_missing", ["goals"], "未記錄客戶目標：不會以推導方向代替，候選產品只能列為需確認。", "您最希望先處理的保障或財務目標");
  } else {
    stated.forEach((g) =>
      add("goals", "stated_goal", "goal_stated", ["goals"], `客戶目標第 ${g.order} 位：${g.goal}（客戶提出）。`, `${g.goal}`, `:${g.order}`),
    );
  }

  // Family responsibilities. Dependents give a direction to discuss, never a coverage gap or a sum assured.
  if (client.dependents === null) {
    unknown("family", "dependents", "受養人數目未知（不當作沒有受養人）。", "有沒有需要您照顧或供養的家人");
  } else if (client.dependents === 0) {
    add("family", "observation", "family_none", ["dependents"], "已記錄沒有受養人。", null);
  } else {
    const servesStated = client.goals.some((g) => FAMILY_GOALS.has(g));
    add(
      "family",
      servesStated ? "observation" : "derived_direction",
      "family_dependents",
      ["dependents", "goals", "existing_coverage_status"],
      servesStated
        ? `客戶有 ${client.dependents} 名受養人，與客戶目標中的家庭／人壽保障一致。未計算應買保額，亦未判斷現有保障是否足夠。`
        : `客戶有 ${client.dependents} 名受養人：家庭保障是可討論的方向（由資料推導，並非客戶提出的目標，不會加入或取代目標，候選產品不因此改變）。未計算應買保額，亦未判斷保障是否不足。`,
      servesStated
        ? `您有 ${client.dependents} 位需要照顧的家人，這也是我們討論家庭保障時會考慮的地方。`
        : `您有 ${client.dependents} 位需要照顧的家人；如您有興趣，我們也可以另外談談家庭保障。這只是建議的話題，不是您提出的目標。`,
    );
  }

  // Finances: arithmetic on the client's own figures only. No ratio, reserve months or threshold decides anything.
  if (client.monthly_income === null) unknown("finances", "monthly_income", "每月收入未知（不當作 0）。", "您每月大約的收入");
  if (client.monthly_expenses === null) unknown("finances", "monthly_expenses", "每月開支未知（不當作 0）。", "您每月大約的開支");
  const surplus = monthlySurplus(client);
  if (surplus !== null) {
    if (surplus <= 0) {
      add(
        "finances", "funding_prompt", "no_surplus", ["monthly_income", "monthly_expenses"],
        `每月收入未能覆蓋開支（差額 ${formatMoney(surplus, client.currency, "月")}）：新增長期供款前先檢視收支。只是資金安排提示，不排除任何產品。`,
        "目前每月收入未能完全應付開支，我們會先一起看看日常收支，再談新的供款。",
      );
    } else {
      add(
        "finances", "observation", "monthly_balance", ["monthly_income", "monthly_expenses"],
        `每月結餘 ${formatMoney(surplus, client.currency, "月")}：只作資金安排參考，不是購買門檻。`,
        `您每月大約有 ${formatMoney(surplus, client.currency, "月")} 結餘，可作為討論供款安排的參考。`,
      );
    }
  }
  if (client.annual_premium_budget === null) {
    unknown("finances", "annual_premium_budget", "每年保費預算未知。", "您每年可長期負擔的保費預算");
  } else {
    add(
      "finances", "observation", "budget_recorded", ["annual_premium_budget"],
      `每年保費預算 ${formatMoney(client.annual_premium_budget, client.currency, "年")}：未有正式報價，不判斷任何產品的保費是否在預算內。`,
      `您的每年保費預算約 ${formatMoney(client.annual_premium_budget, client.currency, "年")}；保費要以正式報價為準，現階段未能判斷是否在預算之內。`,
    );
    const budget = monthlyBudget(client);
    if (surplus !== null && surplus > 0 && budget !== null && budget > surplus) {
      add(
        "finances", "funding_prompt", "budget_over_surplus", ["annual_premium_budget", "monthly_income", "monthly_expenses"],
        "按月計的保費預算高於每月結餘：需確認供款能否持續。只是資金安排提示，不排除任何產品。",
        "預算比每月結餘略高，我們會先確認預算能否長期維持。",
      );
    }
  }
  if (client.total_debt === null) {
    unknown("finances", "total_debt", "負債總額未知（不當作沒有負債）。", "您現時的貸款或其他負債");
  } else if (client.total_debt > 0) {
    add(
      "finances", "observation", "debt_recorded", ["total_debt"],
      `已記錄負債 ${formatMoney(client.total_debt, client.currency)}：討論保障時一併了解還款責任；未計算所需保額。`,
      `您提到有約 ${formatMoney(client.total_debt, client.currency)} 的貸款或負債，討論保障時會一併考慮還款安排。`,
    );
  } else {
    add("finances", "observation", "debt_recorded", ["total_debt"], "已記錄沒有負債（0）。", null);
  }
  if (client.liquid_assets === null) {
    unknown("finances", "liquid_assets", "流動資產未知（不當作 0）。", "您可隨時動用的儲蓄");
  } else {
    const months = emergencyMonths(client);
    add(
      "finances", "observation", "liquid_assets", ["liquid_assets", "monthly_expenses"],
      `流動資產 ${formatMoney(client.liquid_assets, client.currency)}${months === null ? "" : `，約可應付 ${months} 個月開支`}：只作參考，不設備用金門檻。`,
      null,
    );
  }

  // Existing cover: unknown, none and some are three different things. A sum assured that is not recorded is unknown.
  if (client.existing_coverage_status === "unknown") {
    add("coverage", "follow_up", "coverage_unknown", ["existing_coverage_status"], "現有保障未確認：不能視為沒有保障，亦未能判斷是否重疊或不足。", "我們會先了解您現有的保障，避免重複投保。");
  } else if (client.existing_coverage_status === "none") {
    add("coverage", "observation", "coverage_none", ["existing_coverage_status"], "客戶確認目前沒有任何保障。這不等於已計算出保障缺口。", "您表示目前沒有任何保險保障。");
  } else if (!client.existing_coverage?.length) {
    add("coverage", "follow_up", "coverage_details_missing", ["existing_coverage_status", "existing_coverage"], "客戶表示已有保障，類型及保額未補：不推定足夠或不足。", "您表示已有保險保障，我們會再了解保障的內容。");
  } else {
    const unknownSum = client.existing_coverage.some((c) => c.sum_assured === null);
    const employer = client.existing_coverage.some((c) => c.source === "employer");
    add(
      "coverage", "observation", "coverage_some", ["existing_coverage"],
      `已有保障：${client.existing_coverage.map((c) => `${c.coverage_type}（${c.source === "employer" ? "僱主" : "個人"}）`).join("、")}。` +
        `${unknownSum ? "部分保額未記錄：不推定足夠或不足。" : "已記錄保額，但未判斷是否足夠。"}${employer ? "僱主保障轉工或離職後可能失效。" : ""}`,
      `您已有${client.existing_coverage.map((c) => c.coverage_type).join("、")}${employer ? "，部分由公司提供，轉工時可能會有變化" : ""}；我們會比較保障範圍，避免重複。`,
    );
  }

  // Risk: recorded as stated. A low tolerance is never read as "safe" or "capital protected" for any product.
  if (client.risk_tolerance === null) unknown("risk", "risk_tolerance", "風險意願未知。", "您對投資波動的接受程度");
  if (client.loss_capacity === null) unknown("risk", "loss_capacity", "損失承受能力未知；風險意願不能代替損失承受能力。", "如資金出現損失，您在財務上可以承受的程度");
  if (client.risk_tolerance !== null || client.loss_capacity !== null) {
    add(
      "risk", "observation", "risk_profile", ["risk_tolerance", "loss_capacity"],
      `風險意願：${level(client.risk_tolerance) ?? "未知"}；損失承受能力：${level(client.loss_capacity) ?? "未知"}。不會據此推定任何產品安全、保本或適合。`,
      null,
    );
  }
  if (client.risk_tolerance !== null && client.loss_capacity !== null && client.risk_tolerance !== client.loss_capacity) {
    add(
      "risk", "follow_up", "risk_mismatch", ["risk_tolerance", "loss_capacity"],
      "風險意願與損失承受能力不同：涉及非保證部分的產品前，需與客戶釐清。",
      "您願意承受的波動，和財務上能承受的損失程度有些不同，我們會先和您釐清。",
    );
  }

  // Time frame for using the money: only relevant to long-term goals; unknown is asked for, never assumed long.
  const longTermGoal = client.goals.some((g) => LONG_TERM_GOALS.has(g));
  if (client.years_until_funds_needed !== null) {
    add(
      "liquidity", "observation", "funds_horizon", ["years_until_funds_needed"],
      `客戶約 ${client.years_until_funds_needed} 年後需要動用資金。`,
      `您表示約 ${client.years_until_funds_needed} 年後需要動用這筆資金。`,
    );
  } else if (longTermGoal) {
    unknown("liquidity", "years_until_funds_needed", "幾年後需要動用資金未知：長期儲蓄類方向需先確認。", "您預計幾年後需要動用這筆資金");
  }

  // Health: never inferred; underwriting is the insurer's.
  if (client.health_summary === null) {
    unknown("health", "health_summary", "健康狀況未收集：不推斷可承保。", "如需了解健康狀況，我們會另行詢問；投保結果以保險公司正式核保為準");
  }

  return { stated_goals: stated, items };
}

// ---------------------------------------------------------------------------------------------------------------
// Candidate reasons

// Links between a client input and a brochure feature (#83). Each needs the feature to be shown (its facts usable and
// complete) and the client input recorded; it never changes status, order or priority, and says nothing about premium,
// returns, underwriting or a coverage gap.
type Link = { fields: (keyof ClientProfile)[]; adviser: string; client: string };
const goalOf = (stated: StatedGoal[], goals: string[]) => stated.find((g) => goals.includes(g.goal)) ?? null;
const FEATURE_LINKS: Record<string, (client: ClientProfile, stated: StatedGoal[]) => Link | null> = {
  covered_condition_count: (_, stated) => {
    const g = goalOf(stated, ["危疾保障"]);
    return g && {
      fields: ["goals"],
      adviser: `客戶目標「危疾保障」（第 ${g.order} 位）↔ 小冊子載明的受保疾病數目。`,
      client: `您把危疾保障列為第 ${g.order} 位目標；小冊子載明此產品涵蓋的疾病範圍（見產品介紹），可作為比較保障範圍的起點。`,
    };
  },
  premium_waiver: (client) =>
    client.dependents !== null && client.dependents > 0
      ? {
          fields: ["dependents"],
          adviser: `客戶有 ${client.dependents} 名受養人 ↔ 小冊子載明的嚴重危疾賠償後豁免保費。未計算保額或供款能力。`,
          client: `您有 ${client.dependents} 位需要照顧的家人；小冊子載明獲支付嚴重危疾等賠償後會豁免未來保費，這是值得一起了解的安排。`,
        }
      : null,
  guaranteed_renewal: (_, stated) => {
    const g = goalOf(stated, ["醫療保障"]);
    return g && {
      fields: ["goals"],
      adviser: `客戶目標「醫療保障」（第 ${g.order} 位）↔ 小冊子載明的保證續保。`,
      client: `您把醫療保障列為第 ${g.order} 位目標；小冊子載明在繳付保費下受保人在世期間保證每年續保，討論長期醫療保障時值得考慮。`,
    };
  },
  deductible_reduction_option: (_, stated) => {
    const g = goalOf(stated, ["醫療保障"]);
    return g && {
      fields: ["goals"],
      adviser: `客戶目標「醫療保障」（第 ${g.order} 位）↔ 小冊子載明的下調自付費權益。`,
      client: "小冊子載明日後在指定年齡可一次性下調自付費，可作為日後調整醫療保障安排的討論點。",
    };
  },
  conversion_options: (_, stated) => {
    const g = goalOf(stated, ["人壽保障", "家庭保障"]);
    return g && {
      fields: ["goals"],
      adviser: `客戶目標「${g.goal}」（第 ${g.order} 位）↔ 小冊子載明的轉換為終身壽險權益。`,
      client: `您把${g.goal}列為第 ${g.order} 位目標；如日後希望改為終身保障，小冊子載明的轉換權益可作為討論點。`,
    };
  },
  income_guarantee: (_, stated) => {
    const g = goalOf(stated, ["退休規劃"]);
    return g && {
      fields: ["goals"],
      adviser: `客戶目標「退休規劃」（第 ${g.order} 位）↔ 小冊子載明的終身保證入息。不顯示入息金額。`,
      client: `您把退休規劃列為第 ${g.order} 位目標；小冊子載明受保人在世期間支付保證入息，與退休收入安排相關，入息金額要以正式文件為準。`,
    };
  },
  currency_conversion_option: (client) =>
    client.preferred_currency
      ? {
          fields: ["preferred_currency"],
          adviser: `客戶偏好保單貨幣 ${client.preferred_currency} ↔ 小冊子載明的轉換保單貨幣權益。`,
          client: `您表示偏好以 ${client.preferred_currency} 為保單貨幣；小冊子載明日後可轉換保單貨幣一次，可作為貨幣安排的討論點。`,
        }
      : null,
  premium_guarantee: (client) =>
    client.annual_premium_budget !== null
      ? {
          fields: ["annual_premium_budget"],
          adviser: "客戶已提供每年保費預算 ↔ 小冊子載明的保費保證。不判斷保費是否在預算內（沒有報價）。",
          client: "您已提供每年保費預算；小冊子載明的保費保證安排有助討論長期預算，但實際保費要以正式報價為準，現階段未能判斷是否在預算之內。",
        }
      : null,
  terminal_bonus_lock: (client) =>
    client.years_until_funds_needed !== null
      ? {
          fields: ["years_until_funds_needed"],
          adviser: `客戶約 ${client.years_until_funds_needed} 年後需要動用資金 ↔ 小冊子載明的鎖定終期紅利安排。終期紅利並非保證。`,
          client: `您預計約 ${client.years_until_funds_needed} 年後需要動用資金；小冊子載明的鎖定終期紅利安排與提取時間有關，但終期紅利並非保證。`,
        }
      : null,
};

// Client wording about liquidity and early surrender (#81 review). A cited fact shows only that the product documents
// say something on the subject; it does not show an amount, a charge, a lock-in period or a loss, so the client text
// claims none. Without a usable source the text says it is a general prompt and that the product's terms are unconfirmed.
export const LIQUIDITY_SOURCED_CLIENT = "產品文件載有提早退保或流動性相關的說明，我們會與您一起確認這些條款對您的資金安排有何影響。";
export const LIQUIDITY_GENERAL_CLIENT =
  "一般資金安排提示（並非此產品的條款）：長期儲蓄類計劃如提早取消，可取回的金額及時間可能受影響；此產品的相關條款尚待確認。";
const liquidityClient = (sourced: boolean) => (sourced ? LIQUIDITY_SOURCED_CLIENT : LIQUIDITY_GENERAL_CLIENT);

// Client wording for a matching check that is not a pass. The adviser sees the check's own detail.
function checkClientText(check: Check, client: ClientProfile): string {
  if (check.id === "goals") return check.outcome === "unknown" ? "我們需要先了解您最想處理的目標。" : "這款產品與您目標的關係需由顧問再確認。";
  if (check.id === "entry_age") return check.outcome === "missing" ? "產品的投保年齡資料未齊備，需再確認。" : "投保年齡需按產品文件再確認。";
  if (check.id === "policy_currency") {
    return check.outcome === "unknown" ? "需要確認您偏好的保單貨幣。" : "保單貨幣與您的偏好不同或有附帶條件，可能涉及匯率變動，需先確認。";
  }
  if (check.id === "liquidity") {
    const sourced = check.facts.length > 0; // matching cites only usable liquidity facts here
    return check.outcome === "unknown"
      ? `我們需要先了解您打算何時動用這筆資金。${liquidityClient(sourced)}`
      : `您表示在 ${client.years_until_funds_needed} 年內需要用錢。${liquidityClient(sourced)}`;
  }
  if (check.id === "conflicts") return "部分產品資料仍有待核實。";
  if (check.outcome === "pending") return "產品有部分投保條件仍在核對中，確認前不能視為符合。";
  return "部分投保條件需按產品文件再確認。";
}

const FOLLOW_UP_CLIENT: Record<string, string> = {
  客戶希望處理的保障或財務目標: "您最希望先處理的保障或財務目標。",
  客戶年齡: "您的投保年齡（按最接近生日計算）。",
  "確認投保年齡（最接近生日）": "確認您的投保年齡（按最接近生日計算）。",
  客戶偏好的保單幣種: "您偏好的保單貨幣。",
  客戶幾年後需要動用資金: "您預計幾年後需要動用這筆資金。",
  客戶每年可長期負擔的保費預算: "您每年可長期負擔的保費預算。",
  "健康及吸煙狀況（只供核保參考）": "健康及吸煙狀況（只供保險公司核保參考）。",
};

function sourcesOf(facts: FactRef[]): SourceSummary[] {
  const byType = new Map<string, Set<number>>();
  for (const fact of facts) {
    for (const c of fact.citations) byType.set(c.document_type, (byType.get(c.document_type) ?? new Set()).add(c.page_number));
  }
  return [...byType.entries()]
    .map(([document_type, pages]) => ({ document_type, pages: [...pages].sort((a, b) => a - b) }))
    .sort((a, b) => a.document_type.localeCompare(b.document_type));
}

function candidateReasons(match: ProductMatch, client: ClientProfile, stated: StatedGoal[]) {
  const { product } = match;
  const sub = product.subcategory;
  const category = sub ? SUBCATEGORY_LABELS[sub] ?? null : null;
  const matched = stated.filter((g) => match.matched_goals?.includes(g.goal));
  const reason = (rule: RuleId, suffix: string, fields: (keyof ClientProfile)[], facts: FactRef[], adviser: string, clientText: string | null): Reason => ({
    id: `${product.product_id}:${rule}${suffix}`, rule, client_inputs: fields.map((f) => input(client, f)), facts, adviser_text: adviser, client_text: clientText,
  });

  const relevance: Reason[] = [];
  const tradeoffs: Reason[] = [];
  const openItems: Reason[] = [];

  if (matched.length > 0) {
    relevance.push(
      reason(
        "goal_category", "", ["goals"], [],
        `產品目錄類別「${category ?? sub}」對應客戶目標 ${ordinal(matched)}。這是類別層面的相關（目錄分類，並非產品事實），未有證據顯示此產品比同類產品更合適。`,
        `按產品類別，這是一款${category ?? ""}類產品，與您提出的${quote(matched)}屬同一類別；這只是類別上的相關，不代表比同類產品更合適。`,
      ),
    );
  }
  if (sub === "life_protection" && client.dependents !== null && client.dependents > 0 && matched.length > 0) {
    relevance.push(
      reason(
        "family_dependents", "", ["dependents"], [],
        `客戶有 ${client.dependents} 名受養人：支持以此類產品討論家庭保障。未計算保額，亦未判斷現有保障是否不足。`,
        `您有 ${client.dependents} 位需要照顧的家人，這類保障可以作為家庭保障的討論起點；需要多少保障，要先了解您的現有保障和家庭開支。`,
      ),
    );
  }

  // Brochure features linked to what the client recorded. A link needs both: a client input and a feature the product's
  // usable facts support (introduction.features). The two are kept apart in the reason (client_inputs / facts).
  const introduction = introduceProduct(product);
  for (const feature of introduction.features) {
    const link = FEATURE_LINKS[feature.fact_type]?.(client, stated);
    if (link) relevance.push(reason("feature_link", `:${feature.fact_type}`, link.fields, feature.facts, link.adviser, link.client));
  }
  for (const limit of introduction.limits) {
    tradeoffs.push(reason("product_limit", `:${limit.fact_type}`, [], limit.facts, `${limit.client_text}（小冊子事實）。`, `${limit.client_text}。`));
  }

  // Trade-offs from product facts (explanation only) and the client's own data.
  const liquidityFacts = product.facts.filter((f) => LIQUIDITY_RISK_TYPES.has(f.fact_type) && !f.hard_condition && EXPLANATION_USES.has(f.use)).map(factRef);
  const liquidityCheck = match.checks.find((c) => c.id === "liquidity");
  if (sub && LONG_TERM.has(sub) && !liquidityCheck) {
    // Matching raised no liquidity check (the time frame is known and longer): the trade-off is still worth stating.
    tradeoffs.push(
      reason(
        "liquidity_tradeoff", "", ["years_until_funds_needed"], liquidityFacts,
        `長期產品：客戶約 ${client.years_until_funds_needed} 年後才需要動用資金。${
          liquidityFacts.length
            ? "下列產品文件原文與提早退保或流動性有關（只供說明，不作篩選）；原文是否支持任何具體金額、收費、年期或損失，須按原文判斷。"
            : "目前沒有可用的產品來源：一般而言長期產品提早退保可能影響可取回的金額，這是一般提示，並非此產品的條款。"
        }`,
        `您表示約 ${client.years_until_funds_needed} 年後才需要動用資金。${liquidityClient(liquidityFacts.length > 0)}`,
      ),
    );
  }
  const nonGuaranteed = product.facts.filter((f) => NON_GUARANTEED_TYPES.has(f.fact_type) && !f.hard_condition && EXPLANATION_USES.has(f.use)).map(factRef);
  if (nonGuaranteed.length > 0) {
    tradeoffs.push(
      reason(
        "non_guaranteed", "", ["risk_tolerance", "loss_capacity"], nonGuaranteed,
        `產品文件有關於非保證利益的說明（${nonGuaranteed.map((f) => f.label).join("、")}）：只涉及所引用的利益，不代表整份產品屬非保證，亦不推算任何金額。不顯示任何回報數字；風險意願${level(client.risk_tolerance) ?? "未知"}、損失承受能力${level(client.loss_capacity) ?? "未知"}，不據此判斷適合與否。`,
        "產品文件載有關於非保證利益的說明；這只涉及文件所列的相關利益，並不代表整份計劃的性質，我們會與您一起細閱原文。",
      ),
    );
  }
  if (sub && LONG_TERM.has(sub)) {
    if (client.risk_tolerance === null || client.loss_capacity === null) {
      openItems.push(
        reason(
          "risk_profile", ":unknown", ["risk_tolerance", "loss_capacity"], [],
          "風險意願或損失承受能力未知：長期儲蓄類方向需先了解。",
          "我們需要先了解您對資金波動的接受程度，以及財務上可承受的損失。",
        ),
      );
    } else {
      tradeoffs.push(
        reason(
          "risk_profile", "", ["risk_tolerance", "loss_capacity"], [],
          `已記錄風險意願${level(client.risk_tolerance)}、損失承受能力${level(client.loss_capacity)}。不會因此視為產品保本或安全；保證與非保證部分以產品文件為準。`,
          "我們會按產品文件說明與保證或非保證有關的內容（如有），再與您一起看是否符合您對資金波動的接受程度。",
        ),
      );
    }
  }

  // Existing cover against a protection product: never "enough" or "not enough".
  if (sub && PROTECTION.has(sub)) {
    if (client.existing_coverage_status === "unknown") {
      openItems.push(
        reason("coverage_unknown", "", ["existing_coverage_status"], [], "現有保障未確認：未能判斷與此產品是否重疊。", "我們需要先了解您現有的保障，避免重複投保。"),
      );
    } else if (client.existing_coverage_status === "some") {
      const types = client.existing_coverage?.map((c) => c.coverage_type).join("、");
      openItems.push(
        reason(
          "coverage_overlap", "", ["existing_coverage"], [],
          types ? `客戶已有：${types}。需比較範圍是否重疊；保額${client.existing_coverage?.some((c) => c.sum_assured === null) ? "部分未記錄" : "已記錄"}，未判斷是否足夠。` : "客戶表示已有保障，詳情未補：需先了解，未判斷是否重疊或足夠。",
          types ? `您已有${types}，我們會先比較保障範圍，避免重複。` : "您表示已有保障，我們會先了解內容，避免重複投保。",
        ),
      );
    }
  }

  // Every matching check that is not a pass, with its facts: nothing needing confirmation is dropped.
  for (const check of match.checks) {
    if (check.outcome === "pass" || check.outcome === "fail") continue;
    openItems.push(reason("check_open", `:${check.id}`, [], check.facts, `${check.label}：${check.detail}`, checkClientText(check, client)));
  }
  for (const item of match.follow_ups) {
    openItems.push(reason("follow_up", `:${item}`, [], [], `需要補問：${item}`, FOLLOW_UP_CLIENT[item] ?? null));
  }
  openItems.push(
    reason("no_quotation", "", [], [], NO_QUOTATION, "保費要以保險公司的正式報價為準，現階段未能判斷是否在您的預算之內。"),
  );

  const cited = [...relevance, ...tradeoffs, ...openItems].flatMap((r) => r.facts);
  const checkFacts = match.checks.flatMap((c) => c.facts);
  const introFacts = [...introduction.positioning, ...introduction.features].flatMap((i) => i.facts);
  return { category, matched, relevance, tradeoffs, openItems, introduction, sources: sourcesOf([...cited, ...checkFacts, ...introFacts]) };
}

// ---------------------------------------------------------------------------------------------------------------
// Explainable order

export function recommend(client: ClientProfile, matching: Extract<MatchingResult, { kind: "results" }>, needs: NeedsAnalysis): Recommendation {
  const stated = needs.stated_goals;
  const candidates: CandidateRecommendation[] = matching.candidates.map((match) => {
    const r = candidateReasons(match, client, stated);
    const group: Group = match.status === "eligible" && r.matched.length > 0 ? "discuss" : "confirm_first";
    return {
      product_id: match.product.product_id,
      name: match.name,
      subcategory: match.product.subcategory,
      category_label: r.category,
      version_label: match.product.version?.version_label ?? null,
      publish_basis: match.product.version?.publish_basis ?? null,
      status: match.status as Exclude<MatchStatus, "ineligible">,
      group,
      lead_goal: r.matched[0] ?? null,
      matched_goals: r.matched,
      relevance: r.relevance,
      tradeoffs: r.tradeoffs,
      open_items: r.openItems,
      sources: r.sources,
      introduction: r.introduction,
    };
  });

  // Group, then the earliest stated goal. Same group and same earliest goal: tied. Name order only fixes the display.
  const key = (c: CandidateRecommendation) => `${c.group === "discuss" ? 0 : 1}:${String(c.lead_goal?.order ?? 9999).padStart(4, "0")}`;
  const keys = [...new Set(candidates.map(key))].sort();
  const tiers: Tier[] = keys.map((k, index) => {
    const members = candidates.filter((c) => key(c) === k).sort((a, b) => a.name.localeCompare(b.name, "zh-HK"));
    const { group, lead_goal } = members[0];
    const tied = members.length > 1;
    const groupText = group === "discuss" ? "已檢查的配對條件全部符合" : "有條件需先補資料或確認";
    const tieText = tied ? `；${members.length} 款對應同一目標，沒有證據區分優劣，並列（按名稱顯示，次序不代表優劣）` : "";
    return {
      group,
      position: index + 1,
      lead_goal,
      product_ids: members.map((m) => m.product_id),
      tied,
      reason: {
        id: `tier:${index + 1}`,
        rule: lead_goal ? "goal_order" : "goal_missing",
        client_inputs: [input(client, "goals")],
        facts: [],
        adviser_text: lead_goal
          ? `${groupText}；對應客戶排第 ${lead_goal.order} 位的目標「${lead_goal.goal}」${tieText}。`
          : `${groupText}；${stated.length ? "產品類別未能對應已記錄目標" : "未記錄客戶目標"}，未能按目標排列${tieText}。`,
        client_text: lead_goal ? `與您排第 ${lead_goal.order} 位的目標「${lead_goal.goal}」相關` : null,
      },
    };
  });
  const ordered = tiers.flatMap((t) => t.product_ids.map((id) => candidates.find((c) => c.product_id === id)!));

  const excluded: ExcludedProduct[] = [
    ...matching.ineligible.map((m): ExcludedProduct => ({
      product_id: m.product.product_id,
      name: m.name,
      why: "ineligible",
      reason: {
        id: `${m.product.product_id}:excluded`,
        rule: "check_open",
        client_inputs: [input(client, "age")],
        facts: m.checks.filter((c) => c.outcome === "fail").flatMap((c) => c.facts),
        adviser_text: `不符合已核驗條件：${m.checks.filter((c) => c.outcome === "fail").map((c) => `${c.label}（${c.detail}）`).join("；")}`,
        client_text: null,
      },
    })),
    ...matching.not_relevant.map((m): ExcludedProduct => ({
      product_id: m.product.product_id,
      name: m.name,
      why: "not_relevant",
      reason: {
        id: `${m.product.product_id}:not_relevant`,
        rule: "goal_category",
        client_inputs: [input(client, "goals")],
        facts: [],
        adviser_text: `產品類別「${SUBCATEGORY_LABELS[m.product.subcategory ?? ""] ?? m.product.subcategory ?? "未知"}」與已記錄目標無關。`,
        client_text: null,
      },
    })),
  ];

  return {
    tiers,
    candidates: ordered,
    excluded,
    limitations: [
      "排列只按配對狀態及客戶目標的記錄次序；不使用分數、權重、佣金或保費。",
      "相關性只到產品類別：未證明任何一款比同類產品更合適。",
      NO_QUOTATION,
      "不生成保費、回報、保證、核保結果或最終適合性；投保及保障以保險公司正式核保及保單條款為準。",
      "顧問確認展示不是經理覆核。",
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The whole reply, as the server builds it and the browser re-derives it.

export function buildOutcome(snapshot: CatalogSnapshot, client: ClientProfile): RecommendationOutcome {
  const needs = analyzeNeeds(client);
  if (snapshot.products.length === 0) return { kind: "empty_catalog", needs };
  if (!snapshot.products.some(isRecommendable)) return { kind: "no_recommendable_products", needs };
  const readiness = ageReadiness(client);
  // The age gate (#5) holds on the server too: no candidate is produced on a missing or unconfirmed age.
  if (readiness !== "ready") return { kind: "age_not_ready", readiness, needs };
  const matching = matchCatalog(snapshot, client);
  if (matching.kind !== "results") throw new Error("unreachable: a recommendable catalogue always has results");
  return { kind: "results", needs, matching, recommendation: recommend(client, matching, needs) };
}

/** JSON with object keys sorted at every level: the same value always gives the same text. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Binds a result to everything it was built from: the rules version, the client profile, every product of the snapshot
 * (status, version, facts, citations with their SHA-256, open conditions) and the outcome. The snapshot's read time is
 * left out, so reading the same catalogue again gives the same fingerprint; any change in content gives another.
 */
export async function fingerprintOf(rulesVersion: string, client: ClientProfile, snapshot: CatalogSnapshot, outcome: RecommendationOutcome): Promise<string> {
  const text = canonicalJson({ rules_version: rulesVersion, client, products: snapshot.products, outcome });
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function buildRecommendationReply(snapshot: CatalogSnapshot, client: ClientProfile): Promise<RecommendationReply> {
  const outcome = buildOutcome(snapshot, client);
  return { rules_version: RECOMMENDATION_RULES_VERSION, snapshot, outcome, fingerprint: await fingerprintOf(RECOMMENDATION_RULES_VERSION, client, snapshot, outcome) };
}
