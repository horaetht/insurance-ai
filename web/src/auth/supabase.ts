// The browser Supabase Auth client (#54). Email + password only; the session lives in sessionStorage (storage.ts);
// tokens refresh automatically. Built from VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY only: no secret or
// service-role key exists in the browser. Without a valid configuration there is no client and the app shows the
// "not configured" screen.
//
// One client per session (#57): when a session ends, its client is retired with a private copy of the session (to
// revoke it on the server) and a fresh client takes over the shared store. See SessionSlot.
import { createClient } from "@supabase/supabase-js";
import { readBrowserAuthConfig } from "./config";
import { AuthController, type AuthSession } from "./controller";
import { AUTH_STORAGE_KEY, SessionSlot, createAuthStorage } from "./storage";

export interface AppAuthOptions {
  env?: Record<string, unknown>;
  getSessionStorage?: () => Storage | undefined;
  fetchImpl?: typeof fetch;
  /** Tests only: how long a sign-out request may delay local cleanup. */
  signOutTimeoutMs?: number;
}

// Numbers each client's storageKey in this page, so supabase-js never sees two clients on one key.
let clientCount = 0;

// Only these two names are read, each by name, so Vite substitutes just them. Passing the whole Vite env object would
// inline every VITE_* build variable into the public bundle, including Vercel's VITE_VERCEL_GIT_* metadata (#68).
const BUILD_ENV = {
  VITE_SUPABASE_URL: import.meta.env.VITE_SUPABASE_URL,
  VITE_SUPABASE_PUBLISHABLE_KEY: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
};

export function createAppAuth({
  env = BUILD_ENV,
  getSessionStorage = () => globalThis.sessionStorage,
  fetchImpl = (...args) => globalThis.fetch(...args),
  signOutTimeoutMs,
}: AppAuthOptions = {}): { controller: AuthController; persistent: boolean } {
  const configured = readBrowserAuthConfig(env);
  if (!configured.ok) return { controller: new AuthController(null, fetchImpl), persistent: false };
  const { url, publishableKey } = configured.config;
  const { storage, persistent } = createAuthStorage(getSessionStorage);
  const newSession = (): AuthSession => {
    const slot = new SessionSlot(storage, `${AUTH_STORAGE_KEY}~${clientCount++}`);
    const client = createClient(url, publishableKey, {
      auth: {
        storage: slot, // always set: without it the client would fall back to localStorage
        storageKey: slot.clientKey,
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false, // no magic links or OAuth redirects in this app
      },
      global: { fetch: fetchImpl },
    });
    return {
      backend: client.auth,
      detach: () => slot.detach(),
      dispose: () => void client.auth.dispose().catch(() => {}),
    };
  };
  return { controller: new AuthController(newSession, fetchImpl, { signOutTimeoutMs }), persistent };
}
