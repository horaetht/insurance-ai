import { useEffect, useId, useRef, useState, type RefObject } from "react";
import type { ClientProfile } from "../domain/client";
import {
  MAX_INPUT_LENGTH,
  confirmedPatch,
  contextConflicts,
  contextLabels,
  fieldSuggestions,
  hasRecognizedNeed,
  type NeedsAnalysisResult,
  type SuggestibleField,
} from "../domain/needsAnalysis";
import { FAILURE_MESSAGES, requestNeedsAnalysis, type AnalysisFailure } from "../api/needsAnalysis";
import { useAuth } from "../auth/AuthProvider";

interface Props {
  client: ClientProfile;
  onChange: (patch: Partial<ClientProfile>) => void;
}

type Phase =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; error: AnalysisFailure }
  | {
      kind: "review";
      result: NeedsAnalysisResult;
      analyzedText: string;
      goals: ReadonlySet<string>;
      fields: ReadonlySet<SuggestibleField>;
    };

const confidenceLabel = (confidence: number) => (confidence >= 0.8 ? "高" : confidence >= 0.5 ? "中" : "低");

const toggled = <T,>(set: ReadonlySet<T>, item: T) => {
  const next = new Set(set);
  if (!next.delete(item)) next.add(item);
  return next;
};

// Free-text needs input. The AI result is only a proposal: nothing reaches the client record
// until 確認套用, and then only the goals and field changes left selected.
export function NeedsAnalysisPanel({ client, onChange }: Props) {
  const auth = useAuth();
  const [text, setText] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [notice, setNotice] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const reviewRef = useRef<HTMLHeadingElement>(null);
  const textId = useId();
  const hintId = useId();
  const errorId = useId();

  useEffect(() => () => request.current?.abort(), []);
  // Move focus to the result so keyboard and screen-reader users land on what needs review.
  useEffect(() => {
    if (phase.kind === "review") reviewRef.current?.focus();
  }, [phase.kind]);

  const analyze = async () => {
    setNotice(null);
    if (!text.trim()) return setPhase({ kind: "error", error: "empty_input" });
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setPhase({ kind: "loading" });
    try {
      const response = await requestNeedsAnalysis(text, auth.authorizedFetch, controller.signal);
      if (controller.signal.aborted) return;
      setPhase(
        response.ok
          ? {
              kind: "review",
              result: response.result,
              analyzedText: text,
              goals: new Set(response.result.goals.map((goal) => goal.type)),
              fields: new Set(),
            }
          : { kind: "error", error: response.error },
      );
    } catch {
      if (!controller.signal.aborted) setPhase({ kind: "error", error: "unavailable" });
    }
  };

  const close = (message: string | null) => {
    setPhase({ kind: "idle" });
    setNotice(message);
    textareaRef.current?.focus();
  };

  const review = phase.kind === "review" ? phase : null;
  const stale = review !== null && review.analyzedText.trim() !== text.trim();
  const patch = review ? confirmedPatch(client, review.result, review.goals, review.fields) : {};
  const addedGoals = patch.goals ? patch.goals.length - client.goals.length : 0;
  // Fields the adviser ticked; age_basis is only ever cleared alongside an applied age (#5), not an AI value.
  const changedFields = Object.keys(patch).filter((key) => key !== "goals" && key !== "age_basis").length;
  const canConfirm = !stale && (addedGoals > 0 || changedFields > 0);

  const confirm = () => {
    if (!canConfirm) return;
    onChange(patch);
    const parts = [addedGoals > 0 && `新增 ${addedGoals} 個目標`, changedFields > 0 && `更新 ${changedFields} 項資料`];
    const basis = "age_basis" in patch ? "年齡已按描述更新，但未確認為最接近生日投保年齡；請在年齡欄確認後才會進行產品配對。" : "";
    close(`已套用：${parts.filter(Boolean).join("、")}。${basis}`);
  };

  const loading = phase.kind === "loading";
  const describedBy = [hintId, phase.kind === "error" ? errorId : null].filter(Boolean).join(" ");

  return (
    <div className="field needs-analysis">
      <div className="field-head">
        <label htmlFor={textId}>告訴我們你的情況或希望保險幫你解決什麼</label>
      </div>
      <textarea
        id={textId}
        ref={textareaRef}
        rows={3}
        maxLength={MAX_INPUT_LENGTH}
        placeholder="例如：我剛有小朋友，希望如果我發生意外，家人仍然有收入，同時想補足醫療和危疾保障。"
        aria-describedby={describedBy}
        aria-invalid={phase.kind === "error" && phase.error === "empty_input"}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          if (phase.kind === "error" && phase.error === "empty_input") setPhase({ kind: "idle" });
        }}
      />
      <p className="field-hint" id={hintId}>
        AI 只會把描述整理成上方的目標選項，不會推薦產品；結果要你確認後才會套用。請勿輸入姓名、身份證號碼或病歷等可識別資料。（
        {text.length}／{MAX_INPUT_LENGTH} 字）
      </p>
      <div className="analysis-actions">
        <button type="button" className="btn-secondary" onClick={analyze} disabled={loading} aria-busy={loading}>
          {loading ? "分析中…" : review ? "重新分析" : "AI 分析需求"}
        </button>
        <span className="analysis-notice" role="status">
          {loading ? "AI 正在分析需求…" : notice}
        </span>
      </div>
      {phase.kind === "error" && (
        <p className="field-error" id={errorId} role="alert">
          {FAILURE_MESSAGES[phase.error]}
        </p>
      )}
      {review && (
        <AnalysisReview
          client={client}
          review={review}
          stale={stale}
          canConfirm={canConfirm}
          headingRef={reviewRef}
          onToggleGoal={(goal) => setPhase({ ...review, goals: toggled(review.goals, goal) })}
          onToggleField={(field) => setPhase({ ...review, fields: toggled(review.fields, field) })}
          onConfirm={confirm}
          onCancel={() => close(null)}
        />
      )}
    </div>
  );
}

