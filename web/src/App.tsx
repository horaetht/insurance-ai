import { useAuth } from "./auth/AuthProvider";
declare const __LOCAL_TEAM__: boolean;
import { listenForBrief } from "./dailyBrief";
import workspaceHtml from "./workspace.html?raw";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClientProfile } from "./domain/client";
import { blankClient, hasEntries, missingFields } from "./domain/client";
import { ClientForm } from "./components/ClientForm";
import { InvalidFieldContext } from "./components/fields";
import { Comparison } from "./components/Comparison";
import { NeedsSummary } from "./components/NeedsSummary";
import { PresentationMode } from "./components/PresentationMode";
import { AccountBar } from "./auth/AuthGate";
import { useRecommendation } from "./components/useRecommendation";
import type { RecommendationReply } from "./domain/recommendation";

type View = "form" | "summary" | "compare";

const VIEWS: { id: View; label: string }[] = [
  { id: "form", label: "客戶資料" },
  { id: "summary", label: "需求摘要" },
  { id: "compare", label: "候選比較" },
];

function TeamWorkspace() {
  const dialog = useRef<HTMLDialogElement>(null);
  const auth = useAuth();
  const local = import.meta.env.DEV && typeof __LOCAL_TEAM__ !== "undefined" && __LOCAL_TEAM__;
  useEffect(() => {
    if (!local) return;
    const abort = new AbortController();
    async function relay(event: MessageEvent) {
      if (!dialog.current?.open || !frame.current?.contentWindow || event.source !== frame.current.contentWindow ||
          event.origin !== "null" || event.data?.type !== "local-team" || event.ports.length !== 1) return;
      const port = event.ports[0];
      try {
        const payload = event.data.payload;
        const response = await auth.authorizedFetch("/api/local-team", {
          signal: abort.signal, cache: "no-store",
          ...(payload === null ? {} : { method: "POST", body: JSON.stringify(payload), headers: { "Content-Type": "application/json" } }),
        });
        const data = response?.ok ? await response.json() : null;
        if (!abort.signal.aborted) port.postMessage({ status: response?.status, data });
      } catch { port.postMessage({ status: 0 }); }
      finally { port.close(); }
    }
    window.addEventListener("message", relay);
    return () => { abort.abort(); window.removeEventListener("message", relay); };
  }, [auth, local]);
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    if (frame.current && dialog.current) return listenForBrief(frame.current, dialog.current);
  }, []);
  return (
    <>
      <button type="button" onClick={() => dialog.current?.showModal()}>團隊示範</button>
      <dialog ref={dialog} aria-label="團隊管理示範" style={{ width: "96vw", maxWidth: 1150, padding: 8, border: 0, borderRadius: 16 }}>
        <button type="button" onClick={() => dialog.current?.close()}>返回面談</button>
        <iframe ref={frame} title="團隊管理示範" sandbox="allow-scripts" srcDoc={local ? workspaceHtml.replace("const localTeam=false", "const localTeam=true") : workspaceHtml}
          style={{ display: "block", width: "100%", height: "80dvh", border: 0 }} />
      </dialog>
    </>
  );
}

