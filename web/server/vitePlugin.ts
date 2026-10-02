// Mounts POST /api/needs-analysis on the Vite dev and preview servers so local runs use the same
// handler as the Vercel function. Runs in Node only; keys never reach the browser bundle.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Connect, Plugin } from "vite";
import { MAX_BODY_BYTES, errorResponse, handleNeedsAnalysisRequest, type NeedsAnalysisProvider } from "./needsAnalysis.ts";
import { createProviderFromEnv } from "./providers.ts";

export const NEEDS_ANALYSIS_PATH = "/api/needs-analysis";

// Collects the body up to MAX_BODY_BYTES. Returns null as soon as the declared or received size
// passes the limit; the rest of the upload is neither read into memory nor waited for.
export function readNodeBody(req: IncomingMessage): Promise<Buffer | null> {
  if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        cleanup();
        req.pause();
        resolve(null);
      } else {
        chunks.push(chunk);
      }
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

async function send(response: Response, res: ServerResponse) {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => res.setHeader(key, value));
  res.end(await response.text());
}

export function createNeedsAnalysisMiddleware(provider: NeedsAnalysisProvider | null): Connect.NextHandleFunction {
  return (req, res, next) => {
    if (req.url?.split("?")[0] !== NEEDS_ANALYSIS_PATH) return next();
    const handle = async () => {
      const method = req.method ?? "GET";
      const body = method === "GET" || method === "HEAD" ? undefined : await readNodeBody(req);
      if (body === null) {
        // Unread upload data remains; close the connection rather than drain it.
        res.setHeader("connection", "close");
        return send(errorResponse("payload_too_large"), res);
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(key, value);
      }
      const request = new Request(`http://localhost${req.url}`, { method, headers, body: body && new Uint8Array(body) });
      await send(await handleNeedsAnalysisRequest(request, provider), res);
    };
    handle().catch(next);
  };
}

export function needsAnalysisApi(env: Record<string, string | undefined>): Plugin {
  const middleware = createNeedsAnalysisMiddleware(createProviderFromEnv(env));
  return {
    name: "needs-analysis-api",
    configureServer: (server) => void server.middlewares.use(middleware),
    configurePreviewServer: (server) => void server.middlewares.use(middleware),
  };
}
