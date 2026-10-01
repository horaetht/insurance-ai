import type { Client, Direction } from "../domain/client";
import { verifiedProductCount } from "../domain/cases";
import { DraftBadge, StaleNotice } from "./DraftBadge";

export function Comparison({ client, stale }: { client: Client; stale: boolean }) {
  const analysis = client.draft_analysis;
  return (
    <div className="stack">
      <section className="card empty-state" aria-live="polite">
        <div className="empty-icon" aria-hidden="true">
          <svg viewBox="0 0 48 48" width="48" height="48">
            <rect x="8" y="10" width="32" height="28" rx="4" fill="none" stroke="currentColor" strokeWidth="2.5" />
            <path d="M8 18h32M16 26h10M16 31h6" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
          </svg>
        </div>
        <h2>暫無已核對的產品資料</h2>
        <p>
          已核對產品：<strong>{verifiedProductCount}</strong> 款。產品資料需有文件版本、頁碼及人工核對（見 #2），
          完成前不會顯示任何產品、保費、回報或推薦。
        </p>
        <p className="muted">保費只以正式報價為準；未有報價時顯示「待正式報價」。</p>
      </section>

      <section className="card card-draft">
        <div className="card-title-row">
          <h2>方向參考</h2>
          <DraftBadge analysis={analysis} stale={stale} />
        </div>
        <p className="card-note">只列產品類別，並非推薦或候選產品。</p>
        <StaleNotice stale={stale} />
        <div className="split">
          <DirectionList title="可考慮的類別" items={analysis.candidate_directions} empty="草稿未提出可考慮的類別。" tone="ok" />
          <DirectionList title="不宜考慮" items={analysis.not_suitable_directions} empty="草稿未列出不宜考慮的方向。" tone="warn" />
        </div>
      </section>
    </div>
  );
}

function DirectionList({ title, items, empty, tone }: { title: string; items: Direction[]; empty: string; tone: "ok" | "warn" }) {
  return (
    <div>
      <h3>{title}</h3>
      {items.length === 0 ? (
        <p className="muted">{empty}</p>
      ) : (
        <ul className="direction-list">
          {items.map((item) => (
            <li key={item.direction} className={`direction direction-${tone}`}>
              <strong>{item.direction}</strong>
              <span>{item.reason}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
