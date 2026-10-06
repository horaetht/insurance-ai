import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { createAgentAuthFromEnv } from "./server/auth.ts";
import { meApi, needsAnalysisApi, productFactReviewApi } from "./server/vitePlugin.ts";

// Synthetic cases live in ../data/examples and are shared with the Python validator.
// AI settings (AI_*, ANTHROPIC_*, OPENAI_*, AZURE_OPENAI_*) and the Development Supabase settings (SUPABASE_*,
// EXPECTED_SUPABASE_*, PRODUCT_FACT_REVIEWER_ID; used by agent auth and the review API) are read here for the server
// middleware only; Vite exposes nothing but VITE_* variables to the browser bundle.
export default defineConfig(({ mode }) => {
  const supabaseEnv = loadEnv(mode, process.cwd(), ["SUPABASE_", "EXPECTED_SUPABASE_", "PRODUCT_FACT_REVIEWER_"]);
  const agentAuth = createAgentAuthFromEnv(supabaseEnv);
  return {
    plugins: [
      react(),
      needsAnalysisApi(loadEnv(mode, process.cwd(), ["AI_", "ANTHROPIC_", "OPENAI_", "AZURE_OPENAI_"]), agentAuth.auth),
      meApi(agentAuth),
      productFactReviewApi(supabaseEnv),
    ],
    server: { fs: { allow: [".."] } },
    // The browser Supabase Auth client (#54) in a chunk of its own, so neither chunk passes Vite's 500 kB warning.
    build: {
      rolldownOptions: { output: { codeSplitting: { groups: [{ name: "supabase", test: /node_modules[\\/]@supabase[\\/]/ }] } } },
    },
  };
});