interface ReviewProps {
  client: ClientProfile;
  review: Extract<Phase, { kind: "review" }>;
  stale: boolean;
  canConfirm: boolean;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onToggleGoal: (goal: string) => void;
  onToggleField: (field: SuggestibleField) => void;
  onConfirm: () => void;
  onCancel: () => void;
}

function AnalysisReview({ client, review, stale, canConfirm, headingRef, onToggleGoal, onToggleField, onConfirm, onCancel }: ReviewProps) {
  const { result } = review;
  const headingId = useId();
  const recognized = hasRecognizedNeed(result);
  const labels = contextLabels(result);
  const suggestions = fieldSuggestions(client, result.extracted_context);
  const conflicts = contextConflicts(client, result.extracted_context);

  return (
    <section className="analysis-review" aria-labelledby={headingId}>
      <h3 id={headingId} ref={headingRef} tabIndex={-1}>
        AI 識別的需求
      </h3>
      <p className="field-hint">以下只是整理建議，尚未寫入客戶資料。取消剔選不需要的項目，再按「確認套用」。</p>
      {stale && <p className="stale-notice">描述已修改，請重新分析後再套用。</p>}

      {!recognized && <p className="flag flag-warn">未能從描述中識別保險需要。請補充描述，或直接在上方選擇目標。</p>}

      {result.goals.length > 0 && (
        <ol className="review-goals">
          {result.goals.map((goal) => {
            const existing = client.goals.includes(goal.type);
            return (
              <li key={goal.type}>
                {existing ? (
                  <div className="review-goal is-existing">
                    <span className="chip-index">{goal.priority}</span>
                    <strong>{goal.type}</strong>
                    <span className="tag">已在目標中</span>
                  </div>
                ) : (
                  <button
                    type="button"
                    role="checkbox"
                    className="review-goal"
                    aria-checked={review.goals.has(goal.type)}
                    aria-label={`加入 AI 識別目標 ${goal.type}`}
                    onClick={() => onToggleGoal(goal.type)}
                  >
                    <span className="review-check" aria-hidden="true" />
                    <span className="chip-index">{goal.priority}</span>
                    <strong>{goal.type}</strong>
                    <span className="muted">把握：{confidenceLabel(goal.confidence)}</span>
                  </button>
                )}
                {goal.reason && <p className="review-reason">{goal.reason}</p>}
              </li>
            );
          })}
        </ol>
      )}

      {labels.length > 0 && (
        <>
          <h4>其他識別資料</h4>
          <ul className="tag-list">
            {labels.map((label) => (
              <li key={label} className="tag">
                {label}
              </li>
            ))}
          </ul>
        </>
      )}

      {(suggestions.length > 0 || conflicts.length > 0) && (
        <>
          <h4>與表格資料比較</h4>
          <ul className="suggestion-list">
            {conflicts.map((note) => (
              <li key={note} className="flag flag-warn">
                {note}
              </li>
            ))}
            {suggestions.map((s) => (
              <li key={s.field} className={`suggestion${s.kind === "conflict" ? " is-conflict" : ""}`}>
                <div>
                  <strong>{s.label}</strong>
                  <span>
                    {s.kind === "conflict" ? "與現有記錄不同：" : "表格未有記錄："}現為 {s.current}，描述為 {s.proposed}
                  </span>
                </div>
                <button
                  type="button"
                  role="checkbox"
                  className="review-goal compact"
                  aria-checked={review.fields.has(s.field)}
                  aria-label={`以描述更新 ${s.label}`}
                  onClick={() => onToggleField(s.field)}
                >
                  <span className="review-check" aria-hidden="true" />
                  更新
                </button>
              </li>
            ))}
          </ul>
          <p className="field-hint">表格資料不會自動更改；只有剔選「更新」的項目會在確認後套用。</p>
        </>
      )}

      {result.unknowns.length > 0 && (
        <>
          <h4>需要補問</h4>
          <ul className="bullets">
            {result.unknowns.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </>
      )}

      <div className="review-actions">
        <button type="button" className="btn-primary" onClick={onConfirm} disabled={!canConfirm}>
          確認套用
        </button>
        <button type="button" className="btn-secondary" onClick={onCancel}>
          取消
        </button>
        {!canConfirm && !stale && <span className="field-hint">沒有已選取的新增項目。</span>}
      </div>
    </section>
  );
}
