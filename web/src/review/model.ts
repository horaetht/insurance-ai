// Internal Product Fact review (#33): labels and pure helpers for the review page. Not customer-facing.

export type ReviewStatus = "needs_review" | "approved" | "rejected" | "superseded";
export type Confidence = "high" | "medium" | "low";

export const STATUS_LABELS: Record<ReviewStatus, { zh: string; en: string; tone: string }> = {
  needs_review: { zh: "待覆核", en: "NEEDS REVIEW", tone: "badge-draft" },
  approved: { zh: "已核准", en: "APPROVED", tone: "badge-ok" },
  rejected: { zh: "已駁回", en: "REJECTED", tone: "badge-stale" },
  superseded: { zh: "已被取代", en: "SUPERSEDED", tone: "badge-muted" },
};

export const CONFIDENCE_LABELS: Record<Confidence, string> = { high: "高", medium: "中", low: "低" };

export const AUTHORITY_LABELS: Record<string, string> = {
  contractual: "保單條款（合約）",
  regulatory: "監管文件",
  product_summary: "產品冊子摘要（非合約）",
  pricing_reference: "保費表參考",
  operational_reference: "營運參考文件",
  unclassified: "未分類文件",
};

export const USE_LABELS: Record<string, string> = {
  hard_filter: "硬性篩選",
  comparison: "比較",
  explanation_only: "只作解釋",
  human_review_required: "須人工判斷",
  policy_confirmation_required: "須以保單條款確認",
};

// Shown whenever the fact type needs policy confirmation and no contractual evidence is attached yet.
export const POLICY_WARNING_ZH = "此資料來自產品冊子，尚未與保單條款核對；不可視為合約條款。";
export const POLICY_WARNING_EN = "Product brochure information has not yet been confirmed against policy provisions.";

// Brochure vs policy provisions (#34). Evidence document types decide what has been checked against the contract;
// how a policy fact relates to a brochure fact (refines / conflicts) comes from the comparison, which the database
// does not store yet. None of these states is a review decision: approval stays a separate human action.
export type ContractualRelation = "CONFIRMS" | "REFINES" | "CONFLICTS" | "NEW_CONTRACTUAL_ONLY" | "UNMATCHED";
export type ContractualState = "brochure_only" | "contractual_confirmed" | "contractual_refinement" | "contractual_conflict"
  | "contractual_only" | "needs_alignment" | "other_sources";

export const CONTRACTUAL_LABELS: Record<ContractualState, { zh: string; en: string; tone: string }> = {
  brochure_only: { zh: "未經保單條款核對", en: "BROCHURE ONLY", tone: "badge-draft" },
  contractual_confirmed: { zh: "保單條款已確認", en: "CONTRACTUAL CONFIRMED", tone: "badge-ok" },
  contractual_refinement: { zh: "保單條款補充細節", en: "CONTRACTUAL REFINEMENT", tone: "badge-draft" },
  contractual_conflict: { zh: "保單條款與冊子不符", en: "CONTRACTUAL CONFLICT", tone: "badge-stale" },
  contractual_only: { zh: "只見於保單條款", en: "CONTRACTUAL ONLY", tone: "badge-muted" },
  needs_alignment: { zh: "未能自動對應，須人工核對", en: "NEEDS ALIGNMENT", tone: "badge-stale" },
  other_sources: { zh: "其他來源", en: "OTHER SOURCES", tone: "badge-muted" },
};
export const CONTRACTUAL_NOT_APPROVAL = "條款核對狀態不等於已核准：核准仍須覆核者決定。";

export const EVIDENCE_GROUP_LABELS: Record<string, string> = {
  product_brochure: "產品冊子",
  policy_provisions: "保單條款",
  premium_table: "保費表",
  supplementary_leaflet: "補充單張",
  regulatory_document: "監管文件",
};
const EVIDENCE_ORDER = ["product_brochure", "supplementary_leaflet", "policy_provisions", "regulatory_document", "premium_table"];

/** The fact's state against the contract, from its evidence document types and (optionally) the comparison. */
export function contractualState(documentTypes: string[], relation?: ContractualRelation): ContractualState {
  const brochure = documentTypes.includes("product_brochure") || documentTypes.includes("supplementary_leaflet");
  const policy = documentTypes.includes("policy_provisions");
  if (relation === "CONFLICTS") return "contractual_conflict";
  if (relation === "UNMATCHED") return "needs_alignment";
  if (policy && brochure) return "contractual_confirmed"; // policy evidence is only attached to the same semantic fact
  if (relation === "REFINES") return "contractual_refinement";
  if (policy) return "contractual_only";
  return brochure ? "brochure_only" : "other_sources";
}

