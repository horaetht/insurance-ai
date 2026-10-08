// Build preflight (#56): the environment matrix, consistency between the browser and the server configuration, key
// roles, and messages that carry names only. Synthetic refs and keys; nothing reaches the network.
import { describe, expect, it } from "vitest";
import { AUTH_VARIABLES, authPreflight, formatPreflight, type PreflightFinding } from "./authPreflight.ts";
import type { CommittedRefs } from "./supabaseEnv.ts";
import { developmentProjectRef, productionProjectRef } from "./supabaseEnv.ts";

const DEV = "devprojectref0000000";
const PROD = "prodprojectref000000";
const OTHER = "someotherprojectref0";
const REFS: CommittedRefs = { developmentRef: DEV, productionRef: PROD };
const PUBLISHABLE = "sb_publishable_synthetic_preflight";
const SECRET = "sb_secret_synthetic_preflight_value";
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const legacyKey = (role: string) => `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ role, ref: PROD })}.c2ln`;

const configFor = (ref: string) => ({
  VITE_SUPABASE_URL: `https://${ref}.supabase.co`,
  VITE_SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE,
  SUPABASE_URL: `https://${ref}.supabase.co`,
  SUPABASE_PROJECT_REF: ref,
  EXPECTED_SUPABASE_PROJECT_REF: ref,
  SUPABASE_SECRET_KEY: SECRET,
});
const production = (extra: Record<string, string | undefined> = configFor(PROD)) => ({ VERCEL: "1", VERCEL_ENV: "production", ...extra });
const preview = (extra: Record<string, string | undefined> = configFor(DEV)) => ({ VERCEL: "1", VERCEL_ENV: "preview", ...extra });
const findings = (env: Record<string, string | undefined>, refs: CommittedRefs = REFS) => authPreflight(env, refs).findings;
const codes = (list: PreflightFinding[]) => list.map((f) => `${f.code}:${f.variable}`).sort();

describe("Production builds", () => {
  it("pass with all six variables naming the committed Production project", () => {
    expect(authPreflight(production(), REFS)).toEqual({ platform: "vercel", target: "production", configured: true, findings: [] });
  });

  it("fail while the committed Production ref is not set, whatever the variables say", () => {
    for (const config of [configFor(PROD), configFor(DEV), {}]) {
      expect(codes(findings(production(config), { developmentRef: DEV, productionRef: null }))).toContain("project_not_set:supabase/production-project.json");
    }
  });

  it("fail while the committed Production ref is not set (null), whatever the variables say", () => {
    expect(codes(findings(production(configFor(PROD)), { developmentRef: DEV, productionRef: null }))).toContain("project_not_set:supabase/production-project.json");
  });

  it("fail without auth variables: every missing name is listed", () => {
    expect(codes(findings(production({})))).toEqual(AUTH_VARIABLES.map((name) => `missing_variable:${name}`).sort());
    expect(codes(findings(production({ ...configFor(PROD), SUPABASE_SECRET_KEY: "" })))).toEqual(["missing_variable:SUPABASE_SECRET_KEY"]);
  });

  it("fail when pointed at the Development project", () => {
    expect(codes(findings(production(configFor(DEV))))).toEqual([
      "other_environment_project:EXPECTED_SUPABASE_PROJECT_REF", "other_environment_project:SUPABASE_PROJECT_REF",
      "other_environment_project:SUPABASE_URL", "other_environment_project:VITE_SUPABASE_URL",
    ]);
  });
});

