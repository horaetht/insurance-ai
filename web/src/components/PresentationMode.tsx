import { useEffect, useRef, useState } from "react";
import type { ClientProfile } from "../domain/client";
import { SEX_LABELS, coverageLabel, clientTopics, formatMoney, formatValue, needsFlags } from "../domain/client";
import type { RecommendationReply } from "../domain/recommendation";
import { type ClientRecommendationView, clientRecommendationView } from "../domain/recommendationText";

interface Props {
  client: ClientProfile;
  /** The recommendation the adviser confirmed for the current profile and catalogue, else null (#81). */
  recommendation: RecommendationReply | null;
  onExit: () => void;
}

// Client-facing view. Without a confirmed recommendation it is built only from the client's own fields and fixed
// plain-language wording and shows no product. With one (#81), it adds the needs, directions and candidate reasons in
// the client wording of recommendationText.ts: never adviser notes, rule ids, verification details or SHA-256.
// There is no manager review step: the adviser's confirmation is not one, and the screen says so.
export function PresentationMode({ client, recommendation, onExit }: Props) {
  const [acknowledged, setAcknowledged] = useState(false);
  const exitRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    exitRef.current?.focus();
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onExit();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onExit]);

  const topics = clientTopics(client);
  const show = (text: string) => (text === "未知" ? "待了解" : text);
  const notes = needsFlags(client).map((flag) => flag.clientText);
  const view = recommendation ? clientRecommendationView(recommendation) : null;

  return (
    <div className="presentation" role="dialog" aria-modal="true" aria-label="客戶展示模式">
      <header className="presentation-bar">
        <span className="presentation-mark">團隊試用原型・內容未經經理覆核{view ? "・產品方向經顧問確認展示" : ""}</span>
        <button ref={exitRef} type="button" className="btn-secondary" onClick={onExit}>
          返回工作台
        </button>
      </header>

      {!acknowledged ? (
        <div className="presentation-gate">
          <h2>內容尚未經理覆核</h2>
          <p>
            {view
              ? "此畫面整理剛才輸入的資料，並包括顧問已確認展示的產品方向及理由；內容未經經理覆核，並非最終建議。"
              : "此畫面只整理剛才輸入的資料，未經經理覆核。"}
            此原型仍在團隊試用階段，請勿輸入真實客戶資料。
          </p>
          <div className="gate-actions">
            <button type="button" className="btn-primary" onClick={() => setAcknowledged(true)}>
              明白，開啟展示畫面
            </button>
            <button type="button" className="btn-secondary" onClick={onExit}>
              取消
            </button>
          </div>
        </div>
      ) : (
        <main className="presentation-body">
          <h1>您的保障需要摘要</h1>
          <p className="presentation-lead">
            {view ? "以下根據您剛才提供的資料整理，供討論之用，並非最終建議。" : "以下根據您剛才提供的資料整理，供討論之用，並非產品建議。"}
          </p>

          <div className="presentation-grid">
            <section className="pcard">
              <h2>您的目標</h2>
              {client.goals.length === 0 ? (
                <p className="muted">我們會先了解您最希望處理的目標。</p>
              ) : (
                <ol className="numbered large">
                  {client.goals.map((goal) => (
                    <li key={goal}>{goal}</li>
                  ))}
                </ol>
              )}
            </section>

            <section className="pcard">
              <h2>您目前的情況</h2>
              <dl className="pfacts">
                <div>
                  <dt>年齡</dt>
                  <dd>{show(formatValue(client.age, " 歲"))}</dd>
                </div>
                <div>
                  <dt>性別</dt>
                  <dd>{client.sex === null ? "待了解" : SEX_LABELS[client.sex]}</dd>
                </div>
                <div>
                  <dt>受養人</dt>
                  <dd>{show(formatValue(client.dependents, " 人"))}</dd>
                </div>
                <div>
                  <dt>每年保費預算</dt>
                  <dd>{show(formatMoney(client.annual_premium_budget, client.currency, "年"))}</dd>
                </div>
                <div>
                  <dt>現有保障</dt>
                  <dd>
                    {coverageLabel(client)}
                  </dd>
                </div>
              </dl>
            </section>

            {!view && (
            <section className="pcard">
              <h2>我們想再了解</h2>
              {topics.length === 0 ? (
                <p className="muted">基本資料已齊備，我們會與您逐項確認是否準確。</p>
              ) : (
                <ul className="bullets large">
                  {topics.map((topic) => (
                    <li key={topic}>{topic}</li>
                  ))}
                </ul>
              )}
            </section>
            )}

            {!view && (
            <section className="pcard">
              <h2>我們留意到</h2>
              {notes.length === 0 ? (
                <p className="muted">暫時沒有需要特別留意的地方。</p>
              ) : (
                <ul className="bullets large">
                  {notes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              )}
            </section>
            )}

            {view && <RecommendationSections view={view} topics={topics} />}

            <section className="pcard pcard-next">
              <h2>下一步</h2>
              {view ? (
                view.closing.map((line) => <p key={line}>{line}</p>)
              ) : (
                <p>產品比較需以已核對的官方文件及正式報價為準，現階段不會展示產品、保費或回報。</p>
              )}
            </section>
          </div>
        </main>
      )}
    </div>
  );
}


// The client's needs, the directions to discuss first and each candidate's reasons, in the confirmed result's order.
function RecommendationSections({ view, topics }: { view: ClientRecommendationView; topics: string[] }) {
  const toConfirm = [...new Set([...topics, ...view.to_confirm])];
  return (
    <>
      <section className="pcard">
        <h2>我們了解您的需要</h2>
        {view.understood.length === 0 ? (
          <p className="muted">我們會再與您了解目前的財務及保障情況。</p>
        ) : (
          <ul className="bullets large">
            {view.understood.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
      </section>

      <section className="pcard">
        <h2>建議先討論的方向</h2>
        <ul className="bullets large direction-list">
          {view.directions.map((d) => (
            <li key={`${d.title}${d.text}`} className={d.derived ? "direction-derived" : undefined}>
              <strong>{d.title}</strong>：{d.text}
            </li>
          ))}
        </ul>
      </section>

      <section className="pcard pcard-wide" aria-label="可以一起了解的產品">
        <h2>可以一起了解的產品</h2>
        {view.tiers.map((tier) => (
          <div key={`${tier.goal.order}-${tier.candidates[0].product_id}`} className="client-tier">
            {tier.tie_note && <p className="muted">{tier.tie_note}</p>}
            {tier.candidates.map((c) => (
              <article key={c.product_id} className="client-candidate" aria-label={c.name}>
                <h3>{c.name}</h3>
                <p className="client-relation">{c.relation}</p>
                <p className="client-status">{c.status_text}</p>
                {c.why.length > 0 && (
                  <>
                    <h4>為何與您的需要相關</h4>
                    <ul className="bullets">
                      {c.why.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  </>
                )}
                {c.tradeoffs.length > 0 && (
                  <>
                    <h4>您需要留意的取捨</h4>
                    <ul className="bullets">
                      {c.tradeoffs.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  </>
                )}
                <h4>還需要確認</h4>
                <ul className="bullets">
                  {c.to_confirm.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
                <p className="client-source muted">{c.source}</p>
              </article>
            ))}
          </div>
        ))}
      </section>

      {toConfirm.length > 0 && (
        <section className="pcard">
          <h2>還有哪些事項需確認</h2>
          <ul className="bullets large">
            {toConfirm.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
