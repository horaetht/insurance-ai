// Deployment check for the Vercel Functions (#81). Vite, Vitest and the UI check resolve imports like a bundler, so they
// cannot see what Vercel's Node builder does with api/*.ts: compile with the root tsconfig.json (NodeNext, the one
// Vercel uses), then load every entry as Node ESM. An extensionless relative import, for example, compiles to a path
// Node cannot find and the deployed function fails before it runs (seen on the PR #82 Preview). This check:
//
//   1. compiles api/ with ../tsconfig.json into a temporary directory and fails on any compiler error;
//   2. imports every compiled api/*.js in a fresh Node process with an empty environment (no Supabase, AI or Vercel
//      settings, so nothing can reach a network or need a secret) and calls each exported handler once without a token,
//      requiring a JSON reply rather than a crash.
//
// Exits non-zero on any failure. Prints file names, status codes and error codes only.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const web = join(root, "web");
const out = mkdtempSync(join(tmpdir(), "insurance-ai-api-check-"));
const failures = [];
const entries = readdirSync(join(root, "api")).filter((name) => name.endsWith(".ts")).sort();

try {
  const tsc = spawnSync(process.execPath, [join(web, "node_modules/typescript/bin/tsc"), "-p", join(root, "tsconfig.json"), "--outDir", out], {
    encoding: "utf8",
  });
  if (tsc.status !== 0) failures.push(`compile (tsc exit ${tsc.status}):\n${(tsc.stdout + tsc.stderr).trim()}`);

  // What the deployed function has next to it: the ESM package markers, the committed project refs and node_modules.
  cpSync(join(root, "api/package.json"), join(out, "api/package.json"));
  cpSync(join(web, "package.json"), join(out, "web/package.json"));
  cpSync(join(root, "supabase"), join(out, "supabase"), { recursive: true, filter: (src) => !src.includes("migrations") });
  symlinkSync(join(web, "node_modules"), join(out, "node_modules"), "junction");

  const probe = join(out, "probe.mjs");
  writeFileSync(
    probe,
    `const mod = await import(process.argv[2]);
const methods = ["GET", "POST"].filter((m) => typeof mod[m] === "function");
if (methods.length === 0) throw new Error("no GET or POST handler exported");
for (const method of methods) {
  const response = await mod[method](new Request("http://localhost/api/check", { method, headers: { "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined }));
  const body = await response.json();
  console.log(method + " " + response.status + " " + (body.error ?? body.status ?? "ok"));
}
`,
  );
  for (const entry of entries) {
    const compiled = join(out, "api", entry.replace(/\.ts$/, ".js"));
    // Only what Node needs to run: no inherited Supabase, AI or Vercel variables.
    const env = { PATH: process.env.PATH ?? "", SYSTEMROOT: process.env.SYSTEMROOT ?? "" };
    const run = spawnSync(process.execPath, [probe, new URL(`file:///${compiled.replace(/\\/g, "/")}`).href], { encoding: "utf8", env, timeout: 20_000 });
    const replies = run.stdout.trim().split("\n").filter(Boolean);
    if (run.status !== 0 || replies.length === 0) {
      const reason = (run.stderr.match(/(ERR_[A-Z_]+|Error: [^\n]+)/) ?? ["unknown failure"])[0];
      failures.push(`load api/${entry}: ${reason}`);
    } else {
      console.log(`api/${entry}: loads; ${replies.join("; ")}`);
      if (replies.some((line) => / 5\d\d (?!auth_not_configured|not_configured)/.test(line))) failures.push(`api/${entry}: unexpected server error (${replies.join("; ")})`);
    }
  }
} finally {
  // Remove the link itself first (a junction on Windows needs rmdir), never the linked node_modules.
  const link = join(out, "node_modules");
  try {
    unlinkSync(link);
  } catch {
    try {
      rmdirSync(link);
    } catch {}
  }
  if (!existsSync(link)) rmSync(out, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\napi check failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`api check: ${entries.length} Vercel Function entries compile with the root tsconfig and load as Node ESM.`);
