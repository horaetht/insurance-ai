// Mounts POST /api/needs-analysis on the Vite dev and preview servers so local runs use the same
// handler as the Vercel function. Runs in Node only; keys never reach the browser bundle.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Connect, Plugin } from "vite";
import { handleNeedsAnalysisRequest } from "./needsAnalysis.ts";
import { createProviderFromEnv } from "./providers.ts";

export const NEEDS_ANALYSIS_PATH = "/api/needs-analysis";

async function toRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(key, value);
  }
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks);
  return new Request(`http://localhost${req.url ?? "/"}`, { method: req.method, headers, body });
}

async function send(response: Response, res: ServerResponse) {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => res.setHeader(key, value));
  res.end(await response.text());
}

export function needsAnalysisApi(env: Record<string, string | undefined>): Plugin {
  const provider = createProviderFromEnv(env);
  const middleware: Connect.NextHandleFunction = (req, res, next) => {
    if (req.url?.split("?")[0] !== NEEDS_ANALYSIS_PATH) return next();
    toRequest(req)
      .then((request) => handleNeedsAnalysisRequest(request, provider))
      .then((response) => send(response, res))
      .catch(next);
  };
  return {
    name: "needs-analysis-api",
    configureServer: (server) => void server.middlewares.use(middleware),
    configurePreviewServer: (server) => void server.middlewares.use(middleware),
  };
}