describe("Preview and vercel dev builds", () => {
  it("pass with no auth variables (the app shows 'not configured') or with all six naming Development", () => {
    expect(authPreflight(preview({}), REFS)).toEqual({ platform: "vercel", target: "development", configured: false, findings: [] });
    expect(findings(preview())).toEqual([]);
    expect(findings({ VERCEL: "1", VERCEL_ENV: "development", ...configFor(DEV) })).toEqual([]);
  });

  it("fail when pointed at the Production project", () => {
    expect(codes(findings(preview(configFor(PROD))))).toEqual([
      "other_environment_project:EXPECTED_SUPABASE_PROJECT_REF", "other_environment_project:SUPABASE_PROJECT_REF",
      "other_environment_project:SUPABASE_URL", "other_environment_project:VITE_SUPABASE_URL",
    ]);
  });

  it("fail when only part of the configuration is set", () => {
    const { VITE_SUPABASE_URL, VITE_SUPABASE_PUBLISHABLE_KEY } = configFor(DEV);
    expect(codes(findings(preview({ VITE_SUPABASE_URL, VITE_SUPABASE_PUBLISHABLE_KEY })))).toEqual([
      "missing_variable:EXPECTED_SUPABASE_PROJECT_REF", "missing_variable:SUPABASE_PROJECT_REF",
      "missing_variable:SUPABASE_SECRET_KEY", "missing_variable:SUPABASE_URL",
    ]);
  });
});

describe("unknown environments", () => {
  it("a Vercel build without a known VERCEL_ENV fails", () => {
    for (const vercelEnv of [undefined, "", "staging", "Production"]) {
      const env = { VERCEL: "1", ...configFor(DEV), ...(vercelEnv === undefined ? {} : { VERCEL_ENV: vercelEnv }) };
      expect(codes(findings(env)), String(vercelEnv)).toEqual(["unknown_environment:VERCEL_ENV"]);
    }
    // VERCEL_ENV without VERCEL is still judged as that environment, never as a lenient local build.
    expect(codes(findings({ VERCEL_ENV: "production", ...configFor(DEV) }))).toContain("other_environment_project:SUPABASE_URL");
    expect(codes(findings({ VERCEL_ENV: "staging" }))).toEqual(["unknown_environment:VERCEL_ENV"]);
  });
});

describe("one project, the committed one", () => {
  it("the browser and the server must name the same project", () => {
    const env = production({ ...configFor(PROD), SUPABASE_URL: `https://${OTHER}.supabase.co` });
    expect(codes(findings(env))).toEqual(["frontend_backend_mismatch:VITE_SUPABASE_URL", "wrong_project:SUPABASE_URL"]);
  });

  it("variables that agree with each other but not with the committed file fail", () => {
    for (const env of [production(configFor(OTHER)), preview(configFor(OTHER))]) {
      expect(codes(findings(env))).toEqual([
        "wrong_project:EXPECTED_SUPABASE_PROJECT_REF", "wrong_project:SUPABASE_PROJECT_REF", "wrong_project:SUPABASE_URL", "wrong_project:VITE_SUPABASE_URL",
      ]);
    }
  });

  it("URLs must be exactly https://<ref>.supabase.co and refs 20 characters", () => {
    for (const url of [`http://${PROD}.supabase.co`, `https://${PROD}.supabase.co/rest/v1`, `https://${PROD}.supabase.co.evil.example`, "not a url"]) {
      expect(codes(findings(production({ ...configFor(PROD), SUPABASE_URL: url }))), url).toEqual(["invalid_url:SUPABASE_URL"]);
    }
    expect(findings(production({ ...configFor(PROD), SUPABASE_URL: `https://${PROD}.supabase.co/` }))).toEqual([]);
    expect(codes(findings(production({ ...configFor(PROD), SUPABASE_PROJECT_REF: "PRODPROJECTREF000000" })))).toEqual(["invalid_ref:SUPABASE_PROJECT_REF"]);
  });
});

