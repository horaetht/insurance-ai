// Server-only. Agent authentication boundary (#52). Every protected route calls requireAgent():
//
//   1. Authorization: Bearer <Supabase Auth access token>. The token is verified against the project's JWKS
//      (asymmetric signing keys only): signature, exp, iss = <SUPABASE_URL>/auth/v1, aud = authenticated, and sub
//      must be a lowercase UUID. Nothing is read from an unverified token, and no legacy shared JWT secret is used.
//   2. public.agent_profiles is read for that sub on EVERY request (no cache across requests), so a disabled
//      profile is refused on its next request. role and status come only from that row: never from the request
//      body or headers, user_metadata, app_metadata or any JWT claim.
//
// Failures are fixed codes, and nothing else reaches the caller or the log:
//   401 unauthenticated · 403 no_profile, account_disabled, forbidden · 503 auth_not_configured, auth_unavailable
// The log line carries the code and, once the token is verified, the user id. Never the token, the Authorization
// header, an email, the secret key or a Supabase / JOSE error message.
import { createRemoteJWKSet, customFetch, errors, jwtVerify, type JWTVerifyGetKey } from "jose";
import {
  deploymentTarget, developmentProjectRef, expectedRef, productionProjectRef, projectRefOfUrl, secretKeyHeaders,
  type CommittedRefs, type Platform,
} from "./supabaseEnv.ts";

export const AGENT_ROLES = ["agent", "manager", "admin"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

/** The authenticated caller, as recorded in agent_profiles. */
export interface AgentIdentity {
  user_id: string;
  display_name: string;
  role: AgentRole;
  status: "active";
}

export type AuthErrorCode =
  | "unauthenticated"
  | "no_profile"
  | "account_disabled"
  | "forbidden"
  | "auth_not_configured"
  | "auth_unavailable";

export const AUTH_STATUS: Record<AuthErrorCode, number> = {
  unauthenticated: 401,
  no_profile: 403,
  account_disabled: 403,
  forbidden: 403,
  auth_not_configured: 503,
  auth_unavailable: 503,
};

export class AuthError extends Error {
  readonly code: AuthErrorCode;
  constructor(code: AuthErrorCode) {
    super(code);
    this.code = code;
  }
}

export interface RequireAgentOptions {
  /** Roles allowed through. Default: every role. */
  roles?: readonly AgentRole[];
}

export interface AgentAuth {
  /** Resolves to the caller's identity, or rejects with an AuthError. */
  requireAgent(request: Request, options?: RequireAgentOptions): Promise<AgentIdentity>;
}

/** The agent_profiles row for a user id, or null when there is none. Throws AuthError("auth_unavailable"). */
export type ProfileLookup = (userId: string) => Promise<{ user_id: string; display_name: string; role: string; status: string } | null>;

export const ACCESS_TOKEN_AUDIENCE = "authenticated";
// Supabase asymmetric JWT signing keys. Anything else (notably HS256, the legacy shared secret) is refused.
export const ACCESS_TOKEN_ALGORITHMS = ["ES256", "RS256"];
const MAX_TOKEN_LENGTH = 8192;
// Each network step (JWKS fetch, profile lookup) gives up after this long. The key set is cached, so most requests
// make only the lookup; the worst case is both, and it counts against each function's Vercel budget.
export const AUTH_TIMEOUT_MS = 2_000;
export const AUTH_WORST_CASE_MS = 2 * AUTH_TIMEOUT_MS;
// The scheme is case-insensitive (RFC 7235); the token is three base64url segments (a compact JWS).
const BEARER = /^bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ALL_ROLES: readonly AgentRole[] = AGENT_ROLES;
// jose errors that mean "this token is not acceptable" (bad format, signature, claims, algorithm or kid).
const TOKEN_ERRORS = [
  errors.JWTExpired, errors.JWTClaimValidationFailed, errors.JWTInvalid, errors.JWSInvalid,
  errors.JWSSignatureVerificationFailed, errors.JOSEAlgNotAllowed, errors.JOSENotSupported,
  errors.JWKSNoMatchingKey, errors.JWKSMultipleMatchingKeys,
];

function logFailure(code: AuthErrorCode, userId?: string) {
  console.error(`auth error=${code}${userId ? ` user=${userId}` : ""}`);
}

function fail(code: AuthErrorCode, userId?: string): never {
  logFailure(code, userId);
  throw new AuthError(code);
}

/** Verifies the access token and returns its sub. Rejects with AuthError (unauthenticated or auth_unavailable). */
export async function verifyAccessToken(token: string, keys: JWTVerifyGetKey, issuer: string): Promise<string> {
  let sub: unknown;
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer,
      audience: ACCESS_TOKEN_AUDIENCE,
      algorithms: ACCESS_TOKEN_ALGORITHMS,
      requiredClaims: ["exp", "sub"],
    });
    sub = payload.sub;
  } catch (error) {
    // A problem with the token itself is 401. Anything else (the key set could not be fetched or read) is a
    // server-side problem: 503, which refuses the request just the same.
    if (TOKEN_ERRORS.some((type) => error instanceof type)) fail("unauthenticated");
    fail("auth_unavailable");
  }
  if (typeof sub !== "string" || !UUID.test(sub)) fail("unauthenticated");
  return sub;
}

