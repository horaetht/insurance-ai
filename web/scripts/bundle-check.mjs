// Runs after `vite build` (#54): the browser bundle in dist/ must contain no server secret, no server-only module and
// no secret key value, and (#64) none of the synthetic evaluation cases or their drafted analysis. Fails the build otherwise. Prints only file names and rule names, never a matched value.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const files = (dir) => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? files(path) : [path];
});

// Names that only server code reads, and markers of server-only modules (auth.ts, the review API, providers).
const FORBIDDEN = [
  "SUPABASE_SECRET_KEY", "SUPABASE_JWT_SECRET", "SUPABASE_PROJECT_REF", "EXPECTED_SUPABASE_PROJECT_REF",
  "PRODUCT_FACT_REVIEWER_ID", "AZURE_OPENAI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY",
  "createRemoteJWKSet", "/rest/v1/agent_profiles", "auth error=", "needs-analysis error=", "product-fact-review error=",
  "/rest/v1/rpc/", "/rest/v1/product", "product-catalog error=", "recommendation error=",
];
// The synthetic cases (data/examples) are for tests and the validator only (#64): every case id, occupation text and
// drafted direction reason. (Other draft fields reuse the app's own flag wording, so they cannot serve as markers.)
const examplesDir = fileURLToPath(new URL("../../data/examples/", import.meta.url));
const FIXTURE_MARKERS = readdirSync(examplesDir)
  .filter((name) => name.endsWith(".json"))
  .flatMap((name) => {
    const fixture = JSON.parse(readFileSync(join(examplesDir, name), "utf8"));
    const directions = [...fixture.draft_analysis.candidate_directions, ...fixture.draft_analysis.not_suitable_directions];
    return [fixture.case_id, fixture.occupation_summary, ...directions.map((d) => d.reason)].filter(
      (text) => typeof text === "string" && text.length >= 6,
    );
  });
// Values of secrets present in this build's environment (e.g. on Vercel) must not appear either.
const SECRET_ENV = ["SUPABASE_SECRET_KEY", "SUPABASE_JWT_SECRET", "AZURE_OPENAI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
const SECRET_KEY_VALUE = /sb_secret_[A-Za-z0-9_-]{6,}/; // a key, not supabase-js's own "sb_secret_" prefix check
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.(eyJ[A-Za-z0-9_-]+)\.[A-Za-z0-9_-]*/g;

function jwtRole(payload) {
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")).role;
  } catch {
    return undefined;
  }
}

const problems = [];
for (const file of files(dist)) {
  const name = file.slice(dist.length);
  const text = readFileSync(file, "utf8");
  for (const marker of FORBIDDEN) if (text.includes(marker)) problems.push(`${name}: server-only name "${marker}"`);
  for (const marker of FIXTURE_MARKERS) if (text.includes(marker)) problems.push(`${name}: synthetic case content "${marker}"`);
  if (SECRET_KEY_VALUE.test(text)) problems.push(`${name}: an sb_secret_ key value`);
  for (const [, payload] of text.matchAll(JWT)) {
    const role = jwtRole(payload);
    if (role !== "anon") problems.push(`${name}: a JWT with role ${JSON.stringify(role)} (only a legacy anon key may be public)`);
  }
  for (const variable of SECRET_ENV) {
    const value = process.env[variable];
    if (value && value.length >= 8 && text.includes(value)) problems.push(`${name}: the value of ${variable}`);
  }
  // #68: commit metadata must not ride along either (Vercel adds VITE_VERCEL_* copies of its git variables). Only the
  // commit-specific values: the repository slug and owner are legitimately part of names such as the storage key.
  for (const [variable, value] of Object.entries(process.env)) {
    if (!/^(VITE_)?VERCEL_GIT_(COMMIT_MESSAGE|COMMIT_SHA|PREVIOUS_SHA|COMMIT_AUTHOR_LOGIN|COMMIT_AUTHOR_NAME|COMMIT_AUTHOR_EMAIL)$/.test(variable)) continue;
    if (!value || value.length < 8) continue;
    if (text.includes(value)) problems.push(`${name}: the value of ${variable}`);
  }
}

if (problems.length) {
  console.error(`bundle check failed (${problems.length}):\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log(`bundle check: ${files(dist).length} file(s), no server secrets, server-only modules or synthetic cases.`);
