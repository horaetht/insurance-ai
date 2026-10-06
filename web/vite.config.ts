import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { needsAnalysisApi, productFactReviewApi } from "./server/vitePlugin.ts";

// Synthetic cases live in ../data/examples and are shared with the Python validator.
// AI settings (AI_*, ANTHROPIC_*, OPENAI_*, AZURE_OPENAI_*) and the Development review settings (SUPABASE_*,
// EXPECTED_SUPABASE_*, PRODUCT_FACT_REVIEWER_ID) are read here for the server middleware only; Vite exposes nothing
// but VITE_* variables to the browser bundle.
export default defineConfig(({ mode }) => ({
  plugins: [
    react(),
    needsAnalysisApi(loadEnv(mode, process.cwd(), ["AI_", "ANTHROPIC_", "OPENAI_", "AZURE_OPENAI_"])),
    productFactReviewApi(loadEnv(mode, process.cwd(), ["SUPABASE_", "EXPECTED_SUPABASE_", "PRODUCT_FACT_REVIEWER_"])),
  ],
  server: { fs: { allow: [".."] } },
}));
