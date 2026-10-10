import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type AgeReadiness, type ClientProfile, ageReadiness } from "../domain/client";
import {
  type CatalogProduct, type CatalogSnapshot, type Citation, type ProductStatus, EXCLUSION_LABELS, isRecommendable, productName,
} from "../domain/catalog";
import { type Check, type CheckOutcome, type FactRef, type MatchStatus, type ProductMatch, matchCatalog } from "../domain/matching";
import { CATALOG_FAILURE_MESSAGES, requestProductCatalog, type CatalogFailure } from "../api/productCatalog";
import { useAuth } from "../auth/AuthProvider";

type Load = { kind: "idle" } | { kind: "loading" } | { kind: "error"; error: CatalogFailure } | { kind: "ready"; snapshot: CatalogSnapshot };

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

const CANDIDATE_GROUPS = {
  eligible: "初步條件符合：已檢查的條件全部符合",
  needs_confirmation: "需確認：有條件未能確認，不可視為符合",
} as const;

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

const DOCUMENT_LABELS: Record<string, string> = {
  product_brochure: "產品冊子",
  policy_provisions: "保單條款",
  premium_table: "保費表",
  supplementary_leaflet: "補充單張",
  regulatory_document: "監管文件",
};

// Why preliminary matching waits (#5): it needs the insured's age nearest birthday, typed or confirmed by the adviser.
const AGE_GATE: Record<Exclude<AgeReadiness, "ready">, { text: string; action: string }> = {
  age_missing: { text: "未填寫受保人投保年齡（最接近生日），未能進行初步配對。", action: "前往填寫投保年齡" },
  age_unconfirmed: {
    text: "投保年齡未確認為最接近生日計算（例如由 AI 描述套用），確認前不會進行初步配對。",
    action: "前往確認投保年齡",
  },
};

// Candidate products from the reviewed catalogue only. The catalogue is read once the tab is first opened; matching
// then runs in the browser on every edit, and only once the age is ready, so a result never outlives the data it was
// built from. Errors are shown as they are: there is no demo or fallback result.
export function Comparison({ client, active, onEditAge }: { client: ClientProfile; active: boolean; onEditAge: () => void }) {
  const auth = useAuth();
  const [load, setLoad] = useState<Load>({ kind: "idle" });
  const request = useRef<AbortController | null>(null);

  const fetchCatalog = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoad({ kind: "loading" });
    try {
      const response = await requestProductCatalog(auth.authorizedFetch, controller.signal);
      if (!controller.signal.aborted) setLoad(response.ok ? { kind: "ready", snapshot: response.snapshot } : { kind: "error", error: response.error });
    } catch {
      if (!controller.signal.aborted) setLoad({ kind: "error", error: "unavailable" });
    }
  }, [auth.authorizedFetch]);

  useEffect(() => {
    if (active && load.kind === "idle") void fetchCatalog();
  }, [active, load.kind, fetchCatalog]);
  useEffect(() => () => request.current?.abort(), []);

  const snapshot = load.kind === "ready" ? load.snapshot : null;
  const readiness = ageReadiness(client);
  // An empty catalogue or one with nothing usable is reported whatever the age; product checks wait for the age.
  const matchable = snapshot ? snapshot.products.some(isRecommendable) : false;
  const result = useMemo(
    () => (snapshot && (readiness === "ready" || !matchable) ? matchCatalog(snapshot, client) : null),
    [snapshot, client, readiness, matchable],
  );
  const gate = snapshot && matchable && readiness !== "ready" ? AGE_GATE[readiness] : null;

  return (
    <div className="stack">
      <section className="card">
        <div className="card-title-row">
          <h2>候選產品（初步配對）</h2>
          <button type="button" className="btn-secondary" onClick={() => void fetchCatalog()} disabled={load.kind === "loading"}>
            {load.kind === "loading" ? "讀取中…" : "重新讀取目錄"}
          </button>
        </div>
        <p className="card-note">
          只使用已發佈產品版本中可用的產品事實：經人工覆核或按機器核驗政策核驗，而且有保險公司官方文件的頁碼及原文；每項來源都標示是人工覆核還是機器核驗。{""}
          機器核驗不是經理批准，亦不是適合性確認。未知、未核驗或有衝突的條件不會當作符合。{""}
          「初步條件符合」只表示已檢查的配對條件沒有不符或未知，不代表適合購買或核保通過。未經正式報價，保費及負擔能力尚未評估；不顯示保費、回報或評分。{""}
          需求分析與產品配對分開：需求整理完成，不代表已有合適產品。
        </p>
        <div role="status" aria-live="polite">
          {load.kind === "loading" && <p className="muted">正在讀取產品目錄…</p>}
          {load.kind === "error" && <p className="field-error">{CATALOG_FAILURE_MESSAGES[load.error]}</p>}
        </div>
        {gate && (
          <div className="flag flag-warn age-gate" role="note">
            <p>{gate.text}</p>
            <button type="button" className="btn-secondary" onClick={onEditAge}>
              {gate.action}
            </button>
          </div>
        )}
        {result?.kind === "empty_catalog" && <p className="flag flag-warn">產品目錄沒有任何產品，未能配對。</p>}
        {result?.kind === "no_recommendable_products" && (
          <div className="empty-state compact-empty">
            <h3>目前沒有可用於配對的產品</h3>
            <p>
              目錄內的產品全部未符合使用條件（見下方「目錄覆蓋」各產品的原因），所以不會列出任何候選產品。須確認在售狀態、產品版本已發佈（人工覆核或按機器核驗政策），{""}
              而且投保年齡等關鍵條件經人工覆核或機器核驗並有可用的官方來源後，才會出現配對結果。
            </p>
          </div>
        )}
        {result?.kind === "results" && (
          <div className="stack">
            {result.candidates.length === 0 ? (
              <p className="flag flag-warn">沒有符合已記錄目標及已覆核條件的候選產品。不會放寬條件。</p>
            ) : (
              // Kept apart so a product that still needs confirmation is never read as meeting the conditions.
              (["eligible", "needs_confirmation"] as const).map((status) => {
                const group = result.candidates.filter((m) => m.status === status);
                return group.length === 0 ? null : (
                  <section key={status} className="stack" aria-label={CANDIDATE_GROUPS[status]}>
                    <h3>
                      {CANDIDATE_GROUPS[status]}（{group.length}）
                    </h3>
                    {group.map((match) => (
                      <MatchCard key={match.product.product_id} match={match} />
                    ))}
                  </section>
                );
              })
            )}
            {result.ineligible.length > 0 && (
              <details className="match-group">
                <summary>不符合已覆核條件（{result.ineligible.length}）</summary>
                {result.ineligible.map((match) => (
                  <MatchCard key={match.product.product_id} match={match} />
                ))}
              </details>
            )}
            {result.not_relevant.length > 0 && (
              <p className="muted">與已記錄目標無關：{result.not_relevant.map((m) => m.name).join("、")}</p>
            )}
          </div>
        )}
      </section>

      {snapshot && <CatalogCoverage snapshot={snapshot} />}
    </div>
  );
}

function MatchCard({ match }: { match: ProductMatch }) {
  const { product } = match;
  return (
    <article className={`match-card match-${match.status}`} aria-label={match.name}>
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
    </article>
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
