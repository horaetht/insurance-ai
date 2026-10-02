import type { Client } from "../domain/client";
import { SEX_LABELS, coverageLabel, emergencyMonths, formatMoney, missingFields, monthlyBudget, monthlySurplus, needsFlags } from "../domain/client";
import { DraftBadge, StaleNotice } from "./DraftBadge";

export function NeedsSummary({ client, stale, invalidFields }: { client: Client; stale: boolean; invalidFields: string[] }) {
  const missing = missingFields(client);
  const flags = needsFlags(client);
  const months = emergencyMonths(client);
  const analysis = client.draft_analysis;

  return (
    <div className="stack">
      <section className="card">
        <h2>收支概況</h2>
        <p className="card-note">性別：{client.sex === null ? "未知" : SEX_LABELS[client.sex]}・現有保障：{coverageLabel(client)}</p>
        <p className="card-note">只根據客戶提供的數字計算，未知項目不會當作 0。</p>
        {invalidFields.length > 0 && (
          <p className="field-error" role="alert">
            {invalidFields.join("、")}的輸入無效，以下計算仍使用該欄上次的有效記錄。
          </p>
        )}
        <dl className="metrics">
          <Metric label="每月盈餘" value={formatMoney(monthlySurplus(client), client.currency, "月")} />
          <Metric label="保費預算（按月）" value={formatMoney(monthlyBudget(client), client.currency, "月")} />
          <Metric label="備用金可應付" value={months === null ? "未知" : `約 ${months} 個月開支`} />
          <Metric label="負債總額" value={formatMoney(client.total_debt, client.currency)} />
        </dl>
      </section>

      <div className="split">
        <section className="card">
          <h2>
            需要補問 <span className="count">{missing.length}</span>
          </h2>
          {missing.length === 0 ? (
            <p className="muted">基本欄位已填寫；仍需經理確認內容是否準確。</p>
          ) : (
            <ul className="tag-list">
              {missing.map((item) => (
                <li key={item} className="tag tag-warn">
                  {item}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="card">
          <h2>觀察</h2>
          {flags.length === 0 ? (
            <p className="muted">未有自動觀察項目。</p>
          ) : (
            <ul className="flag-list">
              {flags.map((flag) => (
                <li key={flag.text} className={`flag flag-${flag.tone}`}>
                  {flag.text}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <section className="card card-draft">
        <div className="card-title-row">
          <h2>需求分析</h2>
          <DraftBadge analysis={analysis} stale={stale} />
        </div>
        <p className="card-note">以下由開發者起草，經理覆核前不是確認答案。</p>
        <StaleNotice stale={stale} />
        <div className="split">
          <div>
            <h3>需求排序</h3>
            <ol className="numbered">
              {analysis.needs_priority.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ol>
          </div>
          <div>
            <h3>補問清單</h3>
            {analysis.follow_up_questions.length === 0 ? (
              <p className="muted">沒有草擬補問。</p>
            ) : (
              <ul className="bullets">
                {analysis.follow_up_questions.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
        {analysis.open_items.length > 0 && (
          <>
            <h3>待確認事項</h3>
            <ul className="bullets">
              {analysis.open_items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </>
        )}
      </section>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className={`metric${value === "未知" ? " is-unknown" : ""}`}>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

