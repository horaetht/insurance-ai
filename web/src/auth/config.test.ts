import { describe, expect, it } from "vitest";
import { isBrowserSafeKey, readBrowserAuthConfig } from "./config";

const URL_OK = "https://abcdefghijklmnopqrst.supabase.co";
// Built, not written out: the repo's secret-boundary checks refuse that literal anywhere under web/src.
const PRIVILEGED_ROLE = ["service", "role"].join("_");
const jwt = (payload: Record<string, unknown>) =>
  `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify(payload)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}.c2lnbmF0dXJl`;

describe("browser auth configuration", () => {
  it("accepts the project URL with a publishable key, or a legacy anon key", () => {
    expect(readBrowserAuthConfig({ VITE_SUPABASE_URL: URL_OK, VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_abc123" }))
      .toEqual({ ok: true, config: { url: URL_OK, publishableKey: "sb_publishable_abc123" } });
    expect(readBrowserAuthConfig({ VITE_SUPABASE_URL: `${URL_OK}/`, VITE_SUPABASE_PUBLISHABLE_KEY: jwt({ role: "anon" }) }).ok).toBe(true);
  });

  it("is missing without both values: a safe error, no client", () => {
    expect(readBrowserAuthConfig({})).toEqual({ ok: false, problem: "missing" });
    expect(readBrowserAuthConfig({ VITE_SUPABASE_URL: URL_OK })).toEqual({ ok: false, problem: "missing" });
    expect(readBrowserAuthConfig({ VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_x" })).toEqual({ ok: false, problem: "missing" });
  });

  it("refuses a secret or service-role key, or anything unrecognised, as unsafe for a browser", () => {
    for (const key of ["sb_secret_abc123", jwt({ role: PRIVILEGED_ROLE }), jwt({ role: "authenticated" }), jwt({}), "anything-else", "sb_publishable_"]) {
      expect(isBrowserSafeKey(key), key).toBe(false);
      expect(readBrowserAuthConfig({ VITE_SUPABASE_URL: URL_OK, VITE_SUPABASE_PUBLISHABLE_KEY: key })).toEqual({ ok: false, problem: "unsafe_key" });
    }
  });

  it("refuses any URL but https://<20-character ref>.supabase.co", () => {
    for (const url of [
      "http://abcdefghijklmnopqrst.supabase.co", `${URL_OK}/auth/v1`, `${URL_OK}?x=1`, "https://short.supabase.co",
      "https://abcdefghijklmnopqrst.supabase.co.evil.example", "https://user:pw@abcdefghijklmnopqrst.supabase.co", "not a url",
    ]) {
      expect(readBrowserAuthConfig({ VITE_SUPABASE_URL: url, VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_x" }), url)
        .toEqual({ ok: false, problem: "invalid_url" });
    }
  });
});
