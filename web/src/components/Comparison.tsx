import { type AgeReadiness, type ClientProfile, ageReadiness } from "../domain/client";
import { type CatalogProduct, type CatalogSnapshot, type Citation, type ProductStatus, EXCLUSION_LABELS, isRecommendable, productName } from "../domain/catalog";
import type { Check, CheckOutcome, FactRef, MatchStatus, ProductMatch } from "../domain/matching";
import {
  type CandidateRecommendation, type Group, type NeedItem, type NeedKind, type Reason, type RecommendationOutcome, type Tier, RULES,
} from "../domain/recommendation";
import { RECOMMENDATION_FAILURE_MESSAGES } from "../api/recommendation";
import type { RecommendationControl } from "./useRecommendation";

const PRODUCT_STATUS_LABELS: Record<ProductStatus, string> = {
  draft: "在售狀態未確認",
  active: "在售（已確認）",
  possibly_discontinued: "可能已停售",
  discontinued: "已停售",
};

const MATCH_LABELS: Record<MatchStatus, string> = {
  eligible: "初步條件符合",
  needs_confirmation: "需確認",
  ineligible: "不符合",
};

export const GROUP_LABELS: Record<Group, string> = {
  discuss: "可優先討論：已檢查的配對條件全部符合",
  confirm_first: "需確認：先補資料或確認後再討論，不可視為符合",
};

const OUTCOME_LABELS: Record<CheckOutcome, string> = {
  pass: "符合",
  fail: "不符合",
  unknown: "資料不足",
  partial: "需確認",
  conflict: "資料衝突",
  missing: "未有已核准資料",
  manual: "需人工確認",
  pending: "待核驗",
};

export const DOCUMENT_LABELS: Record<string, string> = {
  product_brochure: "產品冊子",
  policy_provisions: "保單條款",
  premium_table: "保費表",
  supplementary_leaflet: "補充單張",
  regulatory_document: "監管文件",
};

const NEED_KIND_LABELS: Record<NeedKind, string> = {
  stated_goal: "客戶目標",
  derived_direction: "推導方向（非客戶目標）",
  observation: "觀察",
  funding_prompt: "資金安排提示",
  follow_up: "需補問",
};

const NEED_AREAS: { area: NeedItem["area"]; label: string }[] = [
  { area: "goals", label: "客戶目標（按記錄次序）" },
  { area: "family", label: "家庭責任" },
  { area: "finances", label: "財務安排" },
  { area: "coverage", label: "現有保障" },
  { area: "risk", label: "風險意願及損失承受能力" },
  { area: "liquidity", label: "動用資金的時間" },
  { area: "health", label: "健康" },
];

// Why preliminary matching waits (#5): it needs the insured's age nearest birthday, typed or confirmed by the adviser.
const AGE_GATE: Record<Exclude<AgeReadiness, "ready">, { text: string; action: string }> = {
  age_missing: { text: "未填寫受保人投保年齡（最接近生日），未能進行初步配對。", action: "前往填寫投保年齡" },
  age_unconfirmed: {
    text: "投保年齡未確認為最接近生日計算（例如由 AI 描述套用），確認前不會進行初步配對。",
    action: "前往確認投保年齡",
  },
};

interface Props {
  client: ClientProfile;
  recommendation: RecommendationControl;
  onEditAge: () => void;
}

