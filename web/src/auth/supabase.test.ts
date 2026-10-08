// The real @supabase/supabase-js client as createAppAuth configures it (#54), against a fake Supabase Auth API and a
// fake /api/me. Proves the library keeps the session in sessionStorage only, restores it on reload, refreshes it, and
// signs out this session only. No network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_STORAGE_KEY, isAuthKey } from "./storage";
import type { AuthController } from "./controller";
import { createAppAuth } from "./supabase";
import { MemoryStorage } from "./testStorage";

const REF = "abcdefghijklmnopqrst";
const ENV = { VITE_SUPABASE_URL: `https://${REF}.supabase.co`, VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_synthetic_test" };
const AGENT = { user_id: "00000000-0000-4000-8000-0000000000c1", display_name: "Synthetic Agent", role: "agent", status: "active" };
const b64 = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
// A fixed default exp keeps the synthetic token identical however long a test runs (supabase-js reads expires_at).
const accessToken = (label: string, exp = 4102444800) =>
  `${b64({ alg: "ES256", typ: "JWT" })}.${b64({ sub: AGENT.user_id, aud: "authenticated", role: "authenticated", exp, label })}.c2lnbmF0dXJl`;
const sessionBody = (token: string, refresh: string, expiresIn = 3600) => ({
  access_token: token, token_type: "bearer", expires_in: expiresIn, expires_at: Math.floor(Date.now() / 1000) + expiresIn,
  refresh_token: refresh,
  user: { id: AGENT.user_id, aud: "authenticated", role: "authenticated", email: "agent-test@example.com", app_metadata: { role: "admin" }, user_metadata: { role: "admin" } },
});

function fakeServer() {
  const calls: Array<{ method: string; url: URL; authorization: string | null; body: string | null }> = [];
  const held: Array<() => void> = [];
  const state = {
    refreshOk: true, nextToken: accessToken("refreshed"), logoutStatus: 204, signIns: 0,
    me: (): Response => Response.json(AGENT),
    // #57: hold /logout or the refresh grant open until release() (the request is sent; its answer waits).
    holdLogout: false, holdRefresh: false, logoutsAnswered: 0,
    /** Called when a /logout request arrives: e.g. to look at the storage at that moment. */
    onLogout: () => {},
  };
  const hold = async () => { await new Promise<void>((resolve) => held.push(resolve)); };
  const release = () => held.splice(0).forEach((resolve) => resolve());
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://app.local");
    const headers = new Headers(init?.headers);
    calls.push({ method: init?.method ?? "GET", url, authorization: headers.get("authorization"), body: typeof init?.body === "string" ? init.body : null });
    if (url.pathname === "/api/me") return state.me();
    if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "password") {
      const { password } = JSON.parse(String(init?.body));
      if (password !== "correct-password") return Response.json({ code: 400, error_code: "invalid_credentials", msg: "Invalid login credentials" }, { status: 400 });
      state.signIns += 1;
      return Response.json(sessionBody(accessToken(state.signIns === 1 ? "signed-in" : `signed-in-${state.signIns}`), `refresh-signin-${state.signIns}`));
    }
    if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "refresh_token") {
      if (state.holdRefresh) await hold();
      return state.refreshOk
        ? Response.json(sessionBody(state.nextToken, "refresh-2"))
        : Response.json({ code: 400, error_code: "refresh_token_not_found", msg: "Invalid Refresh Token" }, { status: 400 });
    }
    if (url.pathname === "/auth/v1/logout") {
      state.onLogout();
      if (state.holdLogout) await hold();
      state.logoutsAnswered += 1;
      return state.logoutStatus === 204 ? new Response(null, { status: 204 }) : Response.json({ msg: "upstream error" }, { status: state.logoutStatus });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, state, release };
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

const app = (session: MemoryStorage, server: ReturnType<typeof fakeServer>, signOutTimeoutMs?: number) =>
  createAppAuth({ env: ENV, getSessionStorage: () => session, fetchImpl: server.fetchImpl, signOutTimeoutMs });