export function App() {
  // One interview, in memory only: it starts blank and a reload clears it (#64). Nothing is prefilled or stored.
  const [client, setClient] = useState<ClientProfile>(blankClient);
  const [view, setView] = useState<View>("form");
  const [presenting, setPresenting] = useState(false);
  const [resetCount, setResetCount] = useState(0);
  const [invalidFields, setInvalidFields] = useState<string[]>([]);
  const [presentBlocked, setPresentBlocked] = useState(false);
  // The recommendation the client screen shows: the confirmed result as it passed the re-check made when the screen was
  // opened (#81). An open client screen is that snapshot; the next opening checks again.
  const [presented, setPresented] = useState<RecommendationReply | null>(null);

  // POST /api/recommendation (#81): requested when 候選比較 opens; the adviser's confirmation is kept here so the client
  // screen can show products only for the confirmed, current result.
  const recommendation = useRecommendation(client, view === "compare");
  const entered = hasEntries(client);
  const reportInvalid = useCallback((label: string, invalid: boolean) => {
    setInvalidFields((all) => {
      if (invalid === all.includes(label)) return all;
      return invalid ? [...all, label] : all.filter((l) => l !== label);
    });
  }, []);

  const update = useCallback((patch: Partial<ClientProfile>) => setClient((current) => ({ ...current, ...patch })), []);
  const clear = () => {
    setClient(blankClient());
    setInvalidFields([]);
    setResetCount((n) => n + 1); // remount the form so remembered field values are dropped too
  };
  const exitPresentation = useCallback(() => setPresenting(false), []);
  // A rejected entry means the screen and the stored value disagree; never present in that state.
  // With a confirmed recommendation, the result is read again first: the screen opens with products only when it is the
  // same result. A changed result or a failed check opens nothing; the notice says why.
  const openPresentation = async () => {
    if (invalidFields.length > 0) return setPresentBlocked(true);
    setPresentBlocked(false);
    if (recommendation.checking) return;
    if (!recommendation.confirmed) {
      setPresented(null);
      return setPresenting(true);
    }
    const result = await recommendation.recheckForPresentation();
    if (result.ok) {
      setPresented(result.reply);
      setPresenting(true);
    } else if (result.reason === "changed") {
      setView("compare");
    }
  };
  if (presentBlocked && invalidFields.length === 0) setPresentBlocked(false); // re-arm once fixed
  const showBlocked = presentBlocked && invalidFields.length > 0;
  const missingCount = useMemo(() => missingFields(client).length, [client]);
  // 前往填寫／確認投保年齡 (#5): back to the form with the age field focused once it is visible.
  const focusAge = useRef(false);
  const editAge = useCallback(() => {
    focusAge.current = true;
    setView("form");
  }, []);
  useEffect(() => {
    if (view !== "form" || !focusAge.current) return;
    focusAge.current = false;
    const age = document.getElementById("age-field");
    age?.scrollIntoView({ block: "center" });
    age?.querySelector<HTMLElement>("input")?.focus({ preventScroll: true });
  }, [view]);

  return (
    <div className="app">
      <div className="prototype-banner" role="note">
        團隊試用原型・請勿輸入真實客戶資料・資料只留在此頁，重新整理即清除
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
          <TeamWorkspace />
          <button
            type="button"
            className="btn-primary"
            aria-describedby={showBlocked ? "present-blocked" : recommendation.notice ? "recommendation-notice" : undefined}
            aria-busy={recommendation.checking === "present"}
            disabled={recommendation.checking !== null}
            onClick={() => void openPresentation()}
          >
            客戶展示
          </button>
        </div>
      </header>

      {showBlocked && (
        <div className="blocked-notice" id="present-blocked" role="alert">
          <div>
            <strong>請先修正輸入錯誤</strong>
            <span>以下欄位的輸入無效，修正、設為未知或清除後才可開啟客戶展示：{invalidFields.join("、")}</span>
          </div>
          {view !== "form" && (
            <button type="button" className="btn-secondary" onClick={() => setView("form")}>
              前往客戶資料
            </button>
          )}
        </div>
      )}

      <div role="status" aria-live="polite" className="check-status">
        {recommendation.checking === "present" && <p className="muted">正在重新核對已確認的推薦結果，核對完成前不會開啟客戶展示…</p>}
      </div>
      {recommendation.notice && (
        <div className="blocked-notice" id="recommendation-notice" role="alert">
          <div>
            <strong>推薦結果需要重新確認</strong>
            <span>{recommendation.notice}</span>
          </div>
          <button type="button" className="btn-secondary" onClick={recommendation.dismissNotice}>
            知道了
          </button>
        </div>
      )}

      <div className="workspace">
        <aside className="case-panel" aria-label="本次面談">
          <div className="case-id">本次面談</div>
          <p className="case-occupation">{client.occupation_summary ?? "職業概況未知"}</p>
          <dl className="panel-stats">
            <div>
              <dt>需要補問</dt>
              <dd>{missingCount} 項</dd>
            </div>
            <div>
              <dt>已記錄目標</dt>
              <dd>{client.goals.length === 0 ? "未有" : `${client.goals.length} 項`}</dd>
            </div>
          </dl>
          {entered && (
            <div className="edited-note">
              <span>資料只存在此頁，未儲存。</span>
              <button type="button" className="btn-ghost" onClick={clear}>
                清除全部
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
              <ClientForm key={resetCount} client={client} onChange={update} />
            </InvalidFieldContext.Provider>
          </div>
          <div hidden={view !== "summary"}>
            <NeedsSummary client={client} invalidFields={invalidFields} />
          </div>
          <div hidden={view !== "compare"}>
            <Comparison client={client} recommendation={recommendation} onEditAge={editAge} />
          </div>
        </main>
      </div>

      {presenting && (
        <PresentationMode
          client={client}
          recommendation={presented}
          onExit={exitPresentation}
        />
      )}
    </div>
  );
}