// Adviser preview of the server-built recommendation (#81). The profile goes to POST /api/recommendation; the server
// loads the catalogue, runs matching and builds the reasons. This screen shows the needs, the order and why, every
// source with its version and verification, the trade-offs and what is still to confirm, and holds the one action that
// lets products reach the client screen. Errors are shown as they are: there is no demo or fallback result.
export function Comparison({ client, recommendation, onEditAge }: Props) {
  const { state, stale, refresh, confirmed, confirm, revoke, checking } = recommendation;
  const reply = state.kind === "ready" ? state.reply : null;
  const outcome = reply?.outcome ?? null;
  // A missing age is shown from the screen's own profile as soon as it is cleared, before any new reply.
  const readiness = ageReadiness(client);
  const ageGate = outcome?.kind === "age_not_ready" ? AGE_GATE[outcome.readiness] : outcome?.kind === "results" && readiness !== "ready" ? AGE_GATE[readiness] : null;
  const showResults = outcome?.kind === "results" && !ageGate;

  return (
    <div className="stack">
      <section className="card">
        <div className="card-title-row">
          <h2>候選產品（初步配對）及推薦理由</h2>
          <button type="button" className="btn-secondary" onClick={() => void refresh()} disabled={state.kind === "loading"}>
            {state.kind === "loading" ? "產生中…" : "重新產生推薦"}
          </button>
        </div>
        <p className="card-note">
          客戶資料送往伺服器，由伺服器讀取產品目錄、按固定規則配對及整理理由；資料不會儲存，瀏覽器不能指定產品資料或配對結果。{""}
          只使用已發佈產品版本中可用的產品事實：經人工覆核或按機器核驗政策核驗，而且有保險公司官方文件的頁碼及原文；每項來源都標示是人工覆核還是機器核驗。{""}
          機器核驗不是經理批准，亦不是適合性確認。未知、未核驗或有衝突的條件不會當作符合。{""}
          「初步條件符合」只表示已檢查的配對條件沒有不符或未知，不代表適合購買或核保通過。未經正式報價，保費及負擔能力尚未評估；不顯示保費、回報或評分。
        </p>
        <div role="status" aria-live="polite">
          {state.kind === "loading" && <p className="muted">正在讀取產品目錄及產生推薦…</p>}
          {state.kind === "error" && <p className="field-error">{RECOMMENDATION_FAILURE_MESSAGES[state.error]}</p>}
          {stale && state.kind !== "loading" && (
            <p className="flag flag-warn stale-result">客戶資料已更改，以下結果已失效，不能確認或向客戶展示。請重新產生推薦。</p>
          )}
        </div>
        {ageGate && (
          <div className="flag flag-warn age-gate" role="note">
            <p>{ageGate.text}</p>
            <button type="button" className="btn-secondary" onClick={onEditAge}>
              {ageGate.action}
            </button>
          </div>
        )}
        {outcome?.kind === "empty_catalog" && <p className="flag flag-warn">產品目錄沒有任何產品，未能配對。</p>}
        {outcome?.kind === "no_recommendable_products" && (
          <div className="empty-state compact-empty">
            <h3>目前沒有可用於配對的產品</h3>
            <p>
              目錄內的產品全部未符合使用條件（見下方「目錄覆蓋」各產品的原因），所以不會列出任何候選產品。須確認在售狀態、產品版本已發佈（人工覆核或按機器核驗政策），{""}
              而且投保年齡等關鍵條件經人工覆核或機器核驗並有可用的官方來源後，才會出現配對結果。
            </p>
          </div>
        )}
        {showResults && outcome?.kind === "results" && <Results outcome={outcome} />}
      </section>

      {outcome && <NeedsCard outcome={outcome} />}

      {showResults && outcome?.kind === "results" && reply && (
        <ConfirmCard
          fingerprint={reply.fingerprint}
          hasCandidates={outcome.recommendation.candidates.some((c) => c.lead_goal !== null)}
          stale={stale}
          confirmed={confirmed}
          onConfirm={() => void confirm()}
          checking={checking === "confirm"}
          busy={checking !== null}
          onRevoke={revoke}
        />
      )}

      {reply && <CatalogCoverage snapshot={reply.snapshot} />}
    </div>
  );
}

