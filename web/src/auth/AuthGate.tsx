// AuthGate (#54): the adviser app renders only for an agent that GET /api/me has confirmed. While that is being
// checked, nothing of the app is in the DOM; signed out shows the login page; a refused account shows why.
import type { ReactNode } from "react";
import { useAuth, useAuthState } from "./AuthProvider";
import type { BlockReason } from "./controller";
import { LoginPage } from "./LoginPage";

export const BLOCK_MESSAGES: Record<BlockReason, string> = {
  no_profile: "帳戶尚未啟用，請聯絡管理員。",
  account_disabled: "帳戶已停用，請聯絡管理員。",
  forbidden: "帳戶目前無法使用，請聯絡管理員。",
  unavailable: "服務暫時無法使用，請稍後再試。",
  not_configured: "此環境未設定登入，請聯絡管理員。",
};

function BlockedScreen({ reason }: { reason: BlockReason }) {
  const auth = useAuth();
  return (
    <main className="auth-screen">
      <section className="auth-card" aria-labelledby="auth-blocked-title">
        <h1 id="auth-blocked-title">面談工作台</h1>
        <p className="auth-message" role="alert">{BLOCK_MESSAGES[reason]}</p>
        <div className="auth-actions">
          {reason === "unavailable" && (
            <>
              <button type="button" className="btn-primary" onClick={() => void auth.retry()}>重試</button>
              <button type="button" className="btn-secondary" onClick={() => void auth.signOut()}>登出</button>
            </>
          )}
          {(reason === "no_profile" || reason === "account_disabled" || reason === "forbidden") && (
            <button type="button" className="btn-primary" onClick={auth.backToLogin}>返回登入</button>
          )}
        </div>
      </section>
    </main>
  );
}

export function AuthGate({ children }: { children: ReactNode }) {
  const state = useAuthState();
  switch (state.status) {
    case "authenticated":
      return <>{children}</>;
    case "anonymous":
      return <LoginPage notice={state.notice} />;
    case "blocked":
      return <BlockedScreen reason={state.reason} />;
    default:
      return (
        <main className="auth-screen">
          <p className="auth-loading" role="status">正在確認登入狀態…</p>
        </main>
      );
  }
}

/** The signed-in agent's name and the logout button, for the app's top bar. */
export function AccountBar() {
  const auth = useAuth();
  const state = useAuthState();
  if (state.status !== "authenticated") return null;
  return (
    <div className="account-bar">
      <span className="account-name" title="已登入">{state.agent.display_name}</span>
      <button type="button" className="btn-ghost" onClick={() => void auth.signOut()}>登出</button>
    </div>
  );
}
