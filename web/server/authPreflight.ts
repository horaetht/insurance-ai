// Build-time check of the agent auth configuration (#56). Runs in `vite build` (vite.config.ts), before anything is
// bundled, so a deployment that could not sign anyone in, or that points at the wrong project, is never built.
//
// - Production on Vercel (VERCEL_ENV=production): all six variables are required and must name the committed
//   Production project (supabase/production-project.json; since #60 the shared insurance-ai-dev project). If that
//   ref is not set or not validly declared, every Production build fails.
// - Preview / `vercel dev` (VERCEL_ENV=preview|development): no variables is allowed (the app shows "not configured");
//   otherwise all six, naming the committed Development project.
// - A Vercel build whose VERCEL_ENV is missing or unknown fails.
// - A local build (CI, the UI check, a developer machine; no VERCEL and no VERCEL_ENV) may use synthetic browser
//   settings, but never a separate Production project, and the server variables, if set, must name Development.
// - Always: no VITE_* variable may hold a secret (an sb_secret_ key, a non-anon JWT or the value of a server secret).
//
// Findings carry a code and a variable name only. No value is ever printed.
import {
  PROJECT_REF, deploymentTarget, expectedRef, projectRefOfUrl, type CommittedRefs, type DeploymentTarget, type Platform,
} from "./supabaseEnv.ts";

export const AUTH_VARIABLES = [
  "VITE_SUPABASE_URL",
  "VITE_SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_URL",
  "SUPABASE_PROJECT_REF",
  "EXPECTED_SUPABASE_PROJECT_REF",
  "SUPABASE_SECRET_KEY",
] as const;
const SERVER_REF_VARIABLES = ["SUPABASE_URL", "SUPABASE_PROJECT_REF", "EXPECTED_SUPABASE_PROJECT_REF"] as const;
// Server secrets whose values must never appear in a browser (VITE_*) variable.
const SERVER_SECRETS = ["SUPABASE_SECRET_KEY", "SUPABASE_JWT_SECRET", "AZURE_OPENAI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
const PUBLISHABLE_KEY = /^sb_publishable_[A-Za-z0-9_-]+$/;
const SECRET_KEY = /^sb_secret_[A-Za-z0-9_-]+$/;

export type PreflightCode =
  | "unknown_environment" // a Vercel build without a known VERCEL_ENV
  | "project_not_set" // the committed ref for this target is null or invalid
  | "missing_variable"
  | "invalid_url" // not exactly https://<ref>.supabase.co
  | "invalid_ref" // not a 20-character project ref
  | "wrong_project" // a well-formed ref that is not this target's committed project
  | "other_environment_project" // the other environment's committed project (Preview → Prod, Production → Dev)
  | "frontend_backend_mismatch" // VITE_SUPABASE_URL and SUPABASE_URL name different projects
  | "invalid_publishable_key"
  | "invalid_secret_key"
  | "secret_in_browser_variable";

export interface PreflightFinding {
  code: PreflightCode;
  /** A variable name, or the committed file for project_not_set. Never a value. */
  variable: string;
}

export interface PreflightResult {
  platform: Platform;
  target: DeploymentTarget | null;
  /** True when this build carries a browser auth configuration (otherwise the app shows "not configured"). */
  configured: boolean;
  findings: PreflightFinding[];
}

type Env = Record<string, string | undefined>;
const present = (env: Env, name: string) => typeof env[name] === "string" && env[name] !== "";

function jwtRole(token: string): unknown {
  const match = /^eyJ[A-Za-z0-9_-]*\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]*$/.exec(token);
  if (!match) return undefined;
  try {
    return (JSON.parse(Buffer.from(match[1], "base64url").toString("utf8")) as { role?: unknown }).role;
  } catch {
    return null; // JWT-shaped but unreadable: treated as not public
  }
}

/** No VITE_* variable may carry a secret: Vite would put it in the browser bundle. */
function browserSecrets(env: Env): PreflightFinding[] {
  // A publishable key in a secret slot is reported as invalid_secret_key; it is public by design, so not a leak here.
  const secrets = SERVER_SECRETS.map((name) => env[name])
    .filter((value): value is string => Boolean(value && value.length >= 8 && !value.startsWith("sb_publishable_")));
  const findings: PreflightFinding[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith("VITE_") || !value) continue;
    const role = jwtRole(value);
    if (value.startsWith("sb_secret_") || (role !== undefined && role !== "anon") || secrets.some((secret) => value.includes(secret))) {
      findings.push({ code: "secret_in_browser_variable", variable: name });
    }
  }
  return findings;
}

/** A finding for a ref that is not `ref` (null when it matches, or when there is no committed ref to compare). */
function compareRef(variable: string, actual: string, ref: string | null, other: string | null): PreflightFinding | null {
  if (!ref || actual === ref) return null;
  return { code: other && actual === other ? "other_environment_project" : "wrong_project", variable };
}