function Results({ outcome }: { outcome: Extract<RecommendationOutcome, { kind: "results" }> }) {
  const { matching, recommendation } = outcome;
  const byId = new Map(recommendation.candidates.map((c) => [c.product_id, c]));
  const matchById = new Map(matching.candidates.map((m) => [m.product.product_id, m]));
  return (
    <div className="stack">
      {recommendation.tiers.length === 0 ? (
        <p className="flag flag-warn">沒有符合已記錄目標及已覆核條件的候選產品。不會放寬條件。</p>
      ) : (
        // Kept apart so a product that still needs confirmation is never read as meeting the conditions.
        (["discuss", "confirm_first"] as const).map((group) => {
          const tiers = recommendation.tiers.filter((t) => t.group === group);
          const count = tiers.reduce((n, t) => n + t.product_ids.length, 0);
          return count === 0 ? null : (
            <section key={group} className="stack" aria-label={GROUP_LABELS[group]}>
              <h3>
                {GROUP_LABELS[group]}（{count}）
              </h3>
              {tiers.map((tier) => (
                <TierBlock key={tier.position} tier={tier} candidates={tier.product_ids.map((id) => byId.get(id)!)} matches={matchById} />
              ))}
            </section>
          );
        })
      )}
      {matching.ineligible.length > 0 && (
        <details className="match-group">
          <summary>不符合已覆核條件（{matching.ineligible.length}）</summary>
          {matching.ineligible.map((match) => (
            <MatchCard key={match.product.product_id} match={match} />
          ))}
        </details>
      )}
      {matching.not_relevant.length > 0 && <p className="muted">與已記錄目標無關：{matching.not_relevant.map((m) => m.name).join("、")}</p>}
      <div>
        <h4>排序依據及限制</h4>
        <ul className="bullets">
          {recommendation.limitations.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function TierBlock({ tier, candidates, matches }: { tier: Tier; candidates: CandidateRecommendation[]; matches: Map<string, ProductMatch> }) {
  return (
    <section className="tier" aria-label={`排序第 ${tier.position} 組`}>
      <p className="tier-head">
        <span className="tier-position">第 {tier.position} 組{tier.tied ? "・並列" : ""}</span>
        {tier.reason.adviser_text}
      </p>
      {candidates.map((candidate) => (
        <RecommendationCard key={candidate.product_id} candidate={candidate} match={matches.get(candidate.product_id)!} />
      ))}
    </section>
  );
}

function RecommendationCard({ candidate, match }: { candidate: CandidateRecommendation; match: ProductMatch }) {
  return (
    <article className={`match-card match-${match.status}`} aria-label={candidate.name}>
      <MatchHead match={match} />
      <IntroSection intro={candidate.introduction} />
      <ReasonSection title="為何與客戶需要相關" reasons={candidate.relevance} empty="未能從客戶目標說明相關性（未記錄目標，或產品類別未能對應）。" />
      <ReasonSection title="取捨" reasons={candidate.tradeoffs} empty="未有可引用的取捨資料；不代表沒有取捨。" />
      <ReasonSection title="待確認事項" reasons={candidate.open_items} />
      <details>
        <summary>配對核對詳情（{match.checks.length} 項）及產品資料</summary>
        <MatchBody match={match} />
      </details>
    </article>
  );
}

// What the client screen will show as the product introduction (#83), with every source, and the features left out.
function IntroSection({ intro }: { intro: CandidateRecommendation["introduction"] }) {
  const items = [...intro.positioning.map((i) => ({ ...i, kind: "定位" })), ...intro.features.map((i) => ({ ...i, kind: "特色" }))];
  return (
    <>
      <h4>產品介紹（客戶畫面會顯示；只用可用事實）</h4>
      {items.length === 0 ? (
        <p className="muted">沒有可用的定位或特色事實；客戶畫面只顯示類別相關。</p>
      ) : (
        <ul className="check-list reason-list">
          {items.map((item) => (
            <li key={item.id} className="reason">
              <p>
                <span className="badge badge-muted">{item.kind}</span> {item.client_text}
              </p>
              {item.facts.map((fact) => (
                <div key={fact.fact_id}>
                  <p className="reason-meta muted">
                    {fact.label}・fact {fact.fact_id}
                  </p>
                  <Citations fact={fact} />
                </div>
              ))}
            </li>
          ))}
        </ul>
      )}
      {intro.omitted.length > 0 && (
        <div className="intro-omitted">
          <p className="muted">未展示的特色（必要條件不完整，不會向客戶顯示）：</p>
          <ul className="bullets">
            {intro.omitted.map((o) => (
              <li key={o.fact_type}>
                {o.reason}（{o.facts.map((f) => f.fact_id).join("、")}）
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

function ReasonSection({ title, reasons, empty }: { title: string; reasons: Reason[]; empty?: string }) {
  return (
    <>
      <h4>{title}</h4>
      {reasons.length === 0 ? (
        <p className="muted">{empty}</p>
      ) : (
        <ul className="check-list reason-list">
          {reasons.map((reason) => (
            <ReasonItem key={reason.id} reason={reason} />
          ))}
        </ul>
      )}
    </>
  );
}

function ReasonItem({ reason }: { reason: Reason }) {
  const inputs = reason.client_inputs.filter((i, index, all) => all.findIndex((j) => j.field === i.field) === index);
  return (
    <li className="reason">
      <p>{reason.adviser_text}</p>
      <p className="reason-meta muted">
        規則：{RULES[reason.rule]}（{reason.rule}）
        {inputs.length > 0 && <>・依據：{inputs.map((i) => `${i.label}＝${i.value ?? "未知"}`).join("；")}</>}
      </p>
      {reason.facts.map((fact) => (
        <div key={fact.fact_id}>
          <p>
            <strong>{fact.label}</strong>
          </p>
          {fact.detail && <p className="fact-detail">{fact.detail}</p>}
          <Citations fact={fact} />
        </div>
      ))}
    </li>
  );
}

function NeedsCard({ outcome }: { outcome: RecommendationOutcome }) {
  const { needs } = outcome;
  return (
    <section className="card" aria-label="需求重點">
      <h2>需求重點</h2>
      <p className="card-note">
        只根據已輸入的資料整理；未知不會當作 0、沒有或通過。不計算保額、保障缺口或負擔能力，不設收入比例或備用金門檻。客戶提出的目標與由資料推導的方向分開標示，推導方向不會加入或取代客戶目標。
      </p>
      <div className="needs-grid">
        {NEED_AREAS.map(({ area, label }) => {
          const items = needs.items.filter((i) => i.area === area);
          return items.length === 0 ? null : (
            <div key={area} className="needs-area">
              <h3>{label}</h3>
              <ul className="flag-list">
                {items.map((item) => (
                  <li key={item.id} className={`flag ${item.kind === "follow_up" || item.kind === "funding_prompt" ? "flag-warn" : ""} need-${item.kind}`}>
                    <span className="badge badge-muted">{NEED_KIND_LABELS[item.kind]}</span> {item.adviser_text}
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
    </section>
  );
}

interface ConfirmProps {
  fingerprint: string;
  hasCandidates: boolean;
  stale: boolean;
  confirmed: boolean;
  checking: boolean;
  busy: boolean;
  onConfirm: () => void;
  onRevoke: () => void;
}

function ConfirmCard(props: ConfirmProps) {
  const { fingerprint, hasCandidates, stale, confirmed, checking, busy, onConfirm, onRevoke } = props;
  return (
    <section className="card confirm-card" aria-label="確認客戶展示">
      <h2>確認客戶展示</h2>
      <p className="card-note">
        確認後，「客戶展示」會以淺白文字顯示上述需求、討論方向、候選產品的理由、取捨及待確認事項（不顯示核驗細節、SHA-256 或規則識別）。{""}
        這是顧問確認展示，不是經理覆核，亦不是最終建議。確認綁定整份結果（客戶資料、目錄快照的產品版本及來源、推薦內容；結果指紋 {fingerprint.slice(0, 12)}…）。{""}
        按確認時會先重新讀取目錄核對：結果相同才會確認；結果已改變時會顯示新結果，需要重新檢查。開啟客戶展示前會再核對一次。{""}
        兩次核對之間不會自動偵測目錄變更；修改客戶資料或重新產生推薦，確認即時失效。已開啟的客戶展示是開啟時核對過的結果。
      </p>
      {!hasCandidates ? (
        <p className="muted">沒有與客戶目標相關的候選產品，客戶展示不會顯示產品。</p>
      ) : confirmed ? (
        <div className="confirm-state" role="status">
          <p>
            <span className="badge badge-ok">顧問已確認展示</span> 客戶展示會包括產品方向（未經經理覆核）。
          </p>
          <button type="button" className="btn-secondary" onClick={onRevoke} disabled={busy}>
            撤回確認
          </button>
        </div>
      ) : (
        <button type="button" className="btn-primary" onClick={onConfirm} disabled={stale || busy} aria-busy={checking}>
          {checking ? "正在重新核對…" : "我已檢查以上內容，確認可展示給客戶"}
        </button>
      )}
    </section>
  );
}

function MatchHead({ match }: { match: ProductMatch }) {
  const { product } = match;
  return (
    <header className="match-head">
      <div>
        <h3>{match.name}</h3>
        <p className="muted">
          {product.name_en && product.name_zh_hk ? `${product.name_en}・` : ""}版本 {product.version?.version_label ?? "未知"}
          {product.version?.publish_basis === "machine_verification" ? "（依機器核驗政策發佈）" : product.version?.publish_basis === "human_review" ? "（人工覆核發佈）" : ""}
          {product.official_product_url && (
            <>
              ・
              <a href={product.official_product_url} target="_blank" rel="noreferrer noopener">
                官方產品頁
              </a>
            </>
          )}
        </p>
      </div>
      <span className={`badge badge-match-${match.status}`}>{MATCH_LABELS[match.status]}</span>
    </header>
  );
}

function MatchCard({ match }: { match: ProductMatch }) {
  return (
    <article className={`match-card match-${match.status}`} aria-label={match.name}>
      <MatchHead match={match} />
      <MatchBody match={match} />
    </article>
  );
}

function MatchBody({ match }: { match: ProductMatch }) {
  return (
    <>
      <ul className="check-list">
        {match.checks.map((check) => (
          <CheckItem key={check.id} check={check} />
        ))}
      </ul>

      {match.follow_ups.length > 0 && (
        <>
          <h4>需要補問</h4>
          <ul className="tag-list">
            {match.follow_ups.map((item) => (
              <li key={item} className="tag tag-warn">
                {item}
              </li>
            ))}
          </ul>
        </>
      )}

      <h4>限制</h4>
      <ul className="bullets">
        {match.limitations.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>

      {match.reference_facts.length > 0 && (
        <details>
          <summary>產品資料（已核驗，只供參考，不用作篩選）（{match.reference_facts.length}）</summary>
          <ul className="check-list">
            {match.reference_facts.map((fact) => (
              <li key={fact.fact_id}>
                <strong>{fact.label}</strong>
                {fact.detail && <p className="fact-detail">{fact.detail}</p>}
                <Citations fact={fact} />
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

function CheckItem({ check }: { check: Check }) {
  return (
    <li className={`check check-${check.outcome}`}>
      <div className="check-head">
        <strong>{check.label}</strong>
        <span className="check-outcome">{OUTCOME_LABELS[check.outcome]}</span>
      </div>
      <p>{check.detail}</p>
      {check.facts.map((fact) => (
        <div key={fact.fact_id}>
          {/* A fact cited on a check of another name (e.g. a liquidity fact on 資金流動性) is named; entry age etc. are not repeated. */}
          {fact.label !== check.label && <p><strong>{fact.label}</strong></p>}
          {fact.detail && <p className="fact-detail">{fact.detail}</p>}
          <Citations fact={fact} />
        </div>
      ))}
    </li>
  );
}

// Human review and machine verification are different things and are always labelled as such (#73).
const basisLabel = (fact: FactRef) =>
  fact.basis === "human_review"
    ? "核驗：人工覆核"
    : `核驗：機器核驗（政策 ${fact.verification?.policy_version}，核驗程式 ${fact.verification?.verifier_version}）`;

function Citations({ fact }: { fact: FactRef }) {
  return (
    <ul className="citation-list" aria-label={`${fact.label} 的來源`}>
      <li className="citation-basis muted">{basisLabel(fact)}</li>
      {fact.citations.map((citation) => (
        <CitationItem key={`${citation.document_id}-${citation.page_number}-${citation.evidence_text}`} citation={citation} />
      ))}
    </ul>
  );
}

function CitationItem({ citation }: { citation: Citation }) {
  return (
    <li className="citation">
      <blockquote>{citation.evidence_text}</blockquote>
      <span className="muted">
        <a href={citation.source_url} target="_blank" rel="noreferrer noopener">
          {DOCUMENT_LABELS[citation.document_type] ?? "官方文件"}
        </a>
        ・第 {citation.page_number} 頁{citation.source_section ? `・${citation.source_section}` : ""}・SHA-256 {citation.sha256.slice(0, 12)}…
      </span>
    </li>
  );
}

// Coverage of the catalogue, straight from the database counts: nothing here is a fixed statement.
function CatalogCoverage({ snapshot }: { snapshot: CatalogSnapshot }) {
  const usable = snapshot.products.filter(isRecommendable).length;
  return (
    <section className="card">
      <h2>目錄覆蓋</h2>
      <p className="card-note">
        目錄共 {snapshot.products.length} 款產品，可用於配對 {usable} 款。有文件不等於可以推薦：產品須確認在售、版本已發佈，{""}
        而且事實經人工覆核或機器核驗，並有可用的官方來源。讀取時間：{new Date(snapshot.generated_at).toLocaleString("zh-HK")}。
      </p>
      <div className="table-scroll">
        <table className="coverage-table">
          <thead>
            <tr>
              <th scope="col">產品</th>
              <th scope="col">狀態</th>
              <th scope="col">人工／機器核驗／全部事實</th>
              <th scope="col">未可用的硬性條件</th>
              <th scope="col">未能使用的原因</th>
            </tr>
          </thead>
          <tbody>
            {snapshot.products.map((product) => (
              <CoverageRow key={product.product_id} product={product} />
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function CoverageRow({ product }: { product: CatalogProduct }) {
  const counts = product.fact_counts;
  return (
    <tr>
      <th scope="row">{productName(product)}</th>
      <td>{PRODUCT_STATUS_LABELS[product.status]}</td>
      <td>
        {counts.approved}／{counts.machine_verified}／{counts.total}
      </td>
      <td>{product.exclusions.length > 0 ? "—" : product.open_conditions.reduce((sum, c) => sum + c.count, 0)}</td>
      <td>{product.exclusions.length === 0 ? "可用於配對" : product.exclusions.map((e) => EXCLUSION_LABELS[e]).join("；")}</td>
    </tr>
  );
}
