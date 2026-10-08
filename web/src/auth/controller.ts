// Browser auth state (#54), independent of React so it can be tested without a DOM.
//
// Supabase Auth only proves who signed in. What the app may show comes from the server: GET /api/me, which checks
// agent_profiles (#52). user_metadata, app_metadata, the JWT role claim and the email are never used here. The access
// token stays inside the Supabase client: it is read from the session at request time and sent only as an
// Authorization header to our own /api/ routes, never stored in React state, a URL, the DOM or a log.

export const AGENT_ROLES = ["agent", "manager", "admin"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

/** The signed-in agent as GET /api/me returns it. */
export interface Agent {
  user_id: string;
  display_name: string;
  role: AgentRole;
  status: "active";
}

export type BlockReason = "no_profile" | "account_disabled" | "forbidden" | "unavailable" | "not_configured";
export type AnonymousNotice = "session_expired" | "signed_out";

export type AuthState =
  | { status: "loading" }
  | { status: "anonymous"; notice?: AnonymousNotice }
  | { status: "authenticated"; agent: Agent }
  | { status: "blocked"; reason: BlockReason };

export type LoginError = "empty" | "invalid" | "unavailable" | "not_configured";

interface Session {
  access_token: string;
}

/** The part of the Supabase Auth client (supabase.auth) this module uses. */
export interface AuthBackend {
  getSession(): Promise<{ data: { session: Session | null }; error: unknown }>;
  signInWithPassword(credentials: { email: string; password: string }): Promise<{ data: { session: Session | null }; error: unknown }>;
  signOut(options: { scope: "local" }): Promise<{ error: unknown }>;
  onAuthStateChange(callback: (event: string, session: Session | null) => void): { data: { subscription: { unsubscribe(): void } } };
}

/** One Supabase Auth client with its own view of the stored session (supabase.ts, storage.ts SessionSlot). */
export interface AuthSession {
  backend: AuthBackend;
  /**
   * Synchronously moves this client's session out of persistent storage. From then on the client only reads and
   * writes a private copy, so nothing it does later (a late sign-out, a refresh already running) reaches the store.
   */
  detach(): void;
  /** Stops the client's background work: auto-refresh, the cross-tab channel, its listeners. */
  dispose(): void;
}

const BLOCKING_CODES: ReadonlySet<string> = new Set(["no_profile", "account_disabled", "forbidden"]);
/** supabase-js gives its /logout request no timeout; local cleanup never waits longer than this. */
export const SIGN_OUT_TIMEOUT_MS = 3_000;

export interface AuthControllerOptions {
  /** This app's origin: the only place a Bearer token may go. Default: the page's own origin. */
  origin?: string | null;
  signOutTimeoutMs?: number;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The /api/me body as an Agent, or null if it is not exactly what the server promises. */
export function parseAgent(body: unknown): Agent | null {
  if (typeof body !== "object" || body === null) return null;
  const { user_id, display_name, role, status } = body as Record<string, unknown>;
  if (typeof user_id !== "string" || !UUID.test(user_id)) return null;
  if (typeof display_name !== "string" || !display_name.trim() || display_name.length > 100) return null;
  if (typeof role !== "string" || !(AGENT_ROLES as readonly string[]).includes(role)) return null;
  if (status !== "active") return null;
  return { user_id, display_name, role: role as AgentRole, status };
}

/** A failed sign-in, reduced to "wrong credentials" or "service unavailable". Nothing else is shown. */
export function classifyLoginError(error: unknown): LoginError {
  const { name, status } = (error ?? {}) as { name?: unknown; status?: unknown };
  if (name === "AuthRetryableFetchError") return "unavailable";
  if (typeof status !== "number" || status === 0 || status === 429 || status >= 500) return "unavailable";
  return "invalid"; // includes unknown email, wrong password and unconfirmed email: indistinguishable on purpose
}

async function errorCode(response: Response): Promise<string | null> {
  try {
    const body = (await response.clone().json()) as { error?: unknown };
    return typeof body?.error === "string" ? body.error : null;
  } catch {
    return null;
  }
}

export class AuthController {
  private state: AuthState = { status: "loading" };
  private readonly listeners = new Set<() => void>();
  private started = false;
  private generation = 0; // a newer sign-in / sign-out wins over an older /api/me reply

  /** The client of the current session; replaced (never reused) each time a session ends. Null: not configured. */
  private session: AuthSession | null;
  private stopListening: () => void = () => {};
  private readonly newSession: (() => AuthSession) | null;
  private readonly fetchImpl: typeof fetch;
  private readonly origin: string | null;
  private readonly signOutTimeoutMs: number;

  constructor(
    newSession: (() => AuthSession) | null,
    fetchImpl: typeof fetch,
    { origin = globalThis.location?.origin ?? null, signOutTimeoutMs = SIGN_OUT_TIMEOUT_MS }: AuthControllerOptions = {},
  ) {
    this.newSession = newSession;
    this.session = newSession ? newSession() : null;
    this.fetchImpl = fetchImpl;
    this.origin = origin;
    this.signOutTimeoutMs = signOutTimeoutMs;
  }

  getState = (): AuthState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(state: AuthState) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  /** Restores a session kept in sessionStorage, if any, and confirms it with /api/me. Runs once. */
  start = async (): Promise<void> => {
    if (this.started) return;
    this.started = true;
    if (!this.session) return this.set({ status: "blocked", reason: "not_configured" });
    this.listen();
    await this.resume();
  };

  /** Follows the current client's SIGNED_OUT. A retired client is no longer heard (its listener is removed). */
  private listen() {
    const session = this.session!;
    const { data } = session.backend.onAuthStateChange((event) => {
      // A refreshed token needs no /api/me call: every protected request is checked by the server anyway.
      if (event !== "SIGNED_OUT" || session !== this.session) return;
      if (this.state.status === "blocked" || this.state.status === "anonymous") return;
      // SIGNED_OUT also arrives from other tabs (supabase-js BroadcastChannel), whose sign-out does not touch this
      // tab's sessionStorage. Believe it only if this tab's own session is gone too (a failed refresh, or a sign-out
      // here). Checked after the callback returns: supabase-js holds its lock while it runs callbacks.
      const generation = this.generation;
      setTimeout(() => void this.signedOutElsewhere(generation), 0);
    });
    this.stopListening = () => data.subscription.unsubscribe();
  }

  private async signedOutElsewhere(generation: number) {
    const token = await this.accessToken();
    if (token || generation !== this.generation) return; // this tab still has its own session, or something newer won
    this.generation += 1;
    this.set({ status: "anonymous", notice: "session_expired" });
  }

  private async resume() {
    const generation = ++this.generation;
    this.set({ status: "loading" });
    const token = await this.accessToken();
    if (generation !== this.generation) return;
    if (!token) return this.set({ status: "anonymous" });
    await this.confirm(token, generation);
  }

  private async accessToken(): Promise<string | null> {
    try {
      const { data, error } = await this.session!.backend.getSession();
      return error ? null : (data.session?.access_token ?? null);
    } catch {
      return null;
    }
  }

  /** GET /api/me with the token, and the state that follows from the answer. */
  private async confirm(token: string, generation: number) {
    let response: Response;
    try {
      response = await this.fetchImpl("/api/me", { headers: { authorization: `Bearer ${token}` }, cache: "no-store" });
    } catch {
      if (generation === this.generation) this.set({ status: "blocked", reason: "unavailable" });
      return;
    }
    if (generation !== this.generation) return;
    if (response.status === 200) {
      let agent: Agent | null = null;
      try {
        agent = parseAgent(await response.json());
      } catch {
        agent = null;
      }
      if (generation !== this.generation) return;
      return this.set(agent ? { status: "authenticated", agent } : { status: "blocked", reason: "unavailable" });
    }
    const code = response.status === 403 ? await errorCode(response) : null;
    if (generation !== this.generation) return;
    await this.refuse(response.status, code);
  }

  /**
   * What a refusal from a protected route means for the session: 401 signs out (back to login); 403 no_profile /
   * account_disabled / forbidden signs out and blocks; anything else (503 auth_not_configured / auth_unavailable,
   * network) keeps the session and shows a temporary error.
   *
   * Order (#57): the stored session is removed first, synchronously, then the new state is shown, then the server is
   * asked to revoke the session. By the time a screen says "expired" or "disabled", a reload finds nothing.
   */
  private refuse(status: number, code: string | null): Promise<void> {
    if (status === 401) {
      const ended = this.endSession();
      this.set({ status: "anonymous", notice: "session_expired" });
      return ended;
    }
    if (status === 403) {
      const ended = this.endSession();
      this.set({ status: "blocked", reason: code && BLOCKING_CODES.has(code) ? (code as BlockReason) : "forbidden" });
      return ended;
    }
    this.set({ status: "blocked", reason: "unavailable" });
    return Promise.resolve();
  }

  /** Email + password sign-in, then /api/me. Resolves to a login error, or null once the state has moved on. */
  signIn = async (email: string, password: string): Promise<LoginError | null> => {
    if (!this.session) return "not_configured";
    if (!email.trim() || !password) return "empty";
    const generation = ++this.generation;
    let token: string | null = null;
    try {
      const { data, error } = await this.session.backend.signInWithPassword({ email: email.trim(), password });
      if (error) return classifyLoginError(error);
      token = data.session?.access_token ?? null;
    } catch (error) {
      return classifyLoginError(error);
    }
    if (!token) return "invalid";
    if (generation !== this.generation) return null;
    this.set({ status: "loading" });
    await this.confirm(token, generation);
    return null;
  };

  /**
   * Sign out of this browser session: the stored keys go at once, then the login page; the server revokes this
   * session only, in the background (resolves once it has answered or signOutTimeoutMs has passed).
   */
  signOut = async (): Promise<void> => {
    this.generation += 1;
    const ended = this.session ? this.endSession() : Promise.resolve();
    this.set({ status: "anonymous", notice: "signed_out" });
    await ended;
  };

  /** From a blocked screen back to the login page (the session was already ended). */
  backToLogin = (): void => {
    this.generation += 1;
    this.set({ status: "anonymous" });
  };

  /** Try /api/me again after a temporary failure, with the session still kept. */
  retry = async (): Promise<void> => {
    if (!this.session) return;
    await this.resume();
  };

  /**
   * Ends the current session (#57). Synchronously, before the caller shows anything: the session leaves persistent
   * storage (detach), its client stops (dispose: no further refresh, no events) and a fresh client takes over, so a
   * reload or the next sign-in never sees the old session. Then the retired client asks the server to revoke it
   * (signOut scope "local": this session only) from its private copy. The returned promise settles when that request
   * has answered or after signOutTimeoutMs; a failure is not shown, the user is signed out locally either way. A
   * sign-out or refresh of the retired client that finishes later only touches its private copy.
   */
  private endSession(): Promise<void> {
    const ending = this.session!;
    ending.detach();
    this.stopListening();
    this.session = this.newSession!();
    if (this.started) this.listen();
    ending.dispose();
    const revoke = (async () => {
      try {
        await ending.backend.signOut({ scope: "local" });
      } catch {
        // Signed out locally; the server session expires on its own.
      }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, this.signOutTimeoutMs); });
    return Promise.race([revoke, timeout]).finally(() => clearTimeout(timer));
  }

  /**
   * fetch() for our protected /api/ routes with `Authorization: Bearer <current access token>`. Resolves to null,
   * without sending anything, when there is no session. A 401 / 403 auth refusal also updates the session state;
   * the caller still gets the response to show its own message.
   */
  authorizedFetch = async (path: string, init: RequestInit = {}): Promise<Response | null> => {
    const target = protectedApiPath(path, this.origin);
    if (!target) throw new Error("authorizedFetch is only for this app's /api/ routes");
    if (!this.session) return null;
    const token = await this.accessToken();
    if (!token) {
      if (this.state.status === "authenticated") this.set({ status: "anonymous", notice: "session_expired" });
      return null;
    }
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`); // replaces any Authorization the caller passed
    const requestGeneration = this.generation;
    const response = await this.fetchImpl(target, { ...init, headers });
    const code = response.status === 403 ? await errorCode(response) : null;
    const refused = response.status === 401 || (response.status === 403 && BLOCKING_CODES.has(code ?? ""));
    // A reply to a request sent under an older session (signed out, signed in again since) must not end this one.
    // Checked after reading the body, which is itself an await.
    if (refused && requestGeneration === this.generation) {
      this.generation += 1;
      await this.refuse(response.status, code);
    }
    return response;
  };
}

/**
 * The normalized same-origin path for a protected API call, or null. Only a path-absolute reference ("/api/…") is
 * accepted; it is resolved against this app's origin and must stay on that origin and under /api/ after
 * normalization, so "//host", "/\host", "/api/../x", encoded dot segments, absolute URLs and javascript: / data: are
 * all refused. The Bearer token can only ever go to <origin>/api/….
 */
export function protectedApiPath(path: string, origin: string | null): string | null {
  if (!origin || typeof path !== "string" || !path.startsWith("/")) return null;
  let url: URL;
  try {
    url = new URL(path, origin);
  } catch {
    return null;
  }
  if (url.origin !== new URL(origin).origin || !url.pathname.startsWith("/api/")) return null;
  return `${url.pathname}${url.search}`;
}
