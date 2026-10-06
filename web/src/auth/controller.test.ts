// AuthController (#54) against a fake Supabase Auth client and a fake /api. No network, no DOM.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthController, classifyLoginError, parseAgent, protectedApiPath, type AuthBackend, type AuthState } from "./controller";

const TOKEN = "header.payload-TOKEN-SECRET-VALUE.signature";
const NEW_TOKEN = "header.payload-REFRESHED-TOKEN.signature";
const AGENT = { user_id: "00000000-0000-4000-8000-0000000000c1", display_name: "Synthetic Agent", role: "agent", status: "active" };
const ORIGIN = "https://app.example";
// The page origin is injected (Node has no window); a short sign-out timeout keeps the tests fast.
const OPTIONS = { origin: ORIGIN, signOutTimeoutMs: 50 };

type Listener = (event: string, session: { access_token: string } | null) => void;

function fakeBackend(initial: string | null = null) {
  let token = initial;
  const listeners: Listener[] = [];
  const emit = (event: string) => listeners.forEach((l) => l(event, token ? { access_token: token } : null));
  const backend = {
    getSession: vi.fn(async () => ({ data: { session: token ? { access_token: token } : null }, error: null })),
    signInWithPassword: vi.fn(async ({ password }: { email: string; password: string }) => {
      if (password === "correct-password") {
        token = TOKEN;
        return { data: { session: { access_token: TOKEN } }, error: null };
      }
      if (password === "offline") return { data: { session: null }, error: { name: "AuthRetryableFetchError", status: 0 } };
      return { data: { session: null }, error: { name: "AuthApiError", status: 400, code: "invalid_credentials", message: "Invalid login credentials" } };
    }),
    signOut: vi.fn(async () => {
      token = null;
      emit("SIGNED_OUT");
      return { error: null };
    }),
    onAuthStateChange: vi.fn((callback: Listener) => {
      listeners.push(callback);
      return { data: { subscription: { unsubscribe: () => {} } } };
    }),
  };
  return {
    backend: backend as AuthBackend & typeof backend,
    emit,
    setToken: (value: string | null) => { token = value; },
  };
}