/** Builds requireAgent from its two dependencies: the signing key set and the profile lookup. */
export function createAgentAuth({ keys, issuer, lookupProfile }: { keys: JWTVerifyGetKey; issuer: string; lookupProfile: ProfileLookup }): AgentAuth {
  return {
    async requireAgent(request, { roles = ALL_ROLES } = {}) {
      const header = request.headers.get("authorization") ?? "";
      const match = header.length <= MAX_TOKEN_LENGTH ? BEARER.exec(header) : null;
      if (!match) fail("unauthenticated");
      const userId = await verifyAccessToken(match[1], keys, issuer);

      // Every request: a disabled or deleted profile must not keep working until some cache expires.
      let profile: Awaited<ReturnType<ProfileLookup>>;
      try {
        profile = await lookupProfile(userId);
      } catch {
        fail("auth_unavailable", userId);
      }
      if (!profile || profile.user_id !== userId) fail("no_profile", userId);
      if (profile.status === "disabled") fail("account_disabled", userId);
      if (profile.status !== "active" || !ALL_ROLES.includes(profile.role as AgentRole)) fail("forbidden", userId);
      if (!roles.includes(profile.role as AgentRole)) fail("forbidden", userId);
      return { user_id: profile.user_id, display_name: profile.display_name, role: profile.role as AgentRole, status: "active" };
    },
  };
}

/** Auth that refuses everything with auth_not_configured (no valid Supabase configuration for this deployment). */
export const notConfiguredAuth: AgentAuth = {
  async requireAgent() {
    return fail("auth_not_configured");
  },
};

/** Reads one agent_profiles row through the Data API with the secret key (service_role). */
export function supabaseProfileLookup(baseUrl: string, secret: string, fetchImpl: typeof fetch = fetch): ProfileLookup {
  return async (userId) => {
    const url = `${baseUrl}/rest/v1/agent_profiles?select=user_id,display_name,role,status&user_id=eq.${userId}&limit=2`;
    let rows: unknown;
    try {
      const response = await fetchImpl(url, { headers: secretKeyHeaders(secret), signal: AbortSignal.timeout(AUTH_TIMEOUT_MS) });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {}); // release the connection; the error body is never read
        throw new AuthError("auth_unavailable");
      }
      rows = await response.json();
    } catch {
      throw new AuthError("auth_unavailable");
    }
    if (!Array.isArray(rows) || rows.length > 1) throw new AuthError("auth_unavailable");
    if (rows.length === 0) return null;
    const row = rows[0] as Record<string, unknown>;
    if (typeof row.user_id !== "string" || typeof row.display_name !== "string" || typeof row.role !== "string" || typeof row.status !== "string") {
      throw new AuthError("auth_unavailable");
    }
    return { user_id: row.user_id, display_name: row.display_name, role: row.role, status: row.status };
  };
}