/** The ref a variable names: the host of a URL variable, or the variable itself. Pushes a format finding if invalid. */
function refOf(env: Env, variable: string, findings: PreflightFinding[]): string | null {
  const value = env[variable] as string;
  if (variable.endsWith("_URL")) {
    const ref = projectRefOfUrl(value);
    if (!ref) findings.push({ code: "invalid_url", variable });
    return ref;
  }
  if (!PROJECT_REF.test(value)) {
    findings.push({ code: "invalid_ref", variable });
    return null;
  }
  return value;
}

/** Full check of a deployed configuration: every variable present, one project, the committed one, the right keys. */
function deployedFindings(env: Env, target: DeploymentTarget, refs: CommittedRefs): PreflightFinding[] {
  const findings: PreflightFinding[] = [];
  const file = target === "production" ? "supabase/production-project.json" : "supabase/development-project.json";
  const ref = expectedRef(target, refs);
  const other = expectedRef(target === "production" ? "development" : "production", refs);
  if (!ref) findings.push({ code: "project_not_set", variable: file });
  for (const name of AUTH_VARIABLES) if (!present(env, name)) findings.push({ code: "missing_variable", variable: name });

  const named: Partial<Record<string, string | null>> = {}; // the ref each present variable names
  for (const name of ["VITE_SUPABASE_URL", ...SERVER_REF_VARIABLES]) {
    if (!present(env, name)) continue;
    const actual = refOf(env, name, findings);
    named[name] = actual;
    const mismatch = actual ? compareRef(name, actual, ref, other) : null;
    if (mismatch) findings.push(mismatch);
  }
  if (named.VITE_SUPABASE_URL && named.SUPABASE_URL && named.VITE_SUPABASE_URL !== named.SUPABASE_URL) {
    findings.push({ code: "frontend_backend_mismatch", variable: "VITE_SUPABASE_URL" });
  }
  const publishable = env.VITE_SUPABASE_PUBLISHABLE_KEY;
  if (publishable && !publishable.startsWith("sb_secret_") && !PUBLISHABLE_KEY.test(publishable)) {
    findings.push({ code: "invalid_publishable_key", variable: "VITE_SUPABASE_PUBLISHABLE_KEY" });
  }
  const secret = env.SUPABASE_SECRET_KEY;
  if (secret && !SECRET_KEY.test(secret)) findings.push({ code: "invalid_secret_key", variable: "SUPABASE_SECRET_KEY" });
  return findings;
}

/**
 * A local build: the browser settings may be synthetic (the UI check), but never a separate Production project, and the
 * publishable key must be one. Server variables are read at run time, where only Development is accepted; if they
 * are set here they must name Development too.
 */
function localFindings(env: Env, refs: CommittedRefs): PreflightFinding[] {
  const findings: PreflightFinding[] = [];
  for (const name of ["VITE_SUPABASE_URL", ...SERVER_REF_VARIABLES]) {
    if (!present(env, name)) continue;
    const actual = refOf(env, name, findings);
    // A separate Production project may not be used locally; a shared one (#60) is the Development project.
    const separateProduction = refs.productionRef && refs.productionRef !== refs.developmentRef ? refs.productionRef : null;
    if (actual && separateProduction && actual === separateProduction) findings.push({ code: "other_environment_project", variable: name });
    else if (actual && !name.startsWith("VITE_")) {
      const mismatch = compareRef(name, actual, refs.developmentRef, refs.productionRef);
      if (mismatch) findings.push(mismatch);
    }
  }
  const publishable = env.VITE_SUPABASE_PUBLISHABLE_KEY;
  if (publishable && !publishable.startsWith("sb_secret_") && !PUBLISHABLE_KEY.test(publishable)) {
    findings.push({ code: "invalid_publishable_key", variable: "VITE_SUPABASE_PUBLISHABLE_KEY" });
  }
  return findings;
}

export function authPreflight(env: Env, refs: CommittedRefs): PreflightResult {
  // VERCEL_ENV set without VERCEL (e.g. exported by hand) is still judged as that Vercel environment, never as local.
  const platform: Platform = present(env, "VERCEL") || present(env, "VERCEL_ENV") ? "vercel" : "local";
  const target = deploymentTarget(env, platform);
  const configured = present(env, "VITE_SUPABASE_URL") && present(env, "VITE_SUPABASE_PUBLISHABLE_KEY");
  const findings = browserSecrets(env);
  if (!target) {
    findings.push({ code: "unknown_environment", variable: "VERCEL_ENV" });
  } else if (platform === "local") {
    findings.push(...localFindings(env, refs));
  } else if (target === "production" || AUTH_VARIABLES.some((name) => present(env, name))) {
    findings.push(...deployedFindings(env, target, refs));
  }
  return { platform, target, configured, findings };
}

/** Log lines for a result: codes and variable names only. */
export function formatPreflight({ platform, target, configured, findings }: PreflightResult): string {
  const where = `platform=${platform} target=${target ?? "unknown"}`;
  if (!findings.length) return `auth preflight: ${where}, ${configured ? "browser auth configured" : "browser auth not configured"}, ok`;
  return [`auth preflight failed: ${where}, ${findings.length} problem(s)`, ...findings.map((f) => `- ${f.code}: ${f.variable}`)].join("\n");
}
