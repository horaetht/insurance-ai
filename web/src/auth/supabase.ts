// The browser Supabase Auth client (#54). Email + password only; the session lives in sessionStorage (storage.ts);
// tokens refresh automatically. Built from VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY only: no secret or
// service-role key exists in the browser. Without a valid configuration there is no client and the app shows the
// "not configured" screen.
import { createClient } from "@supabase/supabase-js";
import { readBrowserAuthConfig } from "./config";
import { AuthController, type AuthBackend } from "./controller";
import { AUTH_STORAGE_KEY, clearAuthKeys, createAuthStorage } from "./storage";

export interface AppAuthOptions {
  env?: Record<string, unknown>;
  getSessionStorage?: () => Storage | undefined;
  fetchImpl?: typeof fetch;
}

export function createAppAuth({
  env = import.meta.env,
  getSessionStorage = () => globalThis.sessionStorage,
  fetchImpl = (...args) => globalThis.fetch(...args),
}: AppAuthOptions = {}): { controller: AuthController; persistent: boolean } {
  const configured = readBrowserAuthConfig(env);
  if (!configured.ok) return { controller: new AuthController(null, fetchImpl, () => {}), persistent: false };
  const { storage, persistent } = createAuthStorage(getSessionStorage);
  const client = createClient(configured.config.url, configured.config.publishableKey, {
    auth: {
      storage, // always set: without it the client would fall back to localStorage
      storageKey: AUTH_STORAGE_KEY,
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false, // no magic links or OAuth redirects in this app
    },
    global: { fetch: fetchImpl },
  });
  const backend: AuthBackend = client.auth;
  return { controller: new AuthController(backend, fetchImpl, () => clearAuthKeys(getSessionStorage, storage)), persistent };
}
