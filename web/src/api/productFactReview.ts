// Browser side of the internal Product Fact review API (#33). Talks only to our own server routes, which
// hold the database credential and the reviewer identity; nothing here can reach the database directly.
import type { Confidence, ReviewStatus } from "../review/model";

const BASE = "/api/product-facts/review";

export type QueueItem = {
  id: string;
  product_slug: string;
  product_name_zh_hk: string | null;
  product_name_en: string | null;
  version_label: string | null;
  fact_type: string;
  display_name_zh_hk: string | null;
  category: string;
  fact_aspect: string | null;
  value_jsonb: unknown;
  conditions_jsonb: Record<string, unknown>;
  confidence: Confidence;
  source_authority: string;
  review_status: ReviewStatus;
  recommendation_use: string;
  requires_human_review: boolean;
  requires_policy_confirmation: boolean;
  policy_confirmation_pending: boolean;
  evidence_count: number;
};
export type Queue = { mode: string; review_status: string; total: number; limit: number; offset: number; items: QueueItem[] };

export type Evidence = {
  document_title: string | null;
  document_filename: string;
  document_type: string;
  document_language: string | null;
  official_url: string;
  page_number: number;
  source_section: string | null;
  evidence_text: string;
};
export type HistoryLink = { id: string; review_status: ReviewStatus; value_jsonb: unknown } | null;
export type ReviewEvent = { action: string; reviewer_id: string; note: string | null; related_fact_id: string | null; created_at: string };
// #34.2: contractual relations and authority audit. Optional: a database without that migration omits them.
export type FactRelation = {
  id: string; relation_type: "refines" | "conflicts"; direction: "outgoing" | "incoming" | "mutual"; note: string | null; created_at: string;
  other_fact: { id: string; fact_type: string; value_jsonb: unknown; conditions_jsonb: Record<string, unknown>; source_authority: string; review_status: ReviewStatus };
};
export type AuthorityEvent = {
  event_type: "contractual_evidence_attached" | "authority_changed"; old_authority: string; new_authority: string;
  actor_kind: "reviewer" | "system"; actor_id: string | null; reason: string | null; document_filename: string | null;
  evidence_count: number; created_at: string;
};
export type FactDetail = {
  fact: {
    id: string; fact_type: string; category: string; fact_aspect: string | null; value_jsonb: unknown;
    conditions_jsonb: Record<string, unknown>; value_shape: string; confidence: Confidence; source_authority: string;
    notes: string | null; extraction_method: string; rule_scope: string | null; review_status: ReviewStatus;
    reviewed_by: string | null; reviewed_at: string | null; review_note: string | null; created_at: string;
  };
  product: { slug: string; name_zh_hk: string | null; name_en: string | null; category: string | null; subcategory: string | null };
  version: { id: string; version_label: string | null; status: string };
  metadata: {
    display_name_zh_hk: string | null; display_name_en: string | null; classification: string; recommendation_use: string;
    requires_human_review: boolean; requires_policy_confirmation: boolean; policy_confirmation_pending: boolean;
    recommendation_gate: string; contractual_gate?: "contractual_conflict" | "clear";
  };
  evidence: Evidence[];
  relations?: FactRelation[];
  history: { supersedes: HistoryLink; superseded_by: HistoryLink; events: ReviewEvent[]; authority_events?: AuthorityEvent[] };
};

export type QueueFilters = Partial<Record<
  "mode" | "product_slug" | "category" | "fact_type" | "confidence" | "review_status" | "recommendation_use" | "requires_policy_confirmation",
  string
>> & { limit?: number; offset?: number };

export type Result<T> = { ok: true; result: T } | { ok: false; error: string; detail?: string };

async function request<T>(path: string, init?: RequestInit): Promise<Result<T>> {
  try {
    const response = await fetch(`${BASE}${path}`, init);
    const body = (await response.json()) as { status?: string; result?: T; error?: string; detail?: string };
    if (body?.status === "ok") return { ok: true, result: body.result as T };
    return { ok: false, error: body?.error ?? "unavailable", detail: body?.detail };
  } catch {
    return { ok: false, error: "unavailable" };
  }
}

export function fetchQueue(filters: QueueFilters): Promise<Result<Queue>> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== "") params.set(key, String(value));
  }
  return request<Queue>(`/queue?${params}`);
}

export const fetchDetail = (id: string) => request<FactDetail>(`/facts/${id}`);

const post = (id: string, action: "approve" | "reject" | "correct", body: Record<string, unknown>) =>
  request<FactDetail>(`/facts/${id}/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

export const approveFact = (id: string, note: string) => post(id, "approve", note.trim() ? { note } : {});
export const rejectFact = (id: string, note: string) => post(id, "reject", { note });
export const correctFact = (
  id: string,
  correction: { note: string; value_jsonb: unknown; conditions_jsonb: unknown; fact_aspect: string | null; approve: boolean },
) => post(id, "correct", correction);
