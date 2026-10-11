// Client wording for a confirmed recommendation (#81). A fixed Traditional Chinese template filled only from the
// structured reasons' client_text and the stated goals: no model, no adviser wording, no rule id, verification detail
// or SHA-256. It names no premium, return, guarantee, underwriting result or final suitability, and a product that
// still needs confirmation is never worded as suitable.
import type { CandidateRecommendation, Group, RecommendationReply, StatedGoal } from "./recommendation";

export interface ClientCandidate {
  product_id: string;
  name: string;
  relation: string;
  status_text: string;
  why: string[];
  tradeoffs: string[];
  to_confirm: string[];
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
  understood: string[];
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
          why: unique(c.relevance.map((r) => r.client_text)),
          tradeoffs: unique(c.tradeoffs.map((r) => r.client_text)),
          to_confirm: unique(c.open_items.map((r) => r.client_text)),
          source: sourceText(c),
        })),
      };
    });
  if (tiers.length === 0) return null;

  const understood = unique(
    needs.items.filter((i) => i.kind === "observation" || i.kind === "funding_prompt").map((i) => i.client_text),
  );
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
    understood,
    directions,
    tiers,
    to_confirm: unique(needs.items.filter((i) => i.kind === "follow_up").map((i) => i.client_text)),
    closing: [
      "以上是根據您提供的資料整理的討論方向，並非最終建議。",
      "保費要以保險公司的正式報價為準；投保結果以保險公司正式核保為準，保障內容以保單條款為準。",
    ],
  };
}
