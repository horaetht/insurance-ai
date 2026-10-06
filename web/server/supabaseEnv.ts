// Server-only. The Development guard shared by the server routes that reach Supabase (the review API, #33, and agent
// auth, #52): the same rule as the Python writers. SUPABASE_PROJECT_REF and EXPECTED_SUPABASE_PROJECT_REF must both
// equal supabase/development-project.json; there is no Production configuration. A project ref is not a secret.
import { readFileSync } from "node:fs";

const DEVELOPMENT_CONFIG = new URL("../../supabase/development-project.json", import.meta.url);

export function developmentProjectRef(read: (url: URL) => string = (url) => readFileSync(url, "utf8")): string | null {
  try {
    const ref = (JSON.parse(read(DEVELOPMENT_CONFIG)) as { project_ref?: unknown }).project_ref;
    return typeof ref === "string" && /^[a-z0-9]{20}$/.test(ref) ? ref : null;
  } catch {
    return null;
  }
}

/** True when both refs in the environment name the Development project. */
export function isDevelopmentRef(env: Record<string, string | undefined>, developmentRef: string | null): developmentRef is string {
  return Boolean(developmentRef) && env.SUPABASE_PROJECT_REF === developmentRef && env.EXPECTED_SUPABASE_PROJECT_REF === developmentRef;
}

/** Headers for a server-side Data API call with the secret key (service_role). Never sent to a browser. */
export function secretKeyHeaders(secret: string): Record<string, string> {
  const headers: Record<string, string> = { apikey: secret, accept: "application/json" };
  if (secret.startsWith("eyJ")) headers.authorization = `Bearer ${secret}`; // legacy JWT service_role key
  return headers;
}