describe("key roles and secrets", () => {
  it("the browser key must be a publishable key and the server key a secret key", () => {
    expect(codes(findings(production({ ...configFor(PROD), VITE_SUPABASE_PUBLISHABLE_KEY: SECRET })))).toEqual(["secret_in_browser_variable:VITE_SUPABASE_PUBLISHABLE_KEY"]);
    expect(codes(findings(production({ ...configFor(PROD), VITE_SUPABASE_PUBLISHABLE_KEY: legacyKey("anon") })))).toEqual(["invalid_publishable_key:VITE_SUPABASE_PUBLISHABLE_KEY"]);
    expect(codes(findings(production({ ...configFor(PROD), SUPABASE_SECRET_KEY: PUBLISHABLE })))).toEqual(["invalid_secret_key:SUPABASE_SECRET_KEY"]);
    expect(codes(findings(production({ ...configFor(PROD), SUPABASE_SECRET_KEY: legacyKey("service_role") })))).toEqual(["invalid_secret_key:SUPABASE_SECRET_KEY"]);
  });

  it("no VITE_ variable may hold a secret, in any environment", () => {
    const leaks = {
      VITE_SERVICE_KEY: legacyKey("service_role"),
      VITE_COPY_OF_SECRET: `prefix-${SECRET}`,
      VITE_AI_KEY: "azure-openai-synthetic-key-value",
      VITE_HARMLESS: "hello",
    };
    for (const env of [production({ ...configFor(PROD), ...leaks }), preview({ ...configFor(DEV), ...leaks }), { ...leaks, SUPABASE_SECRET_KEY: SECRET }]) {
      const all = codes(findings({ ...env, AZURE_OPENAI_API_KEY: "azure-openai-synthetic-key-value" }));
      expect(all).toEqual(expect.arrayContaining([
        "secret_in_browser_variable:VITE_AI_KEY", "secret_in_browser_variable:VITE_COPY_OF_SECRET", "secret_in_browser_variable:VITE_SERVICE_KEY",
      ]));
      expect(all.join()).not.toContain("VITE_HARMLESS");
    }
  });
});

describe("shared project (#60): Production and Preview both name the committed shared project", () => {
  const SHARED: CommittedRefs = { developmentRef: DEV, productionRef: DEV };

  it("Production, Preview and vercel dev builds pass with all six variables naming the shared project", () => {
    expect(authPreflight(production(configFor(DEV)), SHARED)).toEqual({ platform: "vercel", target: "production", configured: true, findings: [] });
    expect(findings(preview(configFor(DEV)), SHARED)).toEqual([]);
    expect(findings({ VERCEL: "1", VERCEL_ENV: "development", ...configFor(DEV) }, SHARED)).toEqual([]);
  });

  it("the real committed files: Production and Preview accept insurance-ai-dev, and nothing else", () => {
    const refs = { developmentRef: developmentProjectRef(), productionRef: productionProjectRef() };
    expect(refs).toEqual({ developmentRef: "pnpqygovifkiblnlxcnd", productionRef: "pnpqygovifkiblnlxcnd" });
    expect(findings(production(configFor("pnpqygovifkiblnlxcnd")), refs)).toEqual([]);
    expect(findings(preview(configFor("pnpqygovifkiblnlxcnd")), refs)).toEqual([]);
    expect(codes(findings(production(configFor(OTHER)), refs))).toContain("wrong_project:SUPABASE_URL");
  });

  it("another project, URL/ref mismatches, missing settings and wrong key types still fail", () => {
    for (const env of [production, preview]) {
      expect(codes(findings(env(configFor(OTHER)), SHARED))).toEqual([
        "wrong_project:EXPECTED_SUPABASE_PROJECT_REF", "wrong_project:SUPABASE_PROJECT_REF", "wrong_project:SUPABASE_URL", "wrong_project:VITE_SUPABASE_URL",
      ]);
      expect(codes(findings(env({ ...configFor(DEV), SUPABASE_URL: `https://${OTHER}.supabase.co` }), SHARED))).toEqual(["frontend_backend_mismatch:VITE_SUPABASE_URL", "wrong_project:SUPABASE_URL"]);
      expect(codes(findings(env({ ...configFor(DEV), EXPECTED_SUPABASE_PROJECT_REF: OTHER }), SHARED))).toEqual(["wrong_project:EXPECTED_SUPABASE_PROJECT_REF"]);
      expect(codes(findings(env({ ...configFor(DEV), SUPABASE_SECRET_KEY: "" }), SHARED))).toEqual(["missing_variable:SUPABASE_SECRET_KEY"]);
      expect(codes(findings(env({ ...configFor(DEV), SUPABASE_SECRET_KEY: PUBLISHABLE }), SHARED))).toEqual(["invalid_secret_key:SUPABASE_SECRET_KEY"]);
      expect(codes(findings(env({ ...configFor(DEV), VITE_SUPABASE_PUBLISHABLE_KEY: SECRET }), SHARED))).toEqual(["secret_in_browser_variable:VITE_SUPABASE_PUBLISHABLE_KEY"]);
      expect(codes(findings(env({ ...configFor(DEV), VITE_SUPABASE_PUBLISHABLE_KEY: legacyKey("anon") }), SHARED))).toEqual(["invalid_publishable_key:VITE_SUPABASE_PUBLISHABLE_KEY"]);
    }
    expect(codes(findings(production({}), SHARED))).toEqual(AUTH_VARIABLES.map((name) => `missing_variable:${name}`).sort());
    expect(codes(findings({ VERCEL: "1", ...configFor(DEV) }, SHARED))).toEqual(["unknown_environment:VERCEL_ENV"]);
    expect(codes(findings({ VERCEL: "1", VERCEL_ENV: "staging", ...configFor(DEV) }, SHARED))).toEqual(["unknown_environment:VERCEL_ENV"]);
  });

  it("local builds may use the shared project; other server refs still fail", () => {
    expect(findings(configFor(DEV), SHARED)).toEqual([]);
    expect(codes(findings({ SUPABASE_PROJECT_REF: OTHER }, SHARED))).toEqual(["wrong_project:SUPABASE_PROJECT_REF"]);
  });
});

