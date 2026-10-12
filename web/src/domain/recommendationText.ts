// Client wording for a confirmed recommendation (#81). A fixed Traditional Chinese template filled only from the
// structured reasons' client_text and the stated goals: no model, no adviser wording, no rule id, verification detail
// or SHA-256. It names no premium, return, guarantee, underwriting result or final suitability, and a product that
// still needs confirmation is never worded as suitable.
//
// Each candidate (#83) is shown in three parts kept apart: the product introduction (brochure facts only, each with its
// pages), why it is worth discussing (links between the client's entries and those facts, then category-level
// relevance, labelled as such), and trade-offs with items to confirm.
import type { FactRef } from "./matching.ts";
import type { IntroItem } from "./productIntro.ts";
import type { CandidateRecommendation, Group, RecommendationReply, StatedGoal } from "./recommendation.ts";

export interface ClientFact {
  text: string;
  /** "第 2 頁" or "第 2、4 頁". */
  pages: string;
}

export interface ClientQuote {
  page: number;
  text: string;
}

export interface ClientCandidate {
  product_id: string;
  name: string;
  relation: string;
  status_text: string;
  /** The brochure the introduction comes from, with the product version, e.g. "產品冊子（MKTPP170C (07/2026)）". */
  document: string;
  positioning: ClientFact[];
  features: ClientFact[];
  /** Links between the client's entries and the brochure features. Empty when the product has none. */
  why_specific: string[];
  /** Category-level relevance and family context: said to be no more than that. */
  why_general: string[];
  tradeoffs: string[];
  to_confirm: string[];
  /** The brochure's own words behind the introduction, for the expandable citation list. */
  quotes: ClientQuote[];
  source: string;
}

export interface ClientTier {
  goal: StatedGoal;
  tie_note: string | null;
  candidates: ClientCandidate[];
}

export interface ClientDirection {
  title: string;
  text: string;
  derived: boolean;
}

export interface ClientRecommendationView {
  directions: ClientDirection[];
  tiers: ClientTier[];
  to_confirm: string[];
  closing: string[];
}

const DOCUMENT_NAMES: Record<string, string> = {
  product_brochure: "產品冊子",
  policy_provisions: "保單條款",
  premium_table: "保費表",
  supplementary_leaflet: "補充單張",
  regulatory_document: "監管文件",
};

const STATUS_TEXT: Record<Group, string> = {
  discuss: "已核對的基本投保條件（例如投保年齡）沒有發現不符；這不代表已適合購買，保費及核保仍需確認。",
  confirm_first: "仍有事項需要確認，現階段不代表適合您。",
};

const unique = (items: (string | null)[]) => [...new Set(items.filter((t): t is string => !!t))];

function sourceText(candidate: CandidateRecommendation): string {
  const version = candidate.version_label ? `（產品版本 ${candidate.version_label}）` : "";
  const docs = candidate.sources.map((s) => `${DOCUMENT_NAMES[s.document_type] ?? "官方文件"}第 ${s.pages.join("、")} 頁`);
  return `資料來源：${candidate.name}${version}${docs.length ? `・${docs.join("；")}` : ""}`;
}

const pagesOf = (facts: FactRef[]) => {
  const pages = [...new Set(facts.flatMap((f) => f.citations.map((c) => c.page_number)))].sort((a, b) => a - b);
  return pages.length ? `第 ${pages.join("、")} 頁` : "";
};
const clientFacts = (items: IntroItem[]): ClientFact[] => items.map((i) => ({ text: i.client_text, pages: pagesOf(i.facts) }));

function documentOf(candidate: CandidateRecommendation): string {
  const types = [...new Set([...candidate.introduction.positioning, ...candidate.introduction.features].flatMap((i) => i.facts.flatMap((f) => f.citations.map((c) => c.document_type))))];
  const name = types.length === 1 ? DOCUMENT_NAMES[types[0]] ?? "官方文件" : "產品文件";
  return candidate.version_label ? `${name}（${candidate.version_label}）` : name;
}

function quotesOf(candidate: CandidateRecommendation): ClientQuote[] {
  const seen = new Set<string>();
  const quotes: ClientQuote[] = [];
  for (const item of [...candidate.introduction.positioning, ...candidate.introduction.features]) {
    for (const c of item.facts.flatMap((f) => f.citations)) {
      const key = `${c.page_number}|${c.evidence_text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      quotes.push({ page: c.page_number, text: c.evidence_text });
    }
  }
  return quotes.sort((a, b) => a.page - b.page);
}

/** The client view of a reply, or null when it has no candidate related to a stated goal (nothing product-related to show). */
export function clientRecommendationView(reply: RecommendationReply): ClientRecommendationView | null {
  const { outcome } = reply;
  if (outcome.kind !== "results") return null;
  const { needs, recommendation } = outcome;
  const byId = new Map(recommendation.candidates.map((c) => [c.product_id, c]));
  // Only candidates related to a goal the client stated reach the client screen.
  const tiers: ClientTier[] = recommendation.tiers
    .filter((t) => t.lead_goal !== null)
    .map((tier) => {
      const candidates = tier.product_ids.map((id) => byId.get(id)!);
      return {
        goal: tier.lead_goal!,
        tie_note: tier.tied ? `以下 ${candidates.length} 款都與這個目標相關，暫時沒有資料顯示哪一款較好，排列不分先後。` : null,
        candidates: candidates.map((c) => ({
          product_id: c.product_id,
          name: c.name,
          relation: `與您排第 ${c.lead_goal!.order} 位的目標「${c.lead_goal!.goal}」相關`,
          status_text: STATUS_TEXT[c.group],
          document: documentOf(c),
          positioning: clientFacts(c.introduction.positioning),
          features: clientFacts(c.introduction.features),
          why_specific: unique(c.relevance.filter((r) => r.rule === "feature_link").map((r) => r.client_text)),
          why_general: unique(c.relevance.filter((r) => r.rule !== "feature_link").map((r) => r.client_text)),
          tradeoffs: unique(c.tradeoffs.map((r) => r.client_text)),
          to_confirm: unique(c.open_items.map((r) => r.client_text)),
          quotes: quotesOf(c),
          source: sourceText(c),
        })),
      };
    });
  if (tiers.length === 0) return null;

  const directions: ClientDirection[] = [
    ...needs.stated_goals.map((goal) => {
      const count = tiers.filter((t) => t.goal.goal === goal.goal).reduce((n, t) => n + t.candidates.length, 0);
      return {
        title: `第 ${goal.order} 位：${goal.goal}`,
        text: count > 0 ? `有 ${count} 款相關產品可以先一起了解。` : "目前沒有可展示的相關產品，我們會再了解您的需要。",
        derived: false,
      };
    }),
    ...needs.items
      .filter((i) => i.kind === "derived_direction" && i.client_text)
      .map((i) => ({ title: "另外可以考慮", text: i.client_text!, derived: true })),
  ];
  return {
    directions,
    tiers,
    to_confirm: unique(needs.items.filter((i) => i.kind === "follow_up").map((i) => i.client_text)),
    closing: [
      "以上是根據您提供的資料整理的討論方向，並非最終建議。",
      "保費要以保險公司的正式報價為準；投保結果以保險公司正式核保為準，保障內容以保單條款為準。",
    ],
  };
}
