// Internal Product Fact review page (#33), opened at #/review on the local dev / preview server.
// Not customer-facing. Every decision goes through the server API; the original fact is never edited here.
import { useCallback, useEffect, useState } from "react";
import {
  approveFact, correctFact, fetchDetail, fetchQueue, rejectFact,
  type FactDetail, type Queue, type QueueFilters, type Result,
} from "../api/productFactReview";
import {
  AUTHORITY_EVENT_LABELS, AUTHORITY_LABELS, CONFIDENCE_LABELS, CONFLICT_BLOCKER_EN, CONFLICT_BLOCKER_ZH, CONTRACTUAL_LABELS,
  CONTRACTUAL_NOT_APPROVAL, ERROR_MESSAGES, POLICY_WARNING_EN, POLICY_WARNING_ZH, RELATION_LABELS, REVIEW_SCOPE_NOTE,
  STATUS_LABELS, USE_LABELS, canApproveOrReject, canCorrect, contractualStateOf, formatJson, groupEvidence, parseAspect,
  parseEditorJson, type ContractualState, type ReviewStatus,
} from "./model";

const PAGE = 50;

function StatusBadge({ status }: { status: ReviewStatus }) {
  const label = STATUS_LABELS[status];
  return <span className={`badge ${label.tone}`}>{label.zh}・{label.en}</span>;
}

function ContractualBadge({ state }: { state: ContractualState }) {
  const label = CONTRACTUAL_LABELS[state];
  return <span className={`badge ${label.tone}`}>{label.zh}・{label.en}</span>;
}

function PolicyWarning() {
  return (
    <p className="fact-review-warning" role="note">
      <strong>{POLICY_WARNING_ZH}</strong>
      <br />
      <span lang="en">{POLICY_WARNING_EN}</span>
    </p>
  );
}

const errorText = (result: { error: string; detail?: string }) =>
  `${ERROR_MESSAGES[result.error] ?? ERROR_MESSAGES.unavailable}${result.detail ? `（${result.detail}）` : ""}`;

