// AuthController (#54, #57) against fake Supabase Auth clients and a fake /api. No network, no DOM.
//
// The fake models what supabase.ts builds: one persistent store shared by every client of the page (sessionStorage),
// and per client a view of it that detach() turns into a private copy for good (storage.ts SessionSlot). The real
// library against that storage is covered by supabase.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthController, classifyLoginError, parseAgent, protectedApiPath, type AuthBackend, type AuthSession, type AuthState } from "./controller";

const TOKEN = "header.payload-TOKEN-SECRET-VALUE.signature";
const NEW_TOKEN = "header.payload-REFRESHED-TOKEN.signature";
const AGENT = { user_id: "00000000-0000-4000-8000-0000000000c1", display_name: "Synthetic Agent", role: "agent", status: "active" };
const ORIGIN = "https://app.example";
// The page origin is injected (Node has no window); a short sign-out timeout keeps the tests fast.
const OPTIONS = { origin: ORIGIN, signOutTimeoutMs: 50 };

type Listener = (event: string, session: { access_token: string } | null) => void;
interface Store { token: string | null }

/**
 * Fake clients over one persistent store. Each client reads and writes the store until detach(); then a private copy.
 * With `hangSignOut`, sign-out requests wait until releaseSignOuts() (or forever).
 */
function fakeAuth(initial: string | null = null, store: Store = { token: initial }) {
  const pending: Array<() => void> = [];
  const fake = {
    store,
    clients: [] as ReturnType<typeof makeClient>[],
    hangSignOut: false,
    factory: (): AuthSession => makeClient(),
    get first() { return fake.clients[0]; },
    get current() { return fake.clients[fake.clients.length - 1]; },
    pendingSignOuts: () => pending.length,
    releaseSignOuts: () => pending.splice(0).forEach((release) => release()),
  };
  function makeClient() {
    let own: Store | null = null;
    const view = () => own ?? store;
    const listeners = new Set<Listener>();
    const emit = (event: string) => {
      const token = view().token;
      listeners.forEach((listener) => listener(event, token ? { access_token: token } : null));
    };
    const finishSignOut = () => {
      view().token = null;
      emit("SIGNED_OUT");
      return { error: null };
    };
    const backend = {
      getSession: vi.fn(async () => {
        const token = view().token;
        return { data: { session: token ? { access_token: token } : null }, error: null };
      }),
      signInWithPassword: vi.fn(async ({ password }: { email: string; password: string }) => {
        if (password === "correct-password") {
          view().token = TOKEN;
          return { data: { session: { access_token: TOKEN } }, error: null };
        }
        if (password === "offline") return { data: { session: null }, error: { name: "AuthRetryableFetchError", status: 0 } };
        return { data: { session: null }, error: { name: "AuthApiError", status: 400, code: "invalid_credentials", message: "Invalid login credentials" } };
      }),
      signOut: vi.fn(async (_options: { scope: "local" }) =>
        fake.hangSignOut ? new Promise<{ error: null }>((resolve) => pending.push(() => resolve(finishSignOut()))) : finishSignOut()),
      onAuthStateChange: vi.fn((callback: Listener) => {
        listeners.add(callback);
        return { data: { subscription: { unsubscribe: () => void listeners.delete(callback) } } };
      }),
    };
    const client = {
      backend: backend as AuthBackend & typeof backend,
      emit,
      /** The client's own session changes (a refresh, a failed refresh): in the store while attached, else private. */
      setToken: (value: string | null) => { view().token = value; },
      detach: vi.fn(() => {
        if (own) return;
        own = { token: store.token };
        store.token = null;
      }),
      dispose: vi.fn(),
    };
    fake.clients.push(client);
    return client;
  }
  return fake;
}

/** /api routes: /api/me answers `me`; anything else answers `other`. Records each request. */
function fakeApi(me: () => Response | Promise<Response>, other: () => Response | Promise<Response> = () => Response.json({ status: "ok" })) {
  const requests: Array<{ path: string; headers: Headers; init?: RequestInit }> = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    requests.push({ path, headers: new Headers(init?.headers), init });
    return path === "/api/me" ? me() : other();
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, requests };
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const states = (controller: AuthController) => {
  const seen: AuthState["status"][] = [];
  controller.subscribe(() => seen.push(controller.getState().status));
  return seen;
};
/** What the store held at each state change, in order: proves what a reload would have found at that moment. */
const storedAtEachState = (controller: AuthController, store: Store) => {
  const seen: Array<{ status: AuthState["status"]; stored: string | null }> = [];
  controller.subscribe(() => seen.push({ status: controller.getState().status, stored: store.token }));
  return seen;
};