/** /api routes: /api/me answers `me`; anything else answers `other`. Records each request. */
function fakeApi(me: () => Response | Promise<Response>, other: () => Response = () => Response.json({ status: "ok" })) {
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
    const controller = new AuthController(null, api.fetchImpl, () => {}, OPTIONS);
    await controller.start();
    expect(controller.getState()).toEqual({ status: "blocked", reason: "not_configured" });
    expect(await controller.signIn("a@example.com", "x")).toBe("not_configured");
    expect(await controller.authorizedFetch("/api/needs-analysis")).toBeNull();
    expect(api.requests).toHaveLength(0);
  });

  it("with no stored session: the login page, and no /api/me call", async () => {
    const api = fakeApi(() => json(AGENT));
    const controller = new AuthController(fakeBackend().backend, api.fetchImpl, () => {}, OPTIONS);
    expect(controller.getState()).toEqual({ status: "loading" });
    await controller.start();
    expect(controller.getState()).toEqual({ status: "anonymous" });
    expect(api.requests).toHaveLength(0);
  });

  it("with a stored session (a reload in the same tab): /api/me with the Bearer token, then the app", async () => {
    let release!: () => void;
    const api = fakeApi(() => new Promise<Response>((resolve) => { release = () => resolve(json(AGENT)); }));
    const controller = new AuthController(fakeBackend(TOKEN).backend, api.fetchImpl, () => {}, OPTIONS);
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
    const { backend } = fakeBackend();
    const api = fakeApi(() => json(AGENT));
    const controller = new AuthController(backend, api.fetchImpl, () => {}, OPTIONS);
    await controller.start();
    const seen = states(controller);
    expect(await controller.signIn(" agent@example.com ", "correct-password")).toBeNull();
    expect(backend.signInWithPassword).toHaveBeenCalledWith({ email: "agent@example.com", password: "correct-password" });
    expect(seen).toEqual(["loading", "authenticated"]);
    expect(controller.getState()).toEqual({ status: "authenticated", agent: AGENT });
  });

  it("bad credentials: one generic error, no /api/me call, still on the login page", async () => {
    const api = fakeApi(() => json(AGENT));
    const controller = new AuthController(fakeBackend().backend, api.fetchImpl, () => {}, OPTIONS);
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
    const { backend } = fakeBackend();
    const clear = vi.fn();
    const controller = new AuthController(backend, fakeApi(() => json({ error: code }, 403)).fetchImpl, clear, OPTIONS);
    await controller.start();
    await controller.signIn("agent@example.com", "correct-password");
    expect(controller.getState()).toEqual({ status: "blocked", reason });
    expect(backend.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(clear).toHaveBeenCalled();
    controller.backToLogin();
    expect(controller.getState()).toEqual({ status: "anonymous" });
  });

  it("a 401 from /api/me signs out and returns to login", async () => {
    const { backend } = fakeBackend();
    const controller = new AuthController(backend, fakeApi(() => json({ error: "unauthenticated" }, 401)).fetchImpl, () => {}, OPTIONS);
    await controller.start();
    await controller.signIn("agent@example.com", "correct-password");
    expect(controller.getState()).toEqual({ status: "anonymous", notice: "session_expired" });
    expect(backend.signOut).toHaveBeenCalledWith({ scope: "local" });
  });

  it("a 503 (auth_unavailable / auth_not_configured) or a network failure keeps the session and offers a retry", async () => {
    for (const reply of [() => json({ error: "auth_unavailable" }, 503), () => json({ error: "auth_not_configured" }, 503), () => Promise.reject(new TypeError("offline"))]) {
      const { backend } = fakeBackend();
      const clear = vi.fn();
      let answer: () => Response | Promise<Response> = reply;
      const controller = new AuthController(backend, fakeApi(() => answer()).fetchImpl, clear, OPTIONS);
      await controller.start();
      await controller.signIn("agent@example.com", "correct-password");
      expect(controller.getState()).toEqual({ status: "blocked", reason: "unavailable" });
      expect(backend.signOut).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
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
    const controller = new AuthController(fakeBackend(TOKEN).backend, fakeApi(() => json({ ...AGENT, role: "superuser" })).fetchImpl, () => {}, OPTIONS);
    await controller.start();
    expect(controller.getState()).toEqual({ status: "blocked", reason: "unavailable" });
  });

  it("ignores roles in the Supabase session: only the server's answer counts", async () => {
    const { backend } = fakeBackend(TOKEN);
    backend.getSession.mockResolvedValue({
      data: { session: { access_token: TOKEN, user: { user_metadata: { role: "admin" }, app_metadata: { role: "admin" } } } as never },
      error: null,
    });
    const controller = new AuthController(backend, fakeApi(() => json(AGENT)).fetchImpl, () => {}, OPTIONS);
    await controller.start();
    expect(controller.getState()).toMatchObject({ status: "authenticated", agent: { role: "agent" } });
  });
});

