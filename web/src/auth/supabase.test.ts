// The real @supabase/supabase-js client as createAppAuth configures it (#54), against a fake Supabase Auth API and a
// fake /api/me. Proves the library keeps the session in sessionStorage only, restores it on reload, refreshes it, and
// signs out this session only. No network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_STORAGE_KEY } from "./storage";
import { createAppAuth } from "./supabase";
import { MemoryStorage } from "./testStorage";

const REF = "abcdefghijklmnopqrst";
const ENV = { VITE_SUPABASE_URL: `https://${REF}.supabase.co`, VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_synthetic_test" };
const AGENT = { user_id: "00000000-0000-4000-8000-0000000000c1", display_name: "Synthetic Agent", role: "agent", status: "active" };
const b64 = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const accessToken = (label: string, exp = Math.floor(Date.now() / 1000) + 3600) =>
  `${b64({ alg: "ES256", typ: "JWT" })}.${b64({ sub: AGENT.user_id, aud: "authenticated", role: "authenticated", exp, label })}.c2lnbmF0dXJl`;
const sessionBody = (token: string, refresh: string, expiresIn = 3600) => ({
  access_token: token, token_type: "bearer", expires_in: expiresIn, expires_at: Math.floor(Date.now() / 1000) + expiresIn,
  refresh_token: refresh,
  user: { id: AGENT.user_id, aud: "authenticated", role: "authenticated", email: "agent-test@example.com", app_metadata: { role: "admin" }, user_metadata: { role: "admin" } },
});

function fakeServer() {
  const calls: Array<{ method: string; url: URL; authorization: string | null; body: string | null }> = [];
  const state = { refreshOk: true, nextToken: accessToken("refreshed"), logoutStatus: 204 };
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://app.local");
    const headers = new Headers(init?.headers);
    calls.push({ method: init?.method ?? "GET", url, authorization: headers.get("authorization"), body: typeof init?.body === "string" ? init.body : null });
    if (url.pathname === "/api/me") return Response.json(AGENT);
    if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "password") {
      const { password } = JSON.parse(String(init?.body));
      return password === "correct-password"
        ? Response.json(sessionBody(accessToken("signed-in"), "refresh-1"))
        : Response.json({ code: 400, error_code: "invalid_credentials", msg: "Invalid login credentials" }, { status: 400 });
    }
    if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "refresh_token") {
      return state.refreshOk
        ? Response.json(sessionBody(state.nextToken, "refresh-2"))
        : Response.json({ code: 400, error_code: "refresh_token_not_found", msg: "Invalid Refresh Token" }, { status: 400 });
    }
    if (url.pathname === "/auth/v1/logout") {
      return state.logoutStatus === 204 ? new Response(null, { status: 204 }) : Response.json({ msg: "upstream error" }, { status: state.logoutStatus });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, state };
}

let local: MemoryStorage;
let originalLocalStorage: PropertyDescriptor | undefined;
beforeEach(() => {
  // A spy localStorage: nothing may ever touch it.
  local = new MemoryStorage();
  originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: local, configurable: true, writable: true });
});
afterEach(() => {
  expect(local.calls).toEqual([]);
  if (originalLocalStorage) Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
  vi.restoreAllMocks();
});

const app = (session: MemoryStorage, server: ReturnType<typeof fakeServer>) =>
  createAppAuth({ env: ENV, getSessionStorage: () => session, fetchImpl: server.fetchImpl });