describe("local builds (CI, the UI check, a developer machine)", () => {
  it("may use synthetic browser settings, or none", () => {
    const synthetic = { VITE_SUPABASE_URL: "https://uicheckprojectref000.supabase.co", VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_ui_check_synthetic" };
    expect(authPreflight(synthetic, REFS)).toEqual({ platform: "local", target: "development", configured: true, findings: [] });
    expect(authPreflight({}, REFS)).toEqual({ platform: "local", target: "development", configured: false, findings: [] });
    expect(findings(configFor(DEV))).toEqual([]);
  });

  it("never the Production project, and server variables name Development only", () => {
    expect(codes(findings(configFor(PROD)))).toEqual([
      "other_environment_project:EXPECTED_SUPABASE_PROJECT_REF", "other_environment_project:SUPABASE_PROJECT_REF",
      "other_environment_project:SUPABASE_URL", "other_environment_project:VITE_SUPABASE_URL",
    ]);
    expect(codes(findings({ SUPABASE_PROJECT_REF: OTHER }))).toEqual(["wrong_project:SUPABASE_PROJECT_REF"]);
    expect(codes(findings({ VITE_SUPABASE_PUBLISHABLE_KEY: SECRET }))).toEqual(["secret_in_browser_variable:VITE_SUPABASE_PUBLISHABLE_KEY"]);
  });
});

describe("messages", () => {
  it("name codes and variables only, never a value", () => {
    const env = production({
      ...configFor(DEV), SUPABASE_SECRET_KEY: PUBLISHABLE, VITE_SUPABASE_PUBLISHABLE_KEY: SECRET, VITE_LEAK: legacyKey("service_role"),
    });
    const text = formatPreflight(authPreflight(env, REFS));
    expect(text).toMatch(/^auth preflight failed: platform=vercel target=production, \d+ problem\(s\)/);
    for (const value of [DEV, PROD, SECRET, PUBLISHABLE, legacyKey("service_role"), "supabase.co"]) expect(text).not.toContain(value);
    expect(formatPreflight(authPreflight(production(), REFS))).toBe("auth preflight: platform=vercel target=production, browser auth configured, ok");
  });
});