function Filters({ filters, onChange }: { filters: QueueFilters; onChange: (next: QueueFilters) => void }) {
  const hardFilter = filters.mode === "hard_filter";
  const set = (key: keyof QueueFilters, value: string) => onChange({ ...filters, [key]: value || undefined, offset: 0 });
  return (
    <div className="fact-review-filters">
      <label>
        隊列
        <select value={filters.mode ?? "default"} onChange={(e) => onChange(
          e.target.value === "hard_filter" ? { mode: "hard_filter", offset: 0 } : { mode: "default", review_status: "needs_review", offset: 0 })}>
          <option value="hard_filter">Hard Filter Review（硬性篩選，待覆核）</option>
          <option value="default">一般隊列</option>
        </select>
      </label>
      <label>
        狀態
        <select disabled={hardFilter} value={filters.review_status ?? "needs_review"} onChange={(e) => set("review_status", e.target.value)}>
          {(["needs_review", "approved", "rejected", "superseded"] as const).map((s) => (
            <option key={s} value={s}>{STATUS_LABELS[s].zh}</option>
          ))}
          <option value="all">全部</option>
        </select>
      </label>
      <label>
        用途
        <select disabled={hardFilter} value={filters.recommendation_use ?? ""} onChange={(e) => set("recommendation_use", e.target.value)}>
          <option value="">全部</option>
          {Object.entries(USE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label>
        信心度
        <select value={filters.confidence ?? ""} onChange={(e) => set("confidence", e.target.value)}>
          <option value="">全部</option>
          <option value="low">低</option>
          <option value="medium">中</option>
          <option value="high">高</option>
        </select>
      </label>
      <label>
        須條款確認
        <select value={filters.requires_policy_confirmation ?? ""} onChange={(e) => set("requires_policy_confirmation", e.target.value)}>
          <option value="">全部</option>
          <option value="true">是</option>
          <option value="false">否</option>
        </select>
      </label>
      {(["product_slug", "category", "fact_type"] as const).map((key) => (
        <label key={key}>
          {{ product_slug: "產品 slug", category: "類別", fact_type: "事實類型" }[key]}
          <input value={filters[key] ?? ""} onChange={(e) => set(key, e.target.value.trim())} spellCheck={false} />
        </label>
      ))}
    </div>
  );
}

function Correction({ detail, onDone }: { detail: FactDetail; onDone: (result: Result<FactDetail>) => void }) {
  const [value, setValue] = useState(formatJson(detail.fact.value_jsonb));
  const [conditions, setConditions] = useState(formatJson(detail.fact.conditions_jsonb));
  const [aspect, setAspect] = useState(detail.fact.fact_aspect ?? "");
  const [note, setNote] = useState("");
  const [approve, setApprove] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    const parsedValue = parseEditorJson(value, "value");
    const parsedConditions = parseEditorJson(conditions, "conditions");
    const parsedAspect = parseAspect(aspect);
    if (!parsedValue.ok) return setProblem(`數值：${parsedValue.message}`);
    if (!parsedConditions.ok) return setProblem(`條件：${parsedConditions.message}`);
    if (!parsedAspect.ok) return setProblem(parsedAspect.message);
    if (!note.trim()) return setProblem(ERROR_MESSAGES.note_required);
    setBusy(true);
    onDone(await correctFact(detail.fact.id, {
      note, value_jsonb: parsedValue.value, conditions_jsonb: parsedConditions.value, fact_aspect: parsedAspect.value, approve,
    }));
    setBusy(false);
  };
  return (
    <div className="fact-review-correction">
      <p className="fact-review-hint">更正不會修改原本的事實：會建立一項新的事實取代它，原本的事實標示為「已被取代」並保留。</p>
      <label>數值（value_jsonb）<textarea rows={8} value={value} onChange={(e) => setValue(e.target.value)} spellCheck={false} /></label>
      <label>條件（conditions_jsonb）<textarea rows={4} value={conditions} onChange={(e) => setConditions(e.target.value)} spellCheck={false} /></label>
      <label>面向（fact_aspect，可留空）<input value={aspect} onChange={(e) => setAspect(e.target.value)} spellCheck={false} /></label>
      <label>更正原因（必填）<textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></label>
      <div className="fact-review-check">
        <input id="review-correct-approve" type="checkbox" checked={approve} onChange={(e) => setApprove(e.target.checked)} />
        <label htmlFor="review-correct-approve">同時核准新的事實（不勾選則新事實為待覆核）</label>
      </div>
      {problem && <p className="fact-review-error" role="alert">{problem}</p>}
      <button type="button" className="btn-primary" disabled={busy} onClick={submit}>建立更正</button>
    </div>
  );
}

function Detail({ detail, onChanged }: { detail: FactDetail; onChanged: (result: Result<FactDetail>) => void }) {
  const [note, setNote] = useState("");
  const [correcting, setCorrecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { fact, metadata } = detail;
  const decide = async (action: "approve" | "reject") => {
    if (action === "reject" && !note.trim()) return setProblem(ERROR_MESSAGES.note_required);
    setBusy(true);
    setProblem(null);
    onChanged(action === "approve" ? await approveFact(fact.id, note) : await rejectFact(fact.id, note));
    setBusy(false);
  };
  return (
    <article className="fact-review-detail" aria-label="事實詳情">
      <header>
        <h2>{metadata.display_name_zh_hk ?? metadata.display_name_en ?? fact.fact_type} <code>{fact.fact_type}</code></h2>
        <StatusBadge status={fact.review_status} />
      </header>
      {metadata.policy_confirmation_pending && <PolicyWarning />}
      {metadata.contractual_gate === "contractual_conflict" && (
        <p className="fact-review-warning" role="alert">
          <strong>{CONFLICT_BLOCKER_ZH}</strong>
          <br />
          <span lang="en">{CONFLICT_BLOCKER_EN}</span>
        </p>
      )}
      <dl className="fact-review-fields">
        <dt>產品</dt><dd>{detail.product.name_zh_hk ?? detail.product.slug}（{detail.product.name_en ?? detail.product.slug}）</dd>
        <dt>版本</dt><dd>{detail.version.version_label ?? "未確定"}</dd>
        <dt>類別／面向</dt><dd>{fact.category}{fact.fact_aspect ? ` ／ ${fact.fact_aspect}` : ""}</dd>
        <dt>信心度</dt><dd>{CONFIDENCE_LABELS[fact.confidence]}（{fact.extraction_method}{fact.rule_scope ? `，${fact.rule_scope}` : ""}）</dd>
        <dt>來源權威</dt><dd>{AUTHORITY_LABELS[fact.source_authority] ?? fact.source_authority}</dd>
        <dt>推薦用途</dt><dd>{USE_LABELS[metadata.recommendation_use] ?? metadata.recommendation_use}（目前閘門：{metadata.recommendation_gate}）</dd>
        <dt>數值</dt><dd><pre>{formatJson(fact.value_jsonb)}</pre></dd>
        <dt>條件</dt><dd><pre>{formatJson(fact.conditions_jsonb)}</pre></dd>
        {fact.notes && (<><dt>抽取備註</dt><dd>{fact.notes}</dd></>)}
        {fact.reviewed_at && (<><dt>覆核</dt><dd>{fact.reviewed_by} ・ {fact.reviewed_at}{fact.review_note ? ` ・ ${fact.review_note}` : ""}</dd></>)}
      </dl>
      <section aria-label="證據">
        <h3>證據（{detail.evidence.length}）</h3>
        <p className="fact-review-contractual">
          <ContractualBadge state={contractualStateOf(detail)} />
          {" "}<small>{CONTRACTUAL_NOT_APPROVAL}</small>
        </p>
        {groupEvidence(detail.evidence).map((group) => (
          <div key={group.documentType}>
            <h4>{group.label}（{group.items.length}）</h4>
            <ol className="fact-review-evidence">
              {group.items.map((e, index) => (
                <li key={index}>
                  <p className="fact-review-evidence-source">
                    {e.document_title ? `${e.document_title}（${e.document_filename}）` : e.document_filename} ・ 第 {e.page_number} 頁
                    {e.source_section ? ` ・ ${e.source_section}` : ""}
                    {" ・ "}
                    <a href={`${e.official_url}#page=${e.page_number}`} target="_blank" rel="noreferrer noopener">官方 PDF</a>
                  </p>
                  <blockquote>{e.evidence_text}</blockquote>
                </li>
              ))}
            </ol>
          </div>
        ))}
      </section>
      {(detail.relations ?? []).length > 0 && (
        <section aria-label="條款關係">
          <h3>條款關係</h3>
          <ul>
            {(detail.relations ?? []).map((relation) => (
              <li key={relation.id}>
                {RELATION_LABELS[`${relation.relation_type}:${relation.direction}`] ?? relation.relation_type}：
                {relation.other_fact.id}（{AUTHORITY_LABELS[relation.other_fact.source_authority] ?? relation.other_fact.source_authority}・
                {STATUS_LABELS[relation.other_fact.review_status].zh}）<code>{formatJson(relation.other_fact.value_jsonb)}</code>
              </li>
            ))}
          </ul>
        </section>
      )}
      {(detail.history.authority_events ?? []).length > 0 && (
        <section aria-label="來源權威紀錄">
          <h3>來源權威紀錄</h3>
          <ul>
            {(detail.history.authority_events ?? []).map((event, index) => (
              <li key={index}>
                {event.created_at} ・ {AUTHORITY_EVENT_LABELS[event.event_type] ?? event.event_type} ・{" "}
                {AUTHORITY_LABELS[event.old_authority] ?? event.old_authority} → {AUTHORITY_LABELS[event.new_authority] ?? event.new_authority}
                {event.document_filename ? ` ・ ${event.document_filename}（${event.evidence_count} 段）` : ""}
                {` ・ ${event.actor_kind === "reviewer" ? event.actor_id : "系統"}`}
              </li>
            ))}
          </ul>
        </section>
      )}
      {(detail.history.supersedes || detail.history.superseded_by || detail.history.events.length > 0) && (
        <section aria-label="覆核紀錄">
          <h3>覆核紀錄</h3>
          {detail.history.supersedes && <p>取代：{detail.history.supersedes.id}（{STATUS_LABELS[detail.history.supersedes.review_status].zh}）</p>}
          {detail.history.superseded_by && <p>被取代：{detail.history.superseded_by.id}（{STATUS_LABELS[detail.history.superseded_by.review_status].zh}）</p>}
          <ul>
            {detail.history.events.map((event, index) => (
              <li key={index}>{event.created_at} ・ {event.action} ・ {event.reviewer_id}{event.note ? ` ・ ${event.note}` : ""}</li>
            ))}
          </ul>
        </section>
      )}
      <section className="fact-review-actions" aria-label="覆核決定">
        <label>備註（駁回時必填）<textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        {problem && <p className="fact-review-error" role="alert">{problem}</p>}
        <div className="fact-review-buttons">
          <button type="button" className="btn-primary" disabled={busy || !canApproveOrReject(fact.review_status)} onClick={() => decide("approve")}>核准</button>
          <button type="button" disabled={busy || !canApproveOrReject(fact.review_status)} onClick={() => decide("reject")}>駁回</button>
          <button type="button" disabled={busy || !canCorrect(fact.review_status)} onClick={() => setCorrecting((open) => !open)}>
            {correcting ? "取消更正" : "更正"}
          </button>
        </div>
        {correcting && <Correction detail={detail} onDone={(result) => { if (result.ok) setCorrecting(false); onChanged(result); }} />}
      </section>
    </article>
  );
}

export function ReviewPage() {
  const [filters, setFilters] = useState<QueueFilters>({ mode: "hard_filter", offset: 0 });
  const [queue, setQueue] = useState<Queue | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<FactDetail | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const loadQueue = useCallback(async () => {
    const result = await fetchQueue({ ...filters, limit: PAGE });
    if (result.ok) setQueue(result.result);
    else setMessage(errorText(result));
  }, [filters]);
  useEffect(() => void loadQueue(), [loadQueue]);
  useEffect(() => {
    if (!selected) return setDetail(null);
    void fetchDetail(selected).then((result) => (result.ok ? setDetail(result.result) : setMessage(errorText(result))));
  }, [selected]);

  const onChanged = (result: Result<FactDetail>) => {
    if (!result.ok) return setMessage(errorText(result));
    setMessage(`已記錄：${STATUS_LABELS[result.result.fact.review_status].zh}`);
    setSelected(result.result.fact.id);
    setDetail(result.result);
    void loadQueue();
  };
  const offset = filters.offset ?? 0;

  return (
    <main className="fact-review-page">
      <header className="fact-review-header">
        <h1>Product Facts 人工覆核（內部）</h1>
        <p className="fact-review-hint">{REVIEW_SCOPE_NOTE}</p>
        <a href="#/">返回顧問介面</a>
      </header>
      <Filters filters={filters} onChange={setFilters} />
      {message && <p className="fact-review-message" role="status">{message}</p>}
      <div className="fact-review-layout">
        <section aria-label="覆核隊列" className="fact-review-queue">
          <p>共 {queue?.total ?? 0} 項{queue && queue.total > PAGE ? `，顯示 ${offset + 1}–${Math.min(offset + PAGE, queue.total)}` : ""}</p>
          <ol>
            {queue?.items.map((item) => (
              <li key={item.id}>
                <button type="button" className={item.id === selected ? "fact-review-item selected" : "fact-review-item"} onClick={() => setSelected(item.id)}>
                  <span>{item.product_name_zh_hk ?? item.product_slug}</span>
                  <span><code>{item.fact_type}</code>{item.fact_aspect ? ` ／ ${item.fact_aspect}` : ""}</span>
                  <span className="badge-group">
                    <StatusBadge status={item.review_status} />
                    {item.recommendation_use === "hard_filter" && <span className="badge badge-ok">硬性篩選</span>}
                    <span className="badge">信心度 {CONFIDENCE_LABELS[item.confidence]}</span>
                    {item.policy_confirmation_pending && <span className="badge badge-stale">須條款確認</span>}
                  </span>
                </button>
              </li>
            ))}
          </ol>
          <div className="fact-review-buttons">
            <button type="button" disabled={offset === 0} onClick={() => setFilters({ ...filters, offset: Math.max(0, offset - PAGE) })}>上一頁</button>
            <button type="button" disabled={!queue || offset + PAGE >= queue.total} onClick={() => setFilters({ ...filters, offset: offset + PAGE })}>下一頁</button>
          </div>
        </section>
        {detail ? <Detail key={`${detail.fact.id}-${detail.fact.review_status}`} detail={detail} onChanged={onChanged} /> : <p className="fact-review-hint">請在左方選擇一項事實。</p>}
      </div>
    </main>
  );
}
