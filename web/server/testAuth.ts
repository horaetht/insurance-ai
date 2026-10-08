// Test kit for agent auth (#52): locally generated signing keys, a token signer, and a fake Supabase (JWKS endpoint
// and agent_profiles Data API) behind an injectable fetch. Nothing here reaches the network or a real project.
import { SignJWT, exportJWK, generateKeyPair, type JWK } from "jose";
import { createAgentAuthFromEnv } from "./auth.ts";

export const TEST_REF = "testprojectref000000";
export const TEST_URL = `https://${TEST_REF}.supabase.co`;
export const TEST_ISSUER = `${TEST_URL}/auth/v1`;
export const TEST_SECRET = "sb_secret_synthetic_test_key";
export const TEST_ENV = {
  SUPABASE_URL: TEST_URL,
  SUPABASE_SECRET_KEY: TEST_SECRET,
  SUPABASE_PROJECT_REF: TEST_REF,
  EXPECTED_SUPABASE_PROJECT_REF: TEST_REF,
};

export const IDS = {
  agent: "00000000-0000-4000-8000-0000000000c1",
  manager: "00000000-0000-4000-8000-0000000000b1",
  admin: "00000000-0000-4000-8000-0000000000a1",
  disabled: "00000000-0000-4000-8000-0000000000d1",
  stranger: "00000000-0000-4000-8000-0000000000e1", // an auth user without a profile
};

export interface SigningKey {
  kid: string;
  alg: "ES256" | "RS256";
  privateKey: CryptoKey;
  publicJwk: JWK;
}

export async function signingKey(kid: string, alg: "ES256" | "RS256" = "ES256"): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true });
  return { kid, alg, privateKey, publicJwk: { ...(await exportJWK(publicKey)), kid, alg, use: "sig" } };
}

/** A Supabase-style access token. Override any claim; `null` removes it. */
export async function accessToken(
  key: SigningKey,
  claims: Record<string, unknown> = {},
  { kid = key.kid, alg = key.alg }: { kid?: string; alg?: string } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    iss: TEST_ISSUER, aud: "authenticated", sub: IDS.agent, role: "authenticated", iat: now, exp: now + 3600,
    email: "agent-test@example.com", app_metadata: { provider: "email" }, user_metadata: {},
    ...claims,
  };
  for (const [name, value] of Object.entries(payload)) if (value === null) delete payload[name];
  return new SignJWT(payload).setProtectedHeader({ alg, kid, typ: "JWT" }).sign(key.privateKey);
}

export type ProfileRow = Record<string, unknown> & { user_id: string; display_name: string; role: string; status: string };

const row = (user_id: string, role: string, status = "active"): ProfileRow => ({
  user_id, display_name: `Synthetic ${role}`, role, status,
  // Columns the lookup must never pass on.
  created_at: "2026-10-06T00:00:00Z", created_by: IDS.admin, email: "should-not-leak@example.com",
});

/** A fake Supabase project: JWKS at /auth/v1/.well-known/jwks.json and agent_profiles at /rest/v1/agent_profiles. */
export function fakeSupabase(keys: SigningKey[]) {
  const state = {
    jwks: keys.map((k) => k.publicJwk),
    jwksStatus: 200,
    profiles: new Map<string, ProfileRow>([
      [IDS.agent, row(IDS.agent, "agent")],
      [IDS.manager, row(IDS.manager, "manager")],
      [IDS.admin, row(IDS.admin, "admin")],
      [IDS.disabled, row(IDS.disabled, "agent", "disabled")],
    ]),
    profileStatus: 200,
    profileBody: null as string | null, // raw body override (malformed replies)
    jwksCalls: 0,
    profileRequests: [] as Array<{ url: URL; headers: Headers }>,
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== TEST_URL) return new Response("unexpected host", { status: 599 });
    if (url.pathname === "/auth/v1/.well-known/jwks.json") {
      state.jwksCalls += 1;
      return state.jwksStatus === 200 ? Response.json({ keys: state.jwks }) : new Response("upstream error with details", { status: state.jwksStatus });
    }
    if (url.pathname === "/rest/v1/agent_profiles") {
      state.profileRequests.push({ url, headers: new Headers(init?.headers) });
      if (state.profileStatus !== 200) {
        return Response.json({ message: "permission denied for table agent_profiles", hint: "secret internals" }, { status: state.profileStatus });
      }
      if (state.profileBody !== null) return new Response(state.profileBody, { status: 200 });
      const id = (url.searchParams.get("user_id") ?? "").replace(/^eq\./, "");
      const found = state.profiles.get(id);
      return Response.json(found ? [found] : []);
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { state, fetchImpl, auth: createAgentAuthFromEnv(TEST_ENV, { platform: "local", fetchImpl, developmentRef: TEST_REF }).auth };
}

export const withBearer = (token: string, init: RequestInit = {}, url = "http://localhost/api/me") =>
  new Request(url, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` } });
