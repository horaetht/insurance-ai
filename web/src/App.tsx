import { useCallback, useMemo, useState } from "react";
import { cases } from "./domain/cases";
import type { Client } from "./domain/client";
import { SCENARIO_LABELS, isModified, missingFields } from "./domain/client";
import { ClientForm } from "./components/ClientForm";
import { InvalidFieldContext } from "./components/fields";
import { Comparison } from "./components/Comparison";
import { DraftBadge } from "./components/DraftBadge";
import { NeedsSummary } from "./components/NeedsSummary";
import { PresentationMode } from "./components/PresentationMode";
import { AccountBar } from "./auth/AuthGate";

type View = "form" | "summary" | "compare";

const VIEWS: { id: View; label: string }[] = [
  { id: "form", label: "客戶資料" },
  { id: "summary", label: "需求摘要" },
  { id: "compare", label: "候選比較" },
];

export function App() {
  // Edits stay in memory only; reloading restores the committed synthetic fixtures.
  const [edits, setEdits] = useState<Record<string, Client>>({});
  const [selectedId, setSelectedId] = useState(cases[0]?.case_id ?? "");
  const [view, setView] = useState<View>("form");
  const [presenting, setPresenting] = useState(false);
  const [resetCount, setResetCount] = useState(0);
  const [invalidFields, setInvalidFields] = useState<string[]>([]);
  const [presentBlocked, setPresentBlocked] = useState(false);

  const original = cases.find((c) => c.case_id === selectedId);
  const client = original ? edits[selectedId] ?? original : undefined;
  // Draft analysis was written for the fixture; any difference makes it out of date.
  const modified = Boolean(original && client && isModified(original, client));
  const reportInvalid = useCallback((label: string, invalid: boolean) => {
    setInvalidFields((all) => {
      if (invalid === all.includes(label)) return all;
      return invalid ? [...all, label] : all.filter((l) => l !== label);
    });
  }, []);

  const update = useCallback(
    (patch: Partial<Client>) => {
      if (!client) return;
      setEdits((all) => ({ ...all, [client.case_id]: { ...client, ...patch } }));
    },
    [client],
  );
  const reset = () => {
    setEdits((all) => {
      const { [selectedId]: _removed, ...rest } = all;
      return rest;
    });
    setResetCount((n) => n + 1); // remount the form so remembered field values are dropped too
  };
  const exitPresentation = useCallback(() => setPresenting(false), []);
  // A rejected entry means the screen and the stored value disagree; never present in that state.
  const openPresentation = () => {
    if (invalidFields.length > 0) return setPresentBlocked(true);
    setPresentBlocked(false);
    setPresenting(true);
  };
  if (presentBlocked && invalidFields.length === 0) setPresentBlocked(false); // re-arm once fixed
  const showBlocked = presentBlocked && invalidFields.length > 0;
  const missingCount = useMemo(() => (client ? missingFields(client).length : 0), [client]);

  if (!client) {
    return (
      <div className="app">
        <p className="card">未找到虛構案例。請確認 data/examples/ 內有通過驗證的檔案。</p>
      </div>
    );
  }

  return (
    <div className="app">
      <div className="prototype-banner" role="note">
        團隊試用原型・請勿輸入真實客戶資料・重新整理會還原・沒有正式產品或推薦
      </div>

      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <div>
            <strong>面談工作台</strong>
            <span className="muted">Insurance AI 原型</span>
          </div>
        </div>
        <div className="topbar-actions">
          <AccountBar />
          <label className="case-select">
            <span className="visually-hidden">選擇虛構案例</span>
            <select value={selectedId} onChange={(e) => setSelectedId(e.target.value)}>
              {cases.map((c) => (
                <option key={c.case_id} value={c.case_id}>
                  {c.case_id}・{c.scenarios.map((s) => SCENARIO_LABELS[s] ?? s).join("、")}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn-primary"
            aria-describedby={showBlocked ? "present-blocked" : undefined}
            onClick={openPresentation}
          >
            客戶展示
          </button>
        </div>
      </header>

      {showBlocked && (
        <div className="blocked-notice" id="present-blocked" role="alert">
          <div>
            <strong>請先修正輸入錯誤</strong>
            <span>以下欄位的輸入無效，修正、設為未知或還原後才可開啟客戶展示：{invalidFields.join("、")}</span>
          </div>
          {view !== "form" && (
            <button type="button" className="btn-secondary" onClick={() => setView("form")}>
              前往客戶資料
            </button>
          )}
        </div>
      )}

      <div className="workspace">
        <aside className="case-panel" aria-label="案例概覽">
          <div className="case-id">{client.case_id}</div>
          <p className="case-occupation">{client.occupation_summary ?? "職業概況未知"}</p>
          <ul className="tag-list">
            {client.scenarios.map((s) => (
              <li key={s} className="tag">
                {SCENARIO_LABELS[s] ?? s}
              </li>
            ))}
          </ul>
          <dl className="panel-stats">
            <div>
              <dt>需要補問</dt>
              <dd>{missingCount} 項</dd>
            </div>
            <div>
              <dt>分析狀態</dt>
              <dd>
                <DraftBadge analysis={client.draft_analysis} stale={modified} />
              </dd>
            </div>
          </dl>
          {(modified || edits[selectedId]) && (
            <div className="edited-note">
              <span>{modified ? "此案例有未儲存的示範修改。" : "修改已與原始案例相同。"}</span>
              <button type="button" className="btn-ghost" onClick={reset}>
                還原
              </button>
            </div>
          )}
        </aside>

        <main className="content">
          <nav className="tabs" aria-label="面談步驟">
            {VIEWS.map((v, index) => (
              <button key={v.id} type="button" aria-current={view === v.id ? "page" : undefined} onClick={() => setView(v.id)}>
                <span className="tab-step">{index + 1}</span>
                {v.label}
              </button>
            ))}
          </nav>
          {/* Views stay mounted so per-field state (e.g. the value behind 未知) survives tab switches. */}
          <div hidden={view !== "form"}>
            <InvalidFieldContext.Provider value={reportInvalid}>
              <ClientForm key={`${client.case_id}-${resetCount}`} client={client} onChange={update} />
            </InvalidFieldContext.Provider>
          </div>
          <div hidden={view !== "summary"}>
            <NeedsSummary client={client} stale={modified} invalidFields={invalidFields} />
          </div>
          <div hidden={view !== "compare"}>
            <Comparison client={client} stale={modified} />
          </div>
        </main>
      </div>

      {presenting && <PresentationMode client={client} modified={modified} onExit={exitPresentation} />}
    </div>
  );
}