const authKeysIn = (session: MemoryStorage) => session.keys().filter(isAuthKey);
const storedToken = (session: MemoryStorage) => {
  const raw = session.getItem(AUTH_STORAGE_KEY);
  return raw ? (JSON.parse(raw) as { access_token: string }).access_token : null;
};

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

  describe("the stored session goes before the screen changes (#57), with the real client and /logout held open", () => {
    const disabled = () => Response.json({ error: "account_disabled" }, { status: 403 });
    const cases = {
      "account_disabled at sign-in": {
        setup: (server: ReturnType<typeof fakeServer>) => { server.state.me = disabled; },
        act: (c: AuthController) => c.signIn("agent-test@example.com", "correct-password"),
        final: { status: "blocked", reason: "account_disabled" },
        token: "signed-in", // the label of the session that must be revoked
      },
      "401 for a restored session": {
        setup: (server: ReturnType<typeof fakeServer>, session: MemoryStorage) => {
          session.setItem(AUTH_STORAGE_KEY, JSON.stringify(sessionBody(accessToken("stored"), "refresh-stored")));
          server.state.me = () => Response.json({ error: "unauthenticated" }, { status: 401 });
        },
        act: () => Promise.resolve(),
        final: { status: "anonymous", notice: "session_expired" },
        token: "stored",
      },
      "a normal logout": {
        setup: () => {},
        act: async (c: AuthController) => { await c.signIn("agent-test@example.com", "correct-password"); await c.signOut(); },
        final: { status: "anonymous", notice: "signed_out" },
        token: "signed-in",
      },
    } as const;

    it.each(Object.entries(cases))("%s", async (_name, test) => {
      const session = new MemoryStorage();
      session.setItem("unrelated-app-state", "keep");
      const server = fakeServer();
      server.state.holdLogout = true;
      let keysAtLogout: string[] | null = null;
      server.state.onLogout = () => { keysAtLogout = authKeysIn(session); };
      test.setup(server, session);
      const { controller } = app(session, server, 60_000);
      const seen: Array<{ status: string; keys: string[] }> = [];
      controller.subscribe(() => seen.push({ status: controller.getState().status, keys: authKeysIn(session) }));
      const started = controller.start();
      const acted = started.then(async () => { await test.act(controller); });
      await vi.waitFor(() => expect(controller.getState()).toEqual(test.final));

      // When the final screen first appeared, sessionStorage held no auth key, and the sign-out request had not answered.
      expect(seen.find((s) => s.status === test.final.status)?.keys).toEqual([]);
      await vi.waitFor(() => expect(keysAtLogout).not.toBeNull());
      expect(keysAtLogout).toEqual([]);
      expect(server.state.logoutsAnswered).toBe(0);
      // ... and the server is still asked to revoke the old session, this session only, with its own token.
      const logout = server.calls.find((c) => c.url.pathname === "/auth/v1/logout")!;
      // Compared by the synthetic token's label: its exp is minted when issued, so the whole string can differ by a second.
      const label = (authorization: string | null) => (authorization?.startsWith("Bearer ") ? JSON.parse(atob(authorization.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).label : null);
      expect([label(logout.authorization), logout.url.searchParams.get("scope")]).toEqual([test.token, "local"]);

      // Reload now, while /logout is still held: the login page, and no /api/me or token request at all.
      const reloadServer = fakeServer();
      const reloaded = app(session, reloadServer).controller;
      await reloaded.start();
      expect(reloaded.getState()).toEqual({ status: "anonymous" });
      expect(reloadServer.calls).toHaveLength(0);

      // The late answer changes nothing.
      server.release();
      await vi.waitFor(() => expect(server.state.logoutsAnswered).toBe(1));
      await acted;
      expect(session.keys()).toEqual(["unrelated-app-state"]);
      expect(controller.getState()).toEqual(test.final);
    });

    it("after the timeout, the old client's late refresh and sign-out neither restore it nor remove the new session", async () => {
      // A stored session that has expired: the old client starts refreshing it (held), the user signs out meanwhile
      // (the sign-out waits behind the refresh, so it times out), then signs in again with a fresh client.
      const session = new MemoryStorage();
      session.setItem(AUTH_STORAGE_KEY, JSON.stringify(sessionBody(accessToken("expired", Math.floor(Date.now() / 1000) - 60), "refresh-old", -60)));
      const server = fakeServer();
      server.state.holdRefresh = true;
      server.state.holdLogout = true;
      const { controller } = app(session, server, 30);
      void controller.start();
      await vi.waitFor(() => expect(server.calls.some((c) => c.url.searchParams.get("grant_type") === "refresh_token")).toBe(true));

      await controller.signOut(); // returns after the 30 ms timeout; the old client is still busy
      expect(controller.getState()).toEqual({ status: "anonymous", notice: "signed_out" });
      expect(authKeysIn(session)).toEqual([]);

      expect(await controller.signIn("agent-test@example.com", "correct-password")).toBeNull(); // sign-in race
      expect(controller.getState()).toEqual({ status: "authenticated", agent: AGENT });
      const fresh = accessToken("signed-in");
      expect(storedToken(session)).toBe(fresh);

      // Now the old client's refresh lands (a rotated old session), then its sign-out request goes out and is answered.
      server.state.holdLogout = false;
      server.release();
      await vi.waitFor(() => expect(server.state.logoutsAnswered).toBe(1));
      const logout = server.calls.find((c) => c.url.pathname === "/auth/v1/logout")!;
      expect(logout.authorization).toBe(`Bearer ${server.state.nextToken}`); // the old client revoked its own (refreshed) session
      await new Promise((r) => setTimeout(r, 10));
      expect(storedToken(session)).toBe(fresh); // the new session is intact; the refreshed old one never reached the store
      expect(authKeysIn(session)).toEqual([AUTH_STORAGE_KEY]);

      // A reload restores the new session only.
      const reloadServer = fakeServer();
      const reloaded = app(session, reloadServer).controller;
      await reloaded.start();
      expect(reloaded.getState()).toEqual({ status: "authenticated", agent: AGENT });
      expect(reloadServer.calls.map((c) => [c.url.pathname, c.authorization])).toEqual([["/api/me", `Bearer ${fresh}`]]);
    });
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