/** The state from the database (#34.2): an unresolved conflict first, then a refinement relation, then evidence. */
export function contractualStateOf(detail: {
  evidence: Array<{ document_type: string }>; relations?: Array<{ relation_type: string }>; metadata: { contractual_gate?: string };
}): ContractualState {
  if (detail.metadata.contractual_gate === "contractual_conflict") return "contractual_conflict";
  const types = detail.evidence.map((item) => item.document_type);
  if ((detail.relations ?? []).some((relation) => relation.relation_type === "refines")) return contractualState(types, "REFINES");
  return contractualState(types);
}

export const CONFLICT_BLOCKER_ZH = "保單條款與此資料有未解決的衝突：在覆核者駁回或取代其中一項之前，不可用於推薦或比較。";
export const CONFLICT_BLOCKER_EN = "Unresolved contractual conflict: not usable for recommendations until a reviewer resolves it.";

export const RELATION_LABELS: Record<string, string> = {
  "refines:outgoing": "此條款事實補充細節於",
  "refines:incoming": "被此條款事實補充細節",
  "conflicts:mutual": "與此事實衝突",
};
export const AUTHORITY_EVENT_LABELS: Record<string, string> = {
  contractual_evidence_attached: "加入保單條款證據",
  authority_changed: "來源權威變更（系統紀錄）",
};

/** Evidence grouped by document type, brochure first, keeping each row's order within its group. */
export function groupEvidence<T extends { document_type: string }>(evidence: T[]): Array<{ documentType: string; label: string; items: T[] }> {
  const types = [...new Set(evidence.map((item) => item.document_type))].sort((a, b) => {
    const rank = (type: string) => (EVIDENCE_ORDER.includes(type) ? EVIDENCE_ORDER.indexOf(type) : EVIDENCE_ORDER.length);
    return rank(a) - rank(b) || a.localeCompare(b);
  });
  return types.map((type) => ({ documentType: type, label: EVIDENCE_GROUP_LABELS[type] ?? type, items: evidence.filter((item) => item.document_type === type) }));
}

export const REVIEW_SCOPE_NOTE = "內部覆核工具：只供顧問團隊核對產品資料，不是客戶介面。核准只代表抽取正確，不代表適合任何客戶。";

export const ERROR_MESSAGES: Record<string, string> = {
  not_configured: "此環境未設定 Development 覆核連線或覆核者，未能讀取或寫入。",
  forbidden: "覆核 API 只接受本機連線。",
  invalid_state: "此事實的狀態已改變，不能再作此決定。請重新載入。",
  note_required: "駁回或更正必須填寫原因。",
  no_change: "更正內容與原本相同，未有建立新事實。",
  duplicate_fact: "同一版本已有內容完全相同的事實。",
  not_found: "找不到此事實。",
  invalid_request: "輸入不正確。",
  bad_request: "輸入不正確。",
  payload_too_large: "內容過大。",
  database_error: "資料庫暫時未能完成，請稍後再試。",
  unavailable: "覆核 API 暫時未能連線。",
};

export const canApproveOrReject = (status: ReviewStatus) => status === "needs_review";
export const canCorrect = (status: ReviewStatus) => status === "needs_review" || status === "approved";

export const formatJson = (value: unknown) => JSON.stringify(value, null, 2);

export type JsonField = { ok: true; value: unknown } | { ok: false; message: string };

/** Parses an editor field: value must be a non-empty object or array, conditions must be an object. */
export function parseEditorJson(text: string, kind: "value" | "conditions"): JsonField {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, message: "不是有效的 JSON。" };
  }
  const isObject = typeof value === "object" && value !== null && !Array.isArray(value);
  if (kind === "conditions") return isObject ? { ok: true, value } : { ok: false, message: "條件必須是 JSON object（可以是 {}）。" };
  const nonEmpty = (isObject && Object.keys(value as object).length > 0) || (Array.isArray(value) && value.length > 0);
  return nonEmpty ? { ok: true, value } : { ok: false, message: "數值必須是非空的 JSON object 或 array。" };
}

/** The aspect field: empty means no aspect; otherwise the database format. */
export function parseAspect(text: string): { ok: true; value: string | null } | { ok: false; message: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: true, value: null };
  return /^[a-z][a-z0-9_]*$/.test(trimmed) ? { ok: true, value: trimmed } : { ok: false, message: "面向只可用小寫英文、數字及底線。" };
}
