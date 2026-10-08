import { useEffect, useRef, useState } from "react";
import type { ClientProfile } from "../domain/client";
import { SEX_LABELS, coverageLabel, clientTopics, formatMoney, formatValue, needsFlags } from "../domain/client";

interface Props {
  client: ClientProfile;
  onExit: () => void;
}

// Client-facing view. It is built only from the client's own fields and fixed plain-language wording; it shows no
// product, adviser note or analysis. There is no manager review step yet, so the adviser always acknowledges first.
export function PresentationMode({ client, onExit }: Props) {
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

  return (
    <div className="presentation" role="dialog" aria-modal="true" aria-label="客戶展示模式">
      <header className="presentation-bar">
        <span className="presentation-mark">團隊試用原型・內容未經經理覆核</span>
        <button ref={exitRef} type="button" className="btn-secondary" onClick={onExit}>
          返回工作台
        </button>
      </header>

      {!acknowledged ? (
        <div className="presentation-gate">
          <h2>內容尚未經理覆核</h2>
          <p>此畫面只整理剛才輸入的資料，未經經理覆核。此原型仍在團隊試用階段，請勿輸入真實客戶資料。</p>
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
            以下根據您剛才提供的資料整理，供討論之用，並非產品建議。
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

            <section className="pcard pcard-next">
              <h2>下一步</h2>
              <p>產品比較需以已核對的官方文件及正式報價為準，現階段不會展示產品、保費或回報。</p>
            </section>
          </div>
        </main>
      )}
    </div>
  );
}