describe("sign-out and session changes", () => {
  it("signOut ends this session only, clears the stored keys and shows the login page", async () => {
    const { backend } = fakeBackend(TOKEN);
    const clear = vi.fn();
    const controller = new AuthController(backend, fakeApi(() => json(AGENT)).fetchImpl, clear, OPTIONS);
    await controller.start();
    const seen = states(controller);
    await controller.signOut();
    expect(backend.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(clear).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toEqual({ status: "anonymous", notice: "signed_out" });
    // The app goes at once (loading), then the login page; no flash from the client's own SIGNED_OUT event.
    expect(seen).toEqual(["loading", "anonymous"]);
  });

  it("still clears the stored keys when the sign-out request fails (offline)", async () => {
    const { backend } = fakeBackend(TOKEN);
    backend.signOut.mockRejectedValueOnce(new TypeError("offline"));
    const clear = vi.fn();
    const controller = new AuthController(backend, fakeApi(() => json(AGENT)).fetchImpl, clear, OPTIONS);
    await controller.start();
    await controller.signOut();
    expect(clear).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toEqual({ status: "anonymous", notice: "signed_out" });
  });

  it("an expired session (refresh failed, SIGNED_OUT from the client) returns to login", async () => {
    const fake = fakeBackend(TOKEN);
    const controller = new AuthController(fake.backend, fakeApi(() => json(AGENT)).fetchImpl, () => {}, OPTIONS);
    await controller.start();
    fake.setToken(null);
    fake.emit("SIGNED_OUT");
    await vi.waitFor(() => expect(controller.getState()).toEqual({ status: "anonymous", notice: "session_expired" }));
  });

  it("a SIGNED_OUT broadcast from another tab is ignored while this tab still has its own session", async () => {
    const fake = fakeBackend(TOKEN);
    const controller = new AuthController(fake.backend, fakeApi(() => json(AGENT)).fetchImpl, () => {}, OPTIONS);
    await controller.start();
    fake.emit("SIGNED_OUT"); // supabase-js BroadcastChannel: the other tab signed out; this tab's storage is intact
    await new Promise((r) => setTimeout(r, 10));
    expect(controller.getState()).toEqual({ status: "authenticated", agent: AGENT }); // no "signed out" UI that a reload would undo
    expect(fake.backend.getSession).toHaveBeenCalledTimes(2); // checked this tab's own session
  });

  it("a refreshed token needs no /api/me call and is used by the next request", async () => {
    const fake = fakeBackend(TOKEN);
    const api = fakeApi(() => json(AGENT));
    const controller = new AuthController(fake.backend, api.fetchImpl, () => {}, OPTIONS);
    await controller.start();
    fake.setToken(NEW_TOKEN);
    fake.emit("TOKEN_REFRESHED");
    expect(api.requests).toHaveLength(1);
    await controller.authorizedFetch("/api/needs-analysis", { method: "POST" });
    expect(api.requests[1].headers.get("authorization")).toBe(`Bearer ${NEW_TOKEN}`);
    expect(controller.getState().status).toBe("authenticated");
  });
});

describe("authorizedFetch", () => {
  const signedIn = async (other: () => Response) => {
    const fake = fakeBackend(TOKEN);
    const api = fakeApi(() => json(AGENT), other);
    const controller = new AuthController(fake.backend, api.fetchImpl, () => {}, OPTIONS);
    await controller.start();
    return { ...fake, ...api, controller };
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
    const { controller, requests, setToken } = await signedIn(() => json({ status: "ok" }));
    setToken(null);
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
    expect(disabled.backend.signOut).toHaveBeenCalledWith({ scope: "local" });

    const outage = await signedIn(() => json({ status: "error", error: "auth_unavailable" }, 503));
    const response = await outage.controller.authorizedFetch("/api/needs-analysis");
    expect(await response?.json()).toEqual({ status: "error", error: "auth_unavailable" }); // body still readable
    expect(outage.controller.getState().status).toBe("authenticated");
    expect(outage.backend.signOut).not.toHaveBeenCalled();
  });
});

