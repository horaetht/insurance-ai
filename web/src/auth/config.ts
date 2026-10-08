// Browser auth configuration (#54). Only browser-safe values: the project URL and the publishable key (or a legacy
// anon key). A secret (service-role) key must never reach the bundle, so one is refused here as well as by the
// build's bundle check; the app then stays on the "not configured" screen instead of running with it.

export interface BrowserAuthConfig {
  url: string;
  publishableKey: string;
}

export type ConfigProblem = "missing" | "invalid_url" | "unsafe_key";
export type ConfigResult = { ok: true; config: BrowserAuthConfig } | { ok: false; problem: ConfigProblem };

const PROJECT_HOST = /^[a-z0-9]{20}\.supabase\.co$/;

function jwtRole(token: string): unknown {
  try {
    const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return (JSON.parse(atob(payload)) as { role?: unknown }).role;
  } catch {
    return undefined;
  }
}

/** True for a key that may be shipped to browsers: sb_publishable_… or a legacy JWT whose role is anon. */
export function isBrowserSafeKey(key: string): boolean {
  if (key.startsWith("sb_publishable_")) return /^sb_publishable_[A-Za-z0-9_-]+$/.test(key);
  if (/^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(key)) return jwtRole(key) === "anon";
  return false; // sb_secret_…, service-role JWTs and anything unrecognised
}

export function readBrowserAuthConfig(env: Record<string, unknown>): ConfigResult {
  const rawUrl = env.VITE_SUPABASE_URL;
  const key = env.VITE_SUPABASE_PUBLISHABLE_KEY;
  if (typeof rawUrl !== "string" || !rawUrl || typeof key !== "string" || !key) return { ok: false, problem: "missing" };
  if (!isBrowserSafeKey(key)) return { ok: false, problem: "unsafe_key" };
  try {
    const url = new URL(rawUrl);
    const exact = url.protocol === "https:" && url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password && !url.port;
    if (!exact || !PROJECT_HOST.test(url.hostname)) return { ok: false, problem: "invalid_url" };
    return { ok: true, config: { url: url.origin, publishableKey: key } };
  } catch {
    return { ok: false, problem: "invalid_url" };
  }
}
