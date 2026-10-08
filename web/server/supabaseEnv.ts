// Server-only. Which Supabase project the server may use.
//
// - The review API (#33) and the Python writers: Development only. SUPABASE_PROJECT_REF and
//   EXPECTED_SUPABASE_PROJECT_REF must both equal supabase/development-project.json (isDevelopmentRef).
// - Agent auth (#52, #56): the project follows the deployment. Production (VERCEL_ENV=production) may use only the
//   project in supabase/production-project.json; Preview, `vercel dev` and every local process only the Development
//   project. The expected ref always comes from a committed file, never from the environment alone, so two variables
//   that are wrong in the same way cannot pass. Since #60 both files name the same, shared project (insurance-ai-dev),
//   declared as shared in production-project.json; the checks are unchanged.
// - The review API is also local-only: refused in every Vercel environment (productFactReview.ts), because a shared
//   ref can no longer tell Production from Development.
// A project ref is not a secret.
import { readFileSync } from "node:fs";

// Literal URLs so Vercel's file tracing ships both files with the Functions.
const DEVELOPMENT_CONFIG = new URL("../../supabase/development-project.json", import.meta.url);
const PRODUCTION_CONFIG = new URL("../../supabase/production-project.json", import.meta.url);
export const PROJECT_REF = /^[a-z0-9]{20}$/;

type Read = (url: URL) => string;
const readFile: Read = (url) => readFileSync(url, "utf8");

function committedConfig(url: URL, read: Read): { ref: string | null; shared: unknown } {
  try {
    const config = JSON.parse(read(url)) as { project_ref?: unknown; shared_with_development?: unknown };
    const ref = typeof config.project_ref === "string" && PROJECT_REF.test(config.project_ref) ? config.project_ref : null;
    return { ref, shared: config.shared_with_development };
  } catch {
    return { ref: null, shared: undefined };
  }
}

/** The committed Development project ref, or null if the file is missing or invalid. */
export function developmentProjectRef(read: Read = readFile): string | null {
  return committedConfig(DEVELOPMENT_CONFIG, read).ref;
}

/**
 * The committed Production project ref, or null: not set, missing or invalid.
 *
 * Production may share the Development project (#60: the decision is to run on insurance-ai-dev). That must be
 * declared: `"shared_with_development": true` with the same ref as development-project.json. A Production ref equal
 * to the Development ref without the declaration, or the declaration with a different ref, is treated as not set
 * (fail closed), so a copied file or a stale flag cannot pass by accident.
 */
export function productionProjectRef(read: Read = readFile): string | null {
  const { ref, shared } = committedConfig(PRODUCTION_CONFIG, read);
  if (!ref) return null;
  const sameAsDevelopment = ref === developmentProjectRef(read);
  return (shared === true) === sameAsDevelopment ? ref : null;
}

/** True when the committed Production project is the Development project, declared as shared. */
export function productionSharesDevelopment(read: Read = readFile): boolean {
  const ref = productionProjectRef(read);
  return ref !== null && ref === developmentProjectRef(read);
}

/** True when both refs in the environment name the Development project. */
export function isDevelopmentRef(env: Record<string, string | undefined>, developmentRef: string | null): developmentRef is string {
  return Boolean(developmentRef) && env.SUPABASE_PROJECT_REF === developmentRef && env.EXPECTED_SUPABASE_PROJECT_REF === developmentRef;
}

export type DeploymentTarget = "production" | "development";
/** Where the code runs: a Vercel deployment (Functions, or a build on Vercel), or a local process. */
export type Platform = "vercel" | "local";

/**
 * The Supabase project family this process may use, or null when the environment is unknown (refused).
 *
 * - local (the Vite dev and preview servers, tests, a local build): always development, whatever VERCEL_ENV says.
 * - vercel: VERCEL_ENV decides. "production" → production; "preview" or "development" (`vercel dev`) → development;
 *   missing, empty or anything else → null. A Vercel deployment whose environment cannot be named is never treated
 *   as Production or as Development.
 */
export function deploymentTarget(env: Record<string, string | undefined>, platform: Platform): DeploymentTarget | null {
  if (platform === "local") return "development";
  const name = env.VERCEL_ENV;
  if (name === "production") return "production";
  if (name === "preview" || name === "development") return "development";
  return null;
}

export interface CommittedRefs {
  developmentRef: string | null;
  productionRef: string | null;
}

/** The committed ref for a target (null: not set). */
export const expectedRef = (target: DeploymentTarget, refs: CommittedRefs): string | null =>
  target === "production" ? refs.productionRef : refs.developmentRef;

/** The project ref of an exact `https://<ref>.supabase.co` URL (a trailing slash is allowed), or null. */
export function projectRefOfUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const exact = url.protocol === "https:" && (url.pathname === "/" || url.pathname === "") && !url.search && !url.hash
      && !url.username && !url.password && !url.port;
    const match = /^([a-z0-9]{20})\.supabase\.co$/.exec(url.hostname);
    return exact && match ? match[1] : null;
  } catch {
    return null;
  }
}

/** Headers for a server-side Data API call with the secret key (service_role). Never sent to a browser. */
export function secretKeyHeaders(secret: string): Record<string, string> {
  const headers: Record<string, string> = { apikey: secret, accept: "application/json" };
  if (secret.startsWith("eyJ")) headers.authorization = `Bearer ${secret}`; // legacy JWT service_role key
  return headers;
}