describe("supabase-js with sessionStorage", () => {
  it("signs in, keeps the session in sessionStorage only, and confirms it with /api/me", async () => {
    const session = new MemoryStorage();
    const server = fakeServer();
    const { controller, persistent } = app(session, server);
    expect(persistent).toBe(true);
    await controller.start();
    expect(controller.getState()).toEqual({ status: "anonymous" });
    expect(await controller.signIn("agent-test@example.com", "correct-password")).toBeNull();
    expect(controller.getState()).toEqual({ status: "authenticated", agent: AGENT }); // not the metadata's "admin"
    expect(session.keys()).toContain(AUTH_STORAGE_KEY);
    const me = server.calls.find((c) => c.url.pathname === "/api/me")!;
    expect(me.authorization).toBe(`Bearer ${accessToken("signed-in")}`);
    expect(me.url.search).toBe("");
  });

  it("restores the session after a reload in the same tab, and a closed tab (empty sessionStorage) needs a new login", async () => {
    const session = new MemoryStorage();
    const first = fakeServer();
    await app(session, first).controller.signIn("agent-test@example.com", "correct-password");
    const reload = fakeServer();
    const reloaded = app(session, reload).controller;
    await reloaded.start();
    expect(reloaded.getState()).toEqual({ status: "authenticated", agent: AGENT });
    expect(reload.calls.map((c) => c.url.pathname)).toEqual(["/api/me"]); // no new sign-in
    const newTab = app(new MemoryStorage(), fakeServer()).controller;
    await newTab.start();
    expect(newTab.getState()).toEqual({ status: "anonymous" });
  });

  it("refreshes an expired session and uses the new token; a failed refresh returns to login", async () => {
    const session = new MemoryStorage();
    const expired = sessionBody(accessToken("expired", Math.floor(Date.now() / 1000) - 60), "refresh-1", -60);
    session.setItem(AUTH_STORAGE_KEY, JSON.stringify(expired));
    const server = fakeServer();
    const { controller } = app(session, server);
    await controller.start();
    expect(server.calls.some((c) => c.url.searchParams.get("grant_type") === "refresh_token")).toBe(true);
    expect(server.calls.find((c) => c.url.pathname === "/api/me")?.authorization).toBe(`Bearer ${server.state.nextToken}`);
    expect(controller.getState().status).toBe("authenticated");

    const stale = new MemoryStorage();
    stale.setItem(AUTH_STORAGE_KEY, JSON.stringify(expired));
    const refusing = fakeServer();
    refusing.state.refreshOk = false;
    const loggedOut = app(stale, refusing).controller;
    await loggedOut.start();
    expect(loggedOut.getState().status).toBe("anonymous");
    expect(refusing.calls.some((c) => c.url.pathname === "/api/me")).toBe(false);
  });

  it("signs out this session only and clears every auth key, leaving other sessionStorage data", async () => {
    const session = new MemoryStorage();
    session.setItem("unrelated-app-state", "keep");
    const server = fakeServer();
    const { controller } = app(session, server);
    await controller.signIn("agent-test@example.com", "correct-password");
    await controller.signOut();
    const logout = server.calls.find((c) => c.url.pathname === "/auth/v1/logout")!;
    expect(logout.url.searchParams.get("scope")).toBe("local");
    expect(session.keys()).toEqual(["unrelated-app-state"]);
    expect(controller.getState()).toEqual({ status: "anonymous", notice: "signed_out" });
  });

  it("still signs out locally and clears every auth key when the sign-out request fails", async () => {
    for (const status of [500, 503]) {
      const session = new MemoryStorage();
      session.setItem("unrelated-app-state", "keep");
      const server = fakeServer();
      server.state.logoutStatus = status;
      const { controller } = app(session, server);
      await controller.signIn("agent-test@example.com", "correct-password");
      expect(session.keys()).toContain(AUTH_STORAGE_KEY);
      await controller.signOut();
      expect(server.calls.some((c) => c.url.pathname === "/auth/v1/logout")).toBe(true);
      expect(session.keys()).toEqual(["unrelated-app-state"]);
      expect(controller.getState()).toEqual({ status: "anonymous", notice: "signed_out" });
      // A reload in this tab finds nothing to restore.
      const reloaded = app(session, fakeServer()).controller;
      await reloaded.start();
      expect(reloaded.getState()).toEqual({ status: "anonymous" });
    }
  });

  it("wrong credentials give the generic error; the API's message is not passed on", async () => {
    const server = fakeServer();
    const { controller } = app(new MemoryStorage(), server);
    await controller.start();
    expect(await controller.signIn("agent-test@example.com", "wrong")).toBe("invalid");
    expect(server.calls.some((c) => c.url.pathname === "/api/me")).toBe(false);
  });

  it("without sessionStorage the session is kept in memory for this page only (never localStorage)", async () => {
    const server = fakeServer();
    const { controller, persistent } = createAppAuth({
      env: ENV, getSessionStorage: () => { throw new DOMException("denied", "SecurityError"); }, fetchImpl: server.fetchImpl,
    });
    expect(persistent).toBe(false);
    await controller.signIn("agent-test@example.com", "correct-password");
    expect(controller.getState().status).toBe("authenticated");
  });

  it("without a browser configuration (or with a secret key) there is no client and nothing is sent", async () => {
    for (const env of [{}, { ...ENV, VITE_SUPABASE_PUBLISHABLE_KEY: "sb_secret_should_never_be_here" }]) {
      const server = fakeServer();
      const { controller } = createAppAuth({ env, getSessionStorage: () => new MemoryStorage(), fetchImpl: server.fetchImpl });
      await controller.start();
      expect(controller.getState()).toEqual({ status: "blocked", reason: "not_configured" });
      expect(server.calls).toHaveLength(0);
    }
  });
});
