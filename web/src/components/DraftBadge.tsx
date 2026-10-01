import type { DraftAnalysis } from "../domain/client";
import { DRAFT_LABEL, STALE_DRAFT_LABEL } from "../domain/client";

export function DraftBadge({ analysis, stale }: { analysis: DraftAnalysis; stale: boolean }) {
  return (
    <span className="badge-group">
      {analysis.status === "manager_reviewed" ? (
        <span className="badge badge-ok">經理已覆核・{analysis.reviewed_at}</span>
      ) : (
        <span className="badge badge-draft">{DRAFT_LABEL}</span>
      )}
      {stale && <span className="badge badge-stale">{STALE_DRAFT_LABEL}</span>}
    </span>
  );
}

// Shown above any draft content once the working copy no longer matches the fixture.
export function StaleNotice({ stale }: { stale: boolean }) {
  if (!stale) return null;
  return (
    <p className="stale-notice" role="status">
      客戶資料已修改。以下分析{STALE_DRAFT_LABEL}，只反映原始虛構案例；如需更新，須由經理重新覆核。
    </p>
  );
}
