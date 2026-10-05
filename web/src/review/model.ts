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
