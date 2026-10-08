// Login page (#54): email + password only. No sign-up, no password reset. Messages never say whether an email exists
// and never show a Supabase or token error; the password is cleared after every failed attempt.
import { useState, type FormEvent } from "react";
import { useAuth } from "./AuthProvider";
import type { AnonymousNotice, LoginError } from "./controller";

export const LOGIN_ERRORS: Record<LoginError, string> = {
  empty: "請輸入電郵地址及密碼。",
  invalid: "登入失敗，請檢查電郵地址及密碼。",
  unavailable: "服務暫時無法使用，請稍後再試。",
  not_configured: "此環境未設定登入，請聯絡管理員。",
};

const NOTICES: Record<AnonymousNotice, string> = {
  session_expired: "登入已過期，請重新登入。",
  signed_out: "已登出。",
};

export function LoginPage({ notice }: { notice?: AnonymousNotice }) {
  const auth = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<LoginError | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    const failure = await auth.signIn(email, password);
    // On success the gate replaces this page; on failure only a generic message remains.
    if (failure) {
      setPassword("");
      setError(failure);
      setBusy(false);
    }
  };

  return (
    <main className="auth-screen">
      <section className="auth-card" aria-labelledby="login-title">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <div>
            <h1 id="login-title">面談工作台</h1>
            <span className="muted">內部工具・只限獲授權人員</span>
          </div>
        </div>
        {notice && !error && <p className="auth-notice" role="status">{NOTICES[notice]}</p>}
        <form className="auth-form" onSubmit={submit} noValidate>
          <label className="auth-field">
            <span>電郵地址</span>
            <input
              type="email"
              name="email"
              autoComplete="username"
              inputMode="email"
              autoCapitalize="none"
              spellCheck={false}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              aria-invalid={error === "invalid" || error === "empty" ? true : undefined}
              disabled={busy}
              required
            />
          </label>
          <label className="auth-field">
            <span>密碼</span>
            <input
              type="password"
              name="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-invalid={error === "invalid" || error === "empty" ? true : undefined}
              disabled={busy}
              required
            />
          </label>
          {error && <p className="auth-error" role="alert">{LOGIN_ERRORS[error]}</p>}
          <button type="submit" className="btn-primary auth-submit" disabled={busy}>
            {busy ? "登入中…" : "登入"}
          </button>
        </form>
      </section>
    </main>
  );
}