describe("hardening (#54 review)", () => {
  const never = () => new Promise<never>(() => {});

  it("A. logout hides the app at once; a sign-out request that never answers is cut off and storage is still cleared", async () => {
    const { backend } = fakeBackend(TOKEN);
    backend.signOut.mockImplementation(never);
    const clear = vi.fn();
    const controller = new AuthController(backend, fakeApi(() => json(AGENT)).fetchImpl, clear, OPTIONS);
    await controller.start();
    const done = controller.signOut();
    expect(controller.getState()).toEqual({ status: "loading" }); // synchronously: the app is unmounted before any network
    expect(clear).not.toHaveBeenCalled();
    await done; // resolves after the 50 ms timeout, not never
    expect(backend.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(clear).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toEqual({ status: "anonymous", notice: "signed_out" });
  });

  it("B. a 401 / 403 refusal leaves the app at once, even when the sign-out request hangs", async () => {
    for (const [status, body, expected] of [
      [401, { status: "error", error: "unauthenticated" }, { status: "anonymous", notice: "session_expired" }],
      [403, { status: "error", error: "account_disabled" }, { status: "blocked", reason: "account_disabled" }],
    ] as const) {
      const fake = fakeBackend(TOKEN);
      fake.backend.signOut.mockImplementation(never);
      const clear = vi.fn();
      const controller = new AuthController(fake.backend, fakeApi(() => json(AGENT), () => json(body, status)).fetchImpl, clear, OPTIONS);
      await controller.start();
      const pending = controller.authorizedFetch("/api/needs-analysis", { method: "POST" });
      await vi.waitFor(() => expect(controller.getState()).toEqual(expected)); // before the 50 ms sign-out timeout
      expect(clear).not.toHaveBeenCalled();
      expect((await pending)?.status).toBe(status);
      expect(clear).toHaveBeenCalledTimes(1);
      expect(controller.getState()).toEqual(expected);
    }
    // The same at start-up: /api/me 401 with a hanging sign-out shows the login page at once.
    const fake = fakeBackend(TOKEN);
    fake.backend.signOut.mockImplementation(never);
    const controller = new AuthController(fake.backend, fakeApi(() => json({ error: "unauthenticated" }, 401)).fetchImpl, () => {}, OPTIONS);
    void controller.start();
    await vi.waitFor(() => expect(controller.getState()).toEqual({ status: "anonymous", notice: "session_expired" }), { timeout: 40, interval: 2 });
  });

  it("C. a caller-supplied Authorization header is replaced by the current session's token", async () => {
    const fake = fakeBackend(TOKEN);
    const api = fakeApi(() => json(AGENT));
    const controller = new AuthController(fake.backend, api.fetchImpl, () => {}, OPTIONS);
    await controller.start();
    await controller.authorizedFetch("/api/needs-analysis", { headers: { Authorization: "Bearer attacker-chosen", "x-other": "kept" } });
    await controller.authorizedFetch("/api/needs-analysis", { headers: new Headers([["authorization", "Basic xyz"]]) });
    expect(api.requests.slice(1).map((r) => r.headers.get("authorization"))).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
    expect(api.requests[1].headers.get("x-other")).toBe("kept");
  });

  it("D. a refusal for a request sent under session A does not end session B", async () => {
    const fake = fakeBackend(TOKEN);
    let answerA!: (r: Response) => void;
    let calls = 0;
    const api = fakeApi(() => json(AGENT), () => {
      calls += 1;
      return calls === 1 ? (new Promise<Response>((resolve) => { answerA = resolve; }) as unknown as Response) : json({ status: "ok" });
    });
    const controller = new AuthController(fake.backend, api.fetchImpl, () => {}, OPTIONS);
    await controller.start();
    const requestA = controller.authorizedFetch("/api/needs-analysis", { method: "POST" });
    await vi.waitFor(() => expect(answerA).toBeTypeOf("function"));
    await controller.signOut(); // A signs out ...
    expect(await controller.signIn("b@example.com", "correct-password")).toBeNull(); // ... B signs in
    expect(controller.getState().status).toBe("authenticated");
    const signOutsBefore = fake.backend.signOut.mock.calls.length;
    answerA(json({ status: "error", error: "account_disabled" }, 403)); // A's old request is refused late
    expect((await requestA)?.status).toBe(403); // the caller still gets the response
    expect(controller.getState().status).toBe("authenticated"); // B is untouched
    expect(fake.backend.signOut.mock.calls.length).toBe(signOutsBefore);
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
    const fake = fakeBackend(TOKEN);
    const api = fakeApi(() => json(AGENT));
    const controller = new AuthController(fake.backend, api.fetchImpl, () => {}, OPTIONS);
    await controller.start();
    await expect(controller.authorizedFetch("/api/../x")).rejects.toThrow();
    await controller.authorizedFetch("/api/a/../needs-analysis");
    expect(api.requests.map((r) => r.path)).toEqual(["/api/me", "/api/needs-analysis"]);
  });
});
