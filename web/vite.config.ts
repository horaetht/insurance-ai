import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Synthetic cases live in ../data/examples and are shared with the Python validator.
export default defineConfig({
  plugins: [react()],
  server: { fs: { allow: [".."] } },
});
