import { homedir } from "node:os";
import { join } from "node:path";
import { teamPlugin } from "./server/teamPlugin.ts";
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { createAgentAuthFromEnv } from "./server/auth.ts";
import { authPreflight, formatPreflight } from "./server/authPreflight.ts";
import { developmentProjectRef, productionProjectRef } from "./server/supabaseEnv.ts";
import { createCatalogReadFromEnv } from "./server/productCatalog.ts";
import { meApi, needsAnalysisApi, productCatalogApi, productFactReviewApi, recommendationApi } from "./server/vitePlugin.ts";

// Agent auth preflight (#56): `vite build` stops before bundling when the auth configuration is wrong for the
// deployment (see server/authPreflight.ts). It checks every variable Vite and the server would see: the .env files
// and the process environment (on Vercel, the project's variables). Prints codes and variable names only.
function agentAuthPreflight(mode: string): Plugin {
  return {
    name: "agent-auth-preflight",
    apply: "build",
    buildStart() {
      const result = authPreflight(loadEnv(mode, process.cwd(), ""), {
        developmentRef: developmentProjectRef(),
        productionRef: productionProjectRef(),
      });
      const report = formatPreflight(result);
      if (result.findings.length) this.error(report);
      console.log(report);
    },
  };
}

// AI settings (AI_*, ANTHROPIC_*, OPENAI_*, AZURE_OPENAI_*) and the Development Supabase settings (SUPABASE_*,
// EXPECTED_SUPABASE_*, PRODUCT_FACT_REVIEWER_ID; used by agent auth and the review API) are read here for the server
// middleware only; Vite exposes nothing but VITE_* variables to the browser bundle. The dev and preview servers are
// local: agent auth accepts the Development project only (#56).
export default defineConfig(({ mode }) => {
  // VERCEL / VERCEL_ENV too: the review API refuses to run in any Vercel environment (#60).
  const supabaseEnv = loadEnv(mode, process.cwd(), ["SUPABASE_", "EXPECTED_SUPABASE_", "PRODUCT_FACT_REVIEWER_", "VERCEL"]);
  const agentAuth = createAgentAuthFromEnv(supabaseEnv, { platform: "local" });
  const catalogRead = createCatalogReadFromEnv(supabaseEnv, { platform: "local" });
  return {
    plugins: [
      agentAuthPreflight(mode),
      process.env.INSURANCE_OS_LOCAL === "1" && !process.env.VERCEL && mode === "development"
        ? teamPlugin(agentAuth.auth, join(homedir(), ".insurance-os-synthetic")) : false,
      react(),
      needsAnalysisApi(loadEnv(mode, process.cwd(), ["AI_", "ANTHROPIC_", "OPENAI_", "AZURE_OPENAI_"]), agentAuth.auth),
      meApi(agentAuth),
      productCatalogApi(catalogRead, agentAuth.auth),
      recommendationApi(catalogRead, agentAuth.auth),
      productFactReviewApi(supabaseEnv),
    ],
    server: { fs: { allow: [".."] } },
    // The browser Supabase Auth client (#54) in a chunk of its own, so neither chunk passes Vite's 500 kB warning.
    build: {
      rolldownOptions: { output: { codeSplitting: { groups: [{ name: "supabase", test: /node_modules[\\/]@supabase[\\/]/ }] } } },
    },
  };
});
