import type { DraftAnalysis } from "../domain/client";
import { DRAFT_LABEL } from "../domain/client";

export function DraftBadge({ analysis }: { analysis: DraftAnalysis }) {
  if (analysis.status === "manager_reviewed") {
    return <span className="badge badge-ok">經理已覆核・{analysis.reviewed_at}</span>;
  }
  return <span className="badge badge-draft">{DRAFT_LABEL}</span>;
}