export type AuthConfigProblem =
  | "unknown_environment" | "project_not_set" | "wrong_project" | "missing_url" | "invalid_url" | "missing_secret";

export interface AgentAuthEnvOptions extends Partial<CommittedRefs> {
  /** "vercel" for the Vercel Functions (api/), "local" for the Vite dev and preview servers. Required: no default. */
  platform: Platform;
  fetchImpl?: typeof fetch;
}

/**
 * The Supabase project this deployment may call, from the server environment (#52, #56). The deployment picks the one
 * project it may use (supabaseEnv.ts deploymentTarget): Production → supabase/production-project.json, everything else
 * → supabase/development-project.json. SUPABASE_PROJECT_REF, EXPECTED_SUPABASE_PROJECT_REF and the SUPABASE_URL host
 * (exactly https://<ref>.supabase.co) must all name that committed ref, and SUPABASE_SECRET_KEY must be set. Shared by
 * agent auth and the product catalogue route (#64), so both always talk to the same, checked project.
 */
export function supabaseServerFromEnv(
  env: Record<string, string | undefined>,
  { platform, developmentRef = developmentProjectRef(), productionRef = productionProjectRef() }: Omit<AgentAuthEnvOptions, "fetchImpl">,
): { server: { baseUrl: string; secret: string } | null; problems: AuthConfigProblem[] } {
  const problems: AuthConfigProblem[] = [];
  const target = deploymentTarget(env, platform);
  const ref = target ? expectedRef(target, { developmentRef, productionRef }) : null;
  if (!target) problems.push("unknown_environment");
  else if (!ref) problems.push("project_not_set");
  else if (env.SUPABASE_PROJECT_REF !== ref || env.EXPECTED_SUPABASE_PROJECT_REF !== ref) problems.push("wrong_project");
  let baseUrl: string | null = null;
  if (!env.SUPABASE_URL) {
    problems.push("missing_url");
  } else {
    const urlRef = projectRefOfUrl(env.SUPABASE_URL);
    if (!urlRef) problems.push("invalid_url");
    else if (ref && urlRef === ref) baseUrl = `https://${ref}.supabase.co`;
    else if (ref && !problems.includes("wrong_project")) problems.push("wrong_project");
  }
  const secret = env.SUPABASE_SECRET_KEY ?? "";
  if (!secret) problems.push("missing_secret");
  return { server: problems.length || !baseUrl ? null : { baseUrl, secret }, problems };
}

/**
 * Agent auth from the server environment (#52, #56): supabaseServerFromEnv decides the project. An unknown
 * environment, an unset committed ref or any mismatch leaves every protected route answering 503 auth_not_configured.
 */
export function createAgentAuthFromEnv(
  env: Record<string, string | undefined>,
  { fetchImpl = fetch, ...options }: AgentAuthEnvOptions,
): { auth: AgentAuth; problems: AuthConfigProblem[] } {
  const { server, problems } = supabaseServerFromEnv(env, options);
  if (!server) return { auth: notConfiguredAuth, problems };
  const { baseUrl, secret } = server;

  const issuer = `${baseUrl}/auth/v1`;
  const keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), {
    timeoutDuration: AUTH_TIMEOUT_MS,
    cooldownDuration: 30_000, // an unknown kid (key rotation) refetches at most this often
    cacheMaxAge: 10 * 60_000,
    [customFetch]: fetchImpl,
  });
  return { auth: createAgentAuth({ keys, issuer, lookupProfile: supabaseProfileLookup(baseUrl, secret, fetchImpl) }), problems };
}

/** JSON error response for an auth failure; 401 also carries WWW-Authenticate: Bearer (no details). */
export function authErrorResponse(code: AuthErrorCode, body: Record<string, unknown> = { error: code }): Response {
  const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
  if (code === "unauthenticated") headers["www-authenticate"] = "Bearer";
  return new Response(JSON.stringify(body), { status: AUTH_STATUS[code], headers });
}

/** The AuthError code of a failure, or auth_unavailable for anything unexpected. */
export const authErrorCode = (error: unknown): AuthErrorCode => (error instanceof AuthError ? error.code : "auth_unavailable");