let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
  }
});
afterEach(() => {
  // No path may write a token to the console.
  expect(logs.join("\n")).not.toMatch(/TOKEN/);
  vi.restoreAllMocks();
});

describe("start", () => {
  it("without configuration: blocked, and nothing can be sent", async () => {
    const api = fakeApi(() => json(AGENT));
    const controller = new AuthController(null, api.fetchImpl, OPTIONS);
    await controller.start();
    expect(controller.getState()).toEqual({ status: "blocked", reason: "not_configured" });
    expect(await controller.signIn("a@example.com", "x")).toBe("not_configured");
    expect(await controller.authorizedFetch("/api/needs-analysis")).toBeNull();
    expect(api.requests).toHaveLength(0);
  });

  it("with no stored session: the login page, and no /api/me call", async () => {
    const api = fakeApi(() => json(AGENT));
    const controller = new AuthController(fakeAuth().factory, api.fetchImpl, OPTIONS);
    expect(controller.getState()).toEqual({ status: "loading" });
    await controller.start();
    expect(controller.getState()).toEqual({ status: "anonymous" });
    expect(api.requests).toHaveLength(0);
  });

  it("with a stored session (a reload in the same tab): /api/me with the Bearer token, then the app", async () => {
    let release!: () => void;
    const api = fakeApi(() => new Promise<Response>((resolve) => { release = () => resolve(json(AGENT)); }));
    const controller = new AuthController(fakeAuth(TOKEN).factory, api.fetchImpl, OPTIONS);
    const started = controller.start();
    await vi.waitFor(() => expect(api.requests).toHaveLength(1));
    expect(controller.getState()).toEqual({ status: "loading" }); // nothing of the app before /api/me answers
    release();
    await started;
    expect(controller.getState()).toEqual({ status: "authenticated", agent: AGENT });
    expect(api.requests[0].headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(api.requests[0].path).toBe("/api/me"); // no token in the URL
    await controller.start(); // a second start (StrictMode) does nothing
    expect(api.requests).toHaveLength(1);
  });
});

describe("sign-in", () => {
  it("valid credentials: /api/me, then the agent the server returned", async () => {
    const fake = fakeAuth();
    const api = fakeApi(() => json(AGENT));
    const controller = new AuthController(fake.factory, api.fetchImpl, OPTIONS);
    await controller.start();
    const seen = states(controller);
    expect(await controller.signIn(" agent@example.com ", "correct-password")).toBeNull();
    expect(fake.first.backend.signInWithPassword).toHaveBeenCalledWith({ email: "agent@example.com", password: "correct-password" });
    expect(seen).toEqual(["loading", "authenticated"]);
    expect(controller.getState()).toEqual({ status: "authenticated", agent: AGENT });
    expect(fake.store.token).toBe(TOKEN);
  });

  it("bad credentials: one generic error, no /api/me call, still on the login page", async () => {
    const api = fakeApi(() => json(AGENT));
    const controller = new AuthController(fakeAuth().factory, api.fetchImpl, OPTIONS);
    await controller.start();
    expect(await controller.signIn("agent@example.com", "wrong")).toBe("invalid");
    expect(await controller.signIn("", "x")).toBe("empty");
    expect(await controller.signIn("agent@example.com", "")).toBe("empty");
    expect(await controller.signIn("agent@example.com", "offline")).toBe("unavailable");
    expect(controller.getState()).toEqual({ status: "anonymous" });
    expect(api.requests).toHaveLength(0);
  });

  it("classifies Supabase errors as invalid or unavailable only", () => {
    expect(classifyLoginError({ name: "AuthApiError", status: 400, code: "invalid_credentials" })).toBe("invalid");
    expect(classifyLoginError({ name: "AuthApiError", status: 400, code: "email_not_confirmed" })).toBe("invalid");
    expect(classifyLoginError({ name: "AuthApiError", status: 422 })).toBe("invalid");
    expect(classifyLoginError({ name: "AuthApiError", status: 429 })).toBe("unavailable");
    expect(classifyLoginError({ name: "AuthApiError", status: 503 })).toBe("unavailable");
    expect(classifyLoginError({ name: "AuthRetryableFetchError", status: 0 })).toBe("unavailable");
    expect(classifyLoginError(new TypeError("Failed to fetch"))).toBe("unavailable");
  });

  it.each([
    ["no_profile", "no_profile"],
    ["account_disabled", "account_disabled"],
    ["forbidden", "forbidden"],
    ["something_else", "forbidden"],
  ])("a 403 %s from /api/me signs out (this session only) and blocks as %s", async (code, reason) => {
    const fake = fakeAuth();
    const controller = new AuthController(fake.factory, fakeApi(() => json({ error: code }, 403)).fetchImpl, OPTIONS);
    await controller.start();
    await controller.signIn("agent@example.com", "correct-password");
    expect(controller.getState()).toEqual({ status: "blocked", reason });
    expect(fake.first.backend.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(fake.first.detach).toHaveBeenCalled();
    expect(fake.store.token).toBeNull();
    controller.backToLogin();
    expect(controller.getState()).toEqual({ status: "anonymous" });
  });

  it("a 401 from /api/me signs out and returns to login", async () => {
    const fake = fakeAuth();
    const controller = new AuthController(fake.factory, fakeApi(() => json({ error: "unauthenticated" }, 401)).fetchImpl, OPTIONS);
    await controller.start();
    await controller.signIn("agent@example.com", "correct-password");
    expect(controller.getState()).toEqual({ status: "anonymous", notice: "session_expired" });
    expect(fake.first.backend.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(fake.store.token).toBeNull();
  });

  it("a 503 (auth_unavailable / auth_not_configured) or a network failure keeps the session and offers a retry", async () => {
    for (const reply of [() => json({ error: "auth_unavailable" }, 503), () => json({ error: "auth_not_configured" }, 503), () => Promise.reject(new TypeError("offline"))]) {
      const fake = fakeAuth();
      let answer: () => Response | Promise<Response> = reply;
      const controller = new AuthController(fake.factory, fakeApi(() => answer()).fetchImpl, OPTIONS);
      await controller.start();
      await controller.signIn("agent@example.com", "correct-password");
      expect(controller.getState()).toEqual({ status: "blocked", reason: "unavailable" });
      expect(fake.first.backend.signOut).not.toHaveBeenCalled();
      expect(fake.first.detach).not.toHaveBeenCalled();
      expect(fake.store.token).toBe(TOKEN);
      answer = () => json(AGENT);
      await controller.retry();
      expect(controller.getState()).toEqual({ status: "authenticated", agent: AGENT });
    }
  });
});

describe("identity comes only from /api/me", () => {
  it("rejects a /api/me body that is not exactly an active agent, and drops extra fields", async () => {
    expect(parseAgent({ ...AGENT, email: "agent@example.com", created_at: "x", app_metadata: { role: "admin" } })).toEqual(AGENT);
    for (const body of [
      { ...AGENT, role: "superuser" }, { ...AGENT, status: "disabled" }, { ...AGENT, user_id: "admin" }, { ...AGENT, display_name: "" },
      null, [], "agent",
    ]) {
      expect(parseAgent(body), JSON.stringify(body)).toBeNull();
    }
    const controller = new AuthController(fakeAuth(TOKEN).factory, fakeApi(() => json({ ...AGENT, role: "superuser" })).fetchImpl, OPTIONS);
    await controller.start();
    expect(controller.getState()).toEqual({ status: "blocked", reason: "unavailable" });
  });

  it("ignores roles in the Supabase session: only the server's answer counts", async () => {
    const fake = fakeAuth(TOKEN);
    const controller = new AuthController(fake.factory, fakeApi(() => json(AGENT)).fetchImpl, OPTIONS);
    fake.first.backend.getSession.mockResolvedValue({
      data: { session: { access_token: TOKEN, user: { user_metadata: { role: "admin" }, app_metadata: { role: "admin" } } } as never },
      error: null,
    });
    await controller.start();
    expect(controller.getState()).toMatchObject({ status: "authenticated", agent: { role: "agent" } });
  });
});

describe("sign-out and session changes", () => {
  it("signOut ends this session only, removes the stored session and shows the login page at once", async () => {
    const fake = fakeAuth(TOKEN);
    const controller = new AuthController(fake.factory, fakeApi(() => json(AGENT)).fetchImpl, OPTIONS);
    await controller.start();
    const seen = states(controller);
    await controller.signOut();
    expect(fake.first.backend.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect([fake.first.detach.mock.calls.length, fake.first.dispose.mock.calls.length]).toEqual([1, 1]);
    expect(fake.store.token).toBeNull();
    expect(controller.getState()).toEqual({ status: "anonymous", notice: "signed_out" });
    expect(seen).toEqual(["anonymous"]); // no flash from the retired client's own SIGNED_OUT event
    expect(fake.clients).toHaveLength(2); // a fresh client for the next sign-in
  });

  it("still removes the stored session when the sign-out request fails (offline)", async () => {
    const fake = fakeAuth(TOKEN);
    const controller = new AuthController(fake.factory, fakeApi(() => json(AGENT)).fetchImpl, OPTIONS);
    fake.first.backend.signOut.mockRejectedValueOnce(new TypeError("offline"));
    await controller.start();
    await controller.signOut();
    expect(fake.store.token).toBeNull();
    expect(controller.getState()).toEqual({ status: "anonymous", notice: "signed_out" });
  });

  it("an expired session (refresh failed, SIGNED_OUT from the client) returns to login", async () => {
    const fake = fakeAuth(TOKEN);
    const controller = new AuthController(fake.factory, fakeApi(() => json(AGENT)).fetchImpl, OPTIONS);
    await controller.start();
    fake.first.setToken(null);
    fake.first.emit("SIGNED_OUT");
    await vi.waitFor(() => expect(controller.getState()).toEqual({ status: "anonymous", notice: "session_expired" }));
  });

  it("a SIGNED_OUT broadcast from another tab is ignored while this tab still has its own session", async () => {
    const fake = fakeAuth(TOKEN);
    const controller = new AuthController(fake.factory, fakeApi(() => json(AGENT)).fetchImpl, OPTIONS);
    await controller.start();
    fake.first.emit("SIGNED_OUT"); // supabase-js BroadcastChannel: the other tab signed out; this tab's storage is intact
    await new Promise((r) => setTimeout(r, 10));
    expect(controller.getState()).toEqual({ status: "authenticated", agent: AGENT }); // no "signed out" UI that a reload would undo
    expect(fake.first.backend.getSession).toHaveBeenCalledTimes(2); // checked this tab's own session
  });

  it("a refreshed token needs no /api/me call and is used by the next request", async () => {
    const fake = fakeAuth(TOKEN);
    const api = fakeApi(() => json(AGENT));
    const controller = new AuthController(fake.factory, api.fetchImpl, OPTIONS);
    await controller.start();
    fake.first.setToken(NEW_TOKEN);
    fake.first.emit("TOKEN_REFRESHED");
    expect(api.requests).toHaveLength(1);
    await controller.authorizedFetch("/api/needs-analysis", { method: "POST" });
    expect(api.requests[1].headers.get("authorization")).toBe(`Bearer ${NEW_TOKEN}`);
    expect(controller.getState().status).toBe("authenticated");
  });
});

describe("authorizedFetch", () => {
  const signedIn = async (other: () => Response) => {
    const fake = fakeAuth(TOKEN);
    const api = fakeApi(() => json(AGENT), other);
    const controller = new AuthController(fake.factory, api.fetchImpl, OPTIONS);
    await controller.start();
    return { fake, ...api, controller };
  };

  it("adds the Bearer header, keeps the caller's headers and body, and puts nothing in the URL", async () => {
    const { controller, requests } = await signedIn(() => json({ status: "ok" }));
    await controller.authorizedFetch("/api/needs-analysis", { method: "POST", headers: { "content-type": "application/json" }, body: "{\"text\":\"x\"}" });
    const sent = requests[1];
    expect(sent.path).toBe("/api/needs-analysis");
    expect(sent.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(sent.headers.get("content-type")).toBe("application/json");
    expect(sent.init?.body).toBe("{\"text\":\"x\"}");
  });

  it("sends nothing without a session", async () => {
    const { controller, requests, fake } = await signedIn(() => json({ status: "ok" }));
    fake.first.setToken(null);
    expect(await controller.authorizedFetch("/api/needs-analysis", { method: "POST" })).toBeNull();
    expect(requests).toHaveLength(1); // only the initial /api/me
    expect(controller.getState()).toEqual({ status: "anonymous", notice: "session_expired" });
  });

  it("refuses to send the token anywhere but this app's /api/ routes", async () => {
    const { controller, requests } = await signedIn(() => json({ status: "ok" }));
    for (const path of ["https://evil.example/api/x", "//evil.example/api/x", "/other", "api/me"]) {
      await expect(controller.authorizedFetch(path), path).rejects.toThrow();
    }
    expect(requests).toHaveLength(1);
  });

  it("401 returns to login; 403 account_disabled blocks; 503 leaves the session alone", async () => {
    const unauthenticated = await signedIn(() => json({ status: "error", error: "unauthenticated" }, 401));
    expect((await unauthenticated.controller.authorizedFetch("/api/needs-analysis"))?.status).toBe(401);
    expect(unauthenticated.controller.getState()).toEqual({ status: "anonymous", notice: "session_expired" });

    const disabled = await signedIn(() => json({ status: "error", error: "account_disabled" }, 403));
    expect((await disabled.controller.authorizedFetch("/api/needs-analysis"))?.status).toBe(403);
    expect(disabled.controller.getState()).toEqual({ status: "blocked", reason: "account_disabled" });
    expect(disabled.fake.first.backend.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(disabled.fake.store.token).toBeNull();

    const outage = await signedIn(() => json({ status: "error", error: "auth_unavailable" }, 503));
    const response = await outage.controller.authorizedFetch("/api/needs-analysis");
    expect(await response?.json()).toEqual({ status: "error", error: "auth_unavailable" }); // body still readable
    expect(outage.controller.getState().status).toBe("authenticated");
    expect(outage.fake.first.backend.signOut).not.toHaveBeenCalled();
    expect(outage.fake.store.token).toBe(TOKEN);
  });
});

describe("hardening (#54 review)", () => {
  it("A. logout leaves the app at once; a sign-out request that never answers is cut off after the timeout", async () => {
    const fake = fakeAuth(TOKEN);
    fake.hangSignOut = true;
    const controller = new AuthController(fake.factory, fakeApi(() => json(AGENT)).fetchImpl, OPTIONS);
    await controller.start();
    const done = controller.signOut();
    expect(controller.getState()).toEqual({ status: "anonymous", notice: "signed_out" }); // synchronously
    expect(fake.store.token).toBeNull(); // ... with the stored session already gone
    await done; // resolves after the 50 ms timeout, not never
    expect(fake.first.backend.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(fake.pendingSignOuts()).toBe(1);
  });

  it("B. a 401 / 403 refusal leaves the app at once, even when the sign-out request hangs", async () => {
    for (const [status, body, expected] of [
      [401, { status: "error", error: "unauthenticated" }, { status: "anonymous", notice: "session_expired" }],
      [403, { status: "error", error: "account_disabled" }, { status: "blocked", reason: "account_disabled" }],
    ] as const) {
      const fake = fakeAuth(TOKEN);
      fake.hangSignOut = true;
      const controller = new AuthController(fake.factory, fakeApi(() => json(AGENT), () => json(body, status)).fetchImpl, OPTIONS);
      await controller.start();
      const pending = controller.authorizedFetch("/api/needs-analysis", { method: "POST" });
      await vi.waitFor(() => expect(controller.getState()).toEqual(expected)); // before the 50 ms sign-out timeout
      expect(fake.store.token).toBeNull();
      expect((await pending)?.status).toBe(status);
      expect(controller.getState()).toEqual(expected);
    }
    // The same at start-up: /api/me 401 with a hanging sign-out shows the login page at once.
    const fake = fakeAuth(TOKEN);
    fake.hangSignOut = true;
    const controller = new AuthController(fake.factory, fakeApi(() => json({ error: "unauthenticated" }, 401)).fetchImpl, OPTIONS);
    void controller.start();
    await vi.waitFor(() => expect(controller.getState()).toEqual({ status: "anonymous", notice: "session_expired" }), { timeout: 40, interval: 2 });
  });

  it("C. a caller-supplied Authorization header is replaced by the current session's token", async () => {
    const api = fakeApi(() => json(AGENT));
    const controller = new AuthController(fakeAuth(TOKEN).factory, api.fetchImpl, OPTIONS);
    await controller.start();
    await controller.authorizedFetch("/api/needs-analysis", { headers: { Authorization: "Bearer attacker-chosen", "x-other": "kept" } });
    await controller.authorizedFetch("/api/needs-analysis", { headers: new Headers([["authorization", "Basic xyz"]]) });
    expect(api.requests.slice(1).map((r) => r.headers.get("authorization"))).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
    expect(api.requests[1].headers.get("x-other")).toBe("kept");
  });

  it("D. a refusal for a request sent under session A does not end session B", async () => {
    const fake = fakeAuth(TOKEN);
    let answerA!: (r: Response) => void;
    let calls = 0;
    const api = fakeApi(() => json(AGENT), () => {
      calls += 1;
      return calls === 1 ? new Promise<Response>((resolve) => { answerA = resolve; }) : json({ status: "ok" });
    });
    const controller = new AuthController(fake.factory, api.fetchImpl, OPTIONS);
    await controller.start();
    const requestA = controller.authorizedFetch("/api/needs-analysis", { method: "POST" });
    await vi.waitFor(() => expect(answerA).toBeTypeOf("function"));
    await controller.signOut(); // A signs out ...
    expect(await controller.signIn("b@example.com", "correct-password")).toBeNull(); // ... B signs in
    expect(controller.getState().status).toBe("authenticated");
    answerA(json({ status: "error", error: "account_disabled" }, 403)); // A's old request is refused late
    expect((await requestA)?.status).toBe(403); // the caller still gets the response
    expect(controller.getState().status).toBe("authenticated"); // B is untouched
    expect(fake.current.backend.signOut).not.toHaveBeenCalled();
    expect(fake.store.token).toBe(TOKEN);
  });

  it("E. only normalized same-origin /api/ paths may carry the token", async () => {
    expect(protectedApiPath("/api/needs-analysis", ORIGIN)).toBe("/api/needs-analysis");
    expect(protectedApiPath("/api/me?x=1", ORIGIN)).toBe("/api/me?x=1");
    expect(protectedApiPath("/api/a/../me", ORIGIN)).toBe("/api/me"); // still under /api/ after normalization
    for (const path of [
      "/api/../x", "/api/%2e%2e/x", "/api/%2E%2E/%2E%2E/x", String.raw`/api\..\x`, "//evil.example/api/x", String.raw`/\evil.example/api/x`,
      "https://evil.example/api/x", `${ORIGIN}/api/me`, "javascript:alert(1)", "data:text/plain,x", "api/me", "/other", "",
    ]) {
      expect(protectedApiPath(path, ORIGIN), path).toBeNull();
    }
    expect(protectedApiPath("/api/me", null)).toBeNull(); // no known origin: nothing is sent
    const api = fakeApi(() => json(AGENT));
    const controller = new AuthController(fakeAuth(TOKEN).factory, api.fetchImpl, OPTIONS);
    await controller.start();
    await expect(controller.authorizedFetch("/api/../x")).rejects.toThrow();
    await controller.authorizedFetch("/api/a/../needs-analysis");
    expect(api.requests.map((r) => r.path)).toEqual(["/api/me", "/api/needs-analysis"]);
  });
});

describe("the stored session goes before any refusal or sign-out is shown (#57)", () => {
  // Every case holds the sign-out request open: nothing here passes by waiting for it.
  const triggers = {
    "account_disabled from /api/me at start-up": {
      api: () => fakeApi(() => json({ error: "account_disabled" }, 403)),
      act: (c: AuthController) => c.start(),
      final: { status: "blocked", reason: "account_disabled" },
    },
    "401 from /api/me at start-up": {
      api: () => fakeApi(() => json({ error: "unauthenticated" }, 401)),
      act: (c: AuthController) => c.start(),
      final: { status: "anonymous", notice: "session_expired" },
    },
    "account_disabled from a protected API call": {
      api: () => fakeApi(() => json(AGENT), () => json({ status: "error", error: "account_disabled" }, 403)),
      act: async (c: AuthController) => { await c.start(); await c.authorizedFetch("/api/needs-analysis", { method: "POST" }); },
      final: { status: "blocked", reason: "account_disabled" },
    },
    "401 from a protected API call": {
      api: () => fakeApi(() => json(AGENT), () => json({ status: "error", error: "unauthenticated" }, 401)),
      act: async (c: AuthController) => { await c.start(); await c.authorizedFetch("/api/needs-analysis", { method: "POST" }); },
      final: { status: "anonymous", notice: "session_expired" },
    },
    "a normal logout": {
      api: () => fakeApi(() => json(AGENT)),
      act: async (c: AuthController) => { await c.start(); await c.signOut(); },
      final: { status: "anonymous", notice: "signed_out" },
    },
  } as const;

  it.each(Object.entries(triggers))("%s: nothing stored when the screen changes; an immediate reload shows login without /api/me", async (_name, trigger) => {
    const fake = fakeAuth(TOKEN);
    fake.hangSignOut = true;
    const controller = new AuthController(fake.factory, trigger.api().fetchImpl, { ...OPTIONS, signOutTimeoutMs: 60_000 });
    const seen = storedAtEachState(controller, fake.store);
    void trigger.act(controller);
    await vi.waitFor(() => expect(controller.getState()).toEqual(trigger.final));
    // The first time the final screen was shown, the store was already empty, and the revocation is still pending.
    const shown = seen.find((s) => s.status === trigger.final.status)!;
    expect(shown.stored).toBeNull();
    expect(fake.pendingSignOuts()).toBe(1);
    expect(fake.first.backend.signOut).toHaveBeenCalledWith({ scope: "local" });

    // Reload now, while the sign-out request still hangs: a new page over the same store.
    const reloadApi = fakeApi(() => json(AGENT));
    const reloaded = new AuthController(fakeAuth(null, fake.store).factory, reloadApi.fetchImpl, OPTIONS);
    await reloaded.start();
    expect(reloaded.getState()).toEqual({ status: "anonymous" });
    expect(reloadApi.requests).toHaveLength(0); // no /api/me

    fake.releaseSignOuts(); // the late answer changes nothing
    expect(fake.store.token).toBeNull();
    expect(controller.getState()).toEqual(trigger.final);
  });

  it("after the timeout, a late sign-out or refresh of the old client neither removes the new session nor restores the old one", async () => {
    const fake = fakeAuth(TOKEN);
    fake.hangSignOut = true;
    const api = fakeApi(() => json(AGENT));
    const controller = new AuthController(fake.factory, api.fetchImpl, OPTIONS);
    await controller.start();
    await controller.signOut(); // returns after the 50 ms timeout; the request still hangs
    expect(fake.pendingSignOuts()).toBe(1);
    expect(await controller.signIn("b@example.com", "correct-password")).toBeNull();
    expect(fake.current).not.toBe(fake.first); // signed in with a fresh client
    expect(fake.store.token).toBe(TOKEN);

    fake.first.setToken(NEW_TOKEN); // the old client's refresh lands late ...
    fake.first.emit("TOKEN_REFRESHED");
    fake.releaseSignOuts(); // ... and so does its sign-out (which clears and emits SIGNED_OUT)
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.store.token).toBe(TOKEN); // the new session is intact; the old one never came back
    expect(controller.getState()).toEqual({ status: "authenticated", agent: AGENT });
    expect(fake.first.dispose).toHaveBeenCalled();
  });

  it("a refresh of the old client racing the refusal stays private", async () => {
    const fake = fakeAuth(TOKEN);
    fake.hangSignOut = true;
    const controller = new AuthController(fake.factory, fakeApi(() => json({ error: "account_disabled" }, 403)).fetchImpl, OPTIONS);
    await controller.start();
    expect(controller.getState()).toEqual({ status: "blocked", reason: "account_disabled" });
    fake.first.setToken(NEW_TOKEN); // a refresh that was already in flight completes now
    expect(fake.store.token).toBeNull();
    const reloadApi = fakeApi(() => json(AGENT));
    const reloaded = new AuthController(fakeAuth(null, fake.store).factory, reloadApi.fetchImpl, OPTIONS);
    await reloaded.start();
    expect([reloaded.getState().status, reloadApi.requests.length]).toEqual(["anonymous", 0]);
  });

  it("a sign-in while the old sign-out request still hangs goes through a fresh client and is kept", async () => {
    const fake = fakeAuth(TOKEN);
    fake.hangSignOut = true;
    const controller = new AuthController(fake.factory, fakeApi(() => json(AGENT)).fetchImpl, { ...OPTIONS, signOutTimeoutMs: 60_000 });
    await controller.start();
    const ending = controller.signOut(); // not awaited: the request hangs
    expect(await controller.signIn("b@example.com", "correct-password")).toBeNull();
    expect(fake.first.backend.signInWithPassword).not.toHaveBeenCalled();
    expect(fake.clients[1].backend.signInWithPassword).toHaveBeenCalledTimes(1);
    expect(fake.store.token).toBe(TOKEN);
    fake.releaseSignOuts();
    await ending;
    expect(fake.store.token).toBe(TOKEN);
    expect(controller.getState()).toEqual({ status: "authenticated", agent: AGENT });
  });
});
