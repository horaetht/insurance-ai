// Agent auth (#52): token verification against a fake JWKS, profile checks against a fake agent_profiles, and the
// configuration guard. Locally generated keys only; no network, no real Supabase project.
import { SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthError, createAgentAuthFromEnv, type AgentRole } from "./auth.ts";
import { IDS, TEST_ENV, TEST_ISSUER, TEST_REF, TEST_SECRET, accessToken, fakeSupabase, signingKey, withBearer, type SigningKey } from "./testAuth.ts";

let key: SigningKey;
let other: SigningKey;
beforeEach(async () => {
  key = await signingKey("key-1");
  other = await signingKey("key-2");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The AuthError code requireAgent rejects with, or "ok". */
async function outcome(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "ok";
  } catch (error) {
    if (error instanceof AuthError) return error.code;
    throw error;
  }
}
const logged = () => vi.mocked(console.error).mock.calls.map((call) => call.join(" ")).join("\n");

describe("access token verification", () => {
  it("accepts a valid token and returns the profile's identity", async () => {
    const { auth } = fakeSupabase([key]);
    expect(await auth.requireAgent(withBearer(await accessToken(key)))).toEqual({
      user_id: IDS.agent, display_name: "Synthetic agent", role: "agent", status: "active",
    });
    // RS256 keys are accepted too.
    const rsa = await signingKey("rsa-1", "RS256");
    expect(await outcome(fakeSupabase([rsa]).auth.requireAgent(withBearer(await accessToken(rsa))))).toBe("ok");
  });

  it("refuses a missing or malformed Authorization header", async () => {
    const { auth, state } = fakeSupabase([key]);
    const token = await accessToken(key);
    const headers: Array<Record<string, string>> = [
      {},
      { authorization: "" },
      { authorization: token },
      { authorization: `Basic ${token}` },
      { authorization: "Bearer " },
      { authorization: "Bearer not-a-jwt" },
      { authorization: `Bearer ${token} extra` },
      { authorization: `Bearer ${token}.x` },
      { authorization: `Bearer ${"a".repeat(5000)}.${"b".repeat(5000)}.c` },
    ];
    for (const h of headers) {
      expect(await outcome(auth.requireAgent(new Request("http://localhost/api/me", { headers: h }))), JSON.stringify(h).slice(0, 40)).toBe("unauthenticated");
    }
    expect(await outcome(auth.requireAgent(new Request("http://localhost/api/me", { headers: { authorization: `bearer ${token}` } })))).toBe("ok");
    expect(state.profileRequests).toHaveLength(1); // only the accepted token reached the profile lookup
  });

  it("refuses a bad signature, an expired token, the wrong issuer or audience, and a missing or non-UUID sub", async () => {
    const { auth, state } = fakeSupabase([key]);
    const now = Math.floor(Date.now() / 1000);
    const tokens: Array<[string, string]> = [
      ["signed by another key under the same kid", await accessToken(other, {}, { kid: "key-1" })],
      ["signed by an unknown key", await accessToken(other)],
      ["expired", await accessToken(key, { iat: now - 7200, exp: now - 60 })],
      ["no exp", await accessToken(key, { exp: null })],
      ["wrong issuer", await accessToken(key, { iss: "https://otherprojectref00000.supabase.co/auth/v1" })],
      ["no issuer", await accessToken(key, { iss: null })],
      ["wrong audience", await accessToken(key, { aud: "anon" })],
      ["no audience", await accessToken(key, { aud: null })],
      ["no sub", await accessToken(key, { sub: null })],
      ["non-UUID sub", await accessToken(key, { sub: "admin" })],
      ["uppercase sub", await accessToken(key, { sub: IDS.agent.toUpperCase() })],
      ["sub with SQL", await accessToken(key, { sub: `${IDS.agent}&role=eq.admin` })],
    ];
    for (const [label, token] of tokens) expect(await outcome(auth.requireAgent(withBearer(token))), label).toBe("unauthenticated");
    // A tampered payload breaks the signature.
    const [header, , signature] = (await accessToken(key)).split(".");
    const forged = Buffer.from(JSON.stringify({ iss: TEST_ISSUER, aud: "authenticated", sub: IDS.admin, exp: now + 3600 })).toString("base64url");
    expect(await outcome(auth.requireAgent(withBearer(`${header}.${forged}.${signature}`)))).toBe("unauthenticated");
    expect(state.profileRequests).toHaveLength(0);
  });

  it("refuses HS256 (the legacy shared secret) and unsigned tokens, even with SUPABASE_JWT_SECRET in the environment", async () => {
    const jwtSecret = "legacy-jwt-secret-that-must-not-be-used-000000";
    const fake = fakeSupabase([key]);
    const { auth } = createAgentAuthFromEnv({ ...TEST_ENV, SUPABASE_JWT_SECRET: jwtSecret }, { fetchImpl: fake.fetchImpl, developmentRef: TEST_REF });
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: TEST_ISSUER, aud: "authenticated", sub: IDS.admin, exp: now + 3600 };
    const hs256 = await new SignJWT(claims).setProtectedHeader({ alg: "HS256", kid: "key-1" }).sign(new TextEncoder().encode(jwtSecret));
    const unsigned = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.`;
    expect(await outcome(auth.requireAgent(withBearer(hs256)))).toBe("unauthenticated");
    expect(await outcome(auth.requireAgent(new Request("http://localhost/", { headers: { authorization: `Bearer ${unsigned}x` } })))).toBe("unauthenticated");
    expect(fake.state.profileRequests).toHaveLength(0);
  });

  it("follows key rotation: an unknown kid refetches the key set once the cooldown has passed, not before", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { auth, state } = fakeSupabase([key]);
    expect(await outcome(auth.requireAgent(withBearer(await accessToken(key))))).toBe("ok");
    expect(state.jwksCalls).toBe(1);
    // The project rotates to key-2.
    state.jwks = [key.publicJwk, other.publicJwk];
    // Within the cooldown an unknown kid cannot force a refetch (no amplification), so it is refused.
    expect(await outcome(auth.requireAgent(withBearer(await accessToken(other))))).toBe("unauthenticated");
    expect(state.jwksCalls).toBe(1);
    vi.setSystemTime(Date.now() + 31_000);
    expect(await outcome(auth.requireAgent(withBearer(await accessToken(other))))).toBe("ok");
    expect(state.jwksCalls).toBe(2);
    // Old tokens keep working while key-1 is still published; known kids do not refetch.
    expect(await outcome(auth.requireAgent(withBearer(await accessToken(key))))).toBe("ok");
    expect(state.jwksCalls).toBe(2);
  });

  it("answers 503 auth_unavailable (not 401) when the key set cannot be fetched", async () => {
    const down = fakeSupabase([key]);
    down.state.jwksStatus = 500;
    expect(await outcome(down.auth.requireAgent(withBearer(await accessToken(key))))).toBe("auth_unavailable");
    const failing = fakeSupabase([key]);
    const { auth } = createAgentAuthFromEnv(TEST_ENV, {
      fetchImpl: (async () => { throw new TypeError("network down"); }) as typeof fetch, developmentRef: TEST_REF,
    });
    expect(await outcome(auth.requireAgent(withBearer(await accessToken(key))))).toBe("auth_unavailable");
    expect(failing.state.profileRequests).toHaveLength(0);
  });
});

describe("profile checks", () => {
  it.each([["agent", IDS.agent], ["manager", IDS.manager], ["admin", IDS.admin]] as const)("an active %s passes", async (role, sub) => {
    const { auth } = fakeSupabase([key]);
    expect(await auth.requireAgent(withBearer(await accessToken(key, { sub })))).toMatchObject({ user_id: sub, role, status: "active" });
  });

  it("refuses a missing profile, a disabled profile and a role outside the allowed set", async () => {
    const { auth } = fakeSupabase([key]);
    expect(await outcome(auth.requireAgent(withBearer(await accessToken(key, { sub: IDS.stranger }))))).toBe("no_profile");
    expect(await outcome(auth.requireAgent(withBearer(await accessToken(key, { sub: IDS.disabled }))))).toBe("account_disabled");
    const managersOnly: AgentRole[] = ["manager", "admin"];
    expect(await outcome(auth.requireAgent(withBearer(await accessToken(key)), { roles: managersOnly }))).toBe("forbidden");
    expect(await outcome(auth.requireAgent(withBearer(await accessToken(key, { sub: IDS.manager })), { roles: managersOnly }))).toBe("ok");
    expect(await outcome(auth.requireAgent(withBearer(await accessToken(key, { sub: IDS.admin })), { roles: ["admin"] }))).toBe("ok");
  });

  it("refuses a row with an unknown role or status, or for another user (fail closed)", async () => {
    const { auth, state } = fakeSupabase([key]);
    state.profiles.set(IDS.agent, { user_id: IDS.agent, display_name: "X", role: "superuser", status: "active" });
    expect(await outcome(auth.requireAgent(withBearer(await accessToken(key))))).toBe("forbidden");
    state.profiles.set(IDS.agent, { user_id: IDS.agent, display_name: "X", role: "agent", status: "suspended" });
    expect(await outcome(auth.requireAgent(withBearer(await accessToken(key))))).toBe("forbidden");
    state.profiles.set(IDS.agent, { user_id: IDS.admin, display_name: "X", role: "admin", status: "active" });
    expect(await outcome(auth.requireAgent(withBearer(await accessToken(key))))).toBe("no_profile");
  });

  it("looks the profile up on every request, so disabling takes effect on the very next one", async () => {
    const { auth, state } = fakeSupabase([key]);
    const token = await accessToken(key);
    for (let i = 0; i < 3; i += 1) expect(await outcome(auth.requireAgent(withBearer(token)))).toBe("ok");
    expect(state.profileRequests).toHaveLength(3);
    state.profiles.set(IDS.agent, { ...state.profiles.get(IDS.agent)!, status: "disabled" });
    expect(await outcome(auth.requireAgent(withBearer(token)))).toBe("account_disabled");
    state.profiles.set(IDS.agent, { ...state.profiles.get(IDS.agent)!, status: "active", role: "manager" });
    expect(await auth.requireAgent(withBearer(token))).toMatchObject({ role: "manager" });
    expect(state.profileRequests).toHaveLength(5);
  });

  it("queries agent_profiles by the verified sub with the server secret, never forwarding the caller's token", async () => {
    const { auth, state } = fakeSupabase([key]);
    await auth.requireAgent(withBearer(await accessToken(key), { headers: { "x-user-id": IDS.admin } }));
    const [{ url, headers }] = state.profileRequests;
    expect(url.pathname).toBe("/rest/v1/agent_profiles");
    expect(url.searchParams.get("user_id")).toBe(`eq.${IDS.agent}`);
    expect(url.searchParams.get("select")).toBe("user_id,display_name,role,status");
    expect(headers.get("apikey")).toBe(TEST_SECRET);
    expect(headers.get("authorization")).toBeNull(); // sb_secret_ keys go in apikey only; the user's token is never sent
  });

  it("answers 503 auth_unavailable when the lookup fails or replies with something unexpected", async () => {
    const token = await accessToken(key);
    for (const setup of [
      (s: ReturnType<typeof fakeSupabase>["state"]) => { s.profileStatus = 500; },
      (s: ReturnType<typeof fakeSupabase>["state"]) => { s.profileStatus = 401; },
      (s: ReturnType<typeof fakeSupabase>["state"]) => { s.profileBody = "not json"; },
      (s: ReturnType<typeof fakeSupabase>["state"]) => { s.profileBody = JSON.stringify({ rows: [] }); },
      (s: ReturnType<typeof fakeSupabase>["state"]) => { s.profileBody = JSON.stringify([{ user_id: IDS.agent }]); },
      // More than one row for a primary key cannot happen; if it ever does, refuse rather than pick one.
      (s: ReturnType<typeof fakeSupabase>["state"]) => { s.profileBody = JSON.stringify([s.profiles.get(IDS.agent), s.profiles.get(IDS.admin)]); },
    ]) {
      const { auth, state } = fakeSupabase([key]);
      setup(state);
      expect(await outcome(auth.requireAgent(withBearer(token)))).toBe("auth_unavailable");
    }
  });
});

describe("identity comes only from the verified token and agent_profiles", () => {
  it("ignores user_id and role in the body, headers and token metadata", async () => {
    const { auth } = fakeSupabase([key]);
    const token = await accessToken(key, {
      role: "service_role",
      app_metadata: { role: "admin", provider: "email" },
      user_metadata: { role: "admin", user_id: IDS.admin },
    });
    const request = withBearer(token, {
      method: "POST",
      headers: { "content-type": "application/json", "x-role": "admin", "x-user-id": IDS.admin },
      body: JSON.stringify({ user_id: IDS.admin, role: "admin" }),
    });
    expect(await outcome(auth.requireAgent(request.clone(), { roles: ["admin"] }))).toBe("forbidden");
    expect(await auth.requireAgent(request)).toMatchObject({ user_id: IDS.agent, role: "agent" });
  });
});

describe("configuration", () => {
  const notConfigured = async (env: Record<string, string | undefined>, developmentRef: string | null = TEST_REF) => {
    const fake = fakeSupabase([key]);
    const { auth, problems } = createAgentAuthFromEnv(env, { fetchImpl: fake.fetchImpl, developmentRef });
    const code = await outcome(auth.requireAgent(withBearer(await accessToken(key))));
    expect(fake.state.jwksCalls + fake.state.profileRequests.length).toBe(0);
    return [code, problems];
  };

  it("is configured only with the Development ref, its exact https URL and a secret", async () => {
    expect(createAgentAuthFromEnv(TEST_ENV, { developmentRef: TEST_REF }).problems).toEqual([]);
    expect(await notConfigured({})).toEqual(["auth_not_configured", ["not_development", "missing_url", "missing_secret"]]);
    expect(await notConfigured({ ...TEST_ENV, SUPABASE_SECRET_KEY: "" })).toEqual(["auth_not_configured", ["missing_secret"]]);
    expect(await notConfigured({ ...TEST_ENV, EXPECTED_SUPABASE_PROJECT_REF: "productionref0000000" })).toEqual(["auth_not_configured", ["not_development"]]);
    expect(await notConfigured(TEST_ENV, null)).toEqual(["auth_not_configured", ["not_development", "invalid_url"]]);
    for (const url of [
      `http://${TEST_REF}.supabase.co`, `https://${TEST_REF}.supabase.co/rest/v1`, `https://${TEST_REF}.supabase.co?x=1`,
      "https://productionref0000000.supabase.co", `https://${TEST_REF}.supabase.co.evil.example`, `https://user:pw@${TEST_REF}.supabase.co`,
      `https://${TEST_REF}.supabase.co:8443`, "not a url",
    ]) {
      expect(await notConfigured({ ...TEST_ENV, SUPABASE_URL: url }), url).toEqual(["auth_not_configured", ["invalid_url"]]);
    }
    // A trailing slash is the same URL.
    expect(createAgentAuthFromEnv({ ...TEST_ENV, SUPABASE_URL: `${TEST_ENV.SUPABASE_URL}/` }, { developmentRef: TEST_REF }).problems).toEqual([]);
  });
});

describe("logging", () => {
  it("logs fixed codes and, once verified, the user id: never the token, header, email, secret or upstream messages", async () => {
    const { auth, state } = fakeSupabase([key]);
    const tokens = [
      await accessToken(other),
      await accessToken(key, { sub: IDS.disabled }),
      await accessToken(key, { sub: IDS.stranger }),
    ];
    for (const token of tokens) await outcome(auth.requireAgent(withBearer(token)));
    state.profileStatus = 500;
    const last = await accessToken(key);
    await outcome(auth.requireAgent(withBearer(last)));
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ["auth error=unauthenticated"],
      [`auth error=account_disabled user=${IDS.disabled}`],
      [`auth error=no_profile user=${IDS.stranger}`],
      [`auth error=auth_unavailable user=${IDS.agent}`],
    ]);
    const text = logged();
    for (const secret of [...tokens, last, "Bearer", "example.com", TEST_SECRET, "permission denied", "secret internals"]) {
      expect(text).not.toContain(secret);
    }
  });
});
