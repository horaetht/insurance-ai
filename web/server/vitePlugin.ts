// Mounts POST /api/needs-analysis on the Vite dev and preview servers so local runs use the same
// handler as the Vercel function. Runs in Node only; keys never reach the browser bundle.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Connect, Plugin } from "vite";
import { MAX_BODY_BYTES, errorResponse, handleNeedsAnalysisRequest, type NeedsAnalysisProvider } from "./needsAnalysis.ts";
import {
  MAX_REVIEW_BODY_BYTES, REVIEW_PREFIX, createReviewServiceFromEnv, handleProductFactReviewRequest, reviewError, type ReviewService,
} from "./productFactReview.ts";
import { createProviderFromEnv } from "./providers.ts";
import type { AgentAuth } from "./auth.ts";
import { ME_PATH, handleMeRequest } from "./me.ts";
import { PRODUCT_CATALOG_PATH, handleProductCatalogRequest, type CatalogRead } from "./productCatalog.ts";
import { MAX_RECOMMENDATION_BODY_BYTES, RECOMMENDATION_PATH, handleRecommendationRequest, recommendationError } from "./recommendation.ts";

export const NEEDS_ANALYSIS_PATH = "/api/needs-analysis";

// Collects the body up to `limit` bytes. Returns null as soon as the declared or received size
// passes the limit; the rest of the upload is neither read into memory nor waited for.
export function readNodeBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Buffer | null> {
  if (Number(req.headers["content-length"]) > limit) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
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

export function createNeedsAnalysisMiddleware(provider: NeedsAnalysisProvider | null, auth: AgentAuth): Connect.NextHandleFunction {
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
      await send(await handleNeedsAnalysisRequest(request, provider, auth), res);
    };
    handle().catch(next);
  };
}

export function needsAnalysisApi(env: Record<string, string | undefined>, auth: AgentAuth): Plugin {
  const middleware = createNeedsAnalysisMiddleware(createProviderFromEnv(env), auth);
  return {
    name: "needs-analysis-api",
    configureServer: (server) => void server.middlewares.use(middleware),
    configurePreviewServer: (server) => void server.middlewares.use(middleware),
  };
}

// GET /api/me (#52). Headers only: there is no request body.
export function createMeMiddleware(auth: AgentAuth): Connect.NextHandleFunction {
  return (req, res, next) => {
    if (req.url?.split("?")[0] !== ME_PATH) return next();
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(key, value);
    }
    const request = new Request(`http://localhost${req.url}`, { method: req.method ?? "GET", headers });
    handleMeRequest(request, auth).then((response) => send(response, res)).catch(next);
  };
}

// Agent auth for the dev / preview server, from the same server-only environment as the Vercel functions. Without a
// Development configuration every protected route answers 503 auth_not_configured; the reasons are logged once.
export function meApi({ auth, problems }: { auth: AgentAuth; problems: readonly string[] }): Plugin {
  const middleware = createMeMiddleware(auth);
  return {
    name: "me-api",
    configureServer: (server) => {
      if (problems.length) server.config.logger.info(`agent auth: ${problems.join(", ")} (protected routes answer auth_not_configured)`);
      server.middlewares.use(middleware);
    },
    configurePreviewServer: (server) => void server.middlewares.use(middleware),
  };
}

// GET /api/product-catalog (#64). Headers only, like /api/me; the same agent auth and the same project.
export function createProductCatalogMiddleware(read: CatalogRead | null, auth: AgentAuth): Connect.NextHandleFunction {
  return (req, res, next) => {
    if (req.url?.split("?")[0] !== PRODUCT_CATALOG_PATH) return next();
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(key, value);
    }
    const request = new Request(`http://localhost${req.url}`, { method: req.method ?? "GET", headers });
    handleProductCatalogRequest(request, read, auth).then((response) => send(response, res)).catch(next);
  };
}

export function productCatalogApi(read: CatalogRead | null, auth: AgentAuth): Plugin {
  const middleware = createProductCatalogMiddleware(read, auth);
  return {
    name: "product-catalog-api",
    configureServer: (server) => void server.middlewares.use(middleware),
    configurePreviewServer: (server) => void server.middlewares.use(middleware),
  };
}

// POST /api/recommendation (#81): the same agent auth and catalogue reader as /api/product-catalog, with a bounded body.
export function createRecommendationMiddleware(read: CatalogRead | null, auth: AgentAuth): Connect.NextHandleFunction {
  return (req, res, next) => {
    if (req.url?.split("?")[0] !== RECOMMENDATION_PATH) return next();
    const handle = async () => {
      const method = req.method ?? "GET";
      const body = method === "GET" || method === "HEAD" ? undefined : await readNodeBody(req, MAX_RECOMMENDATION_BODY_BYTES);
      if (body === null) {
        res.setHeader("connection", "close");
        return send(recommendationError("payload_too_large"), res);
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(key, value);
      }
      const request = new Request(`http://localhost${req.url}`, { method, headers, body: body && new Uint8Array(body) });
      await send(await handleRecommendationRequest(request, read, auth), res);
    };
    handle().catch(next);
  };
}

export function recommendationApi(read: CatalogRead | null, auth: AgentAuth): Plugin {
  const middleware = createRecommendationMiddleware(read, auth);
  return {
    name: "recommendation-api",
    configureServer: (server) => void server.middlewares.use(middleware),
    configurePreviewServer: (server) => void server.middlewares.use(middleware),
  };
}

// Product Fact review API (#33). Local only: mounted on the dev / preview server, answered for loopback
// clients only (a preview started with --host is still not reachable from other machines), and absent from
// the Vercel build. Without a Development configuration every route answers 503 not_configured.
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function createProductFactReviewMiddleware(service: ReviewService): Connect.NextHandleFunction {
  return (req, res, next) => {
    const path = req.url?.split("?")[0] ?? "";
    if (path !== REVIEW_PREFIX && !path.startsWith(`${REVIEW_PREFIX}/`)) return next();
    const handle = async () => {
      if (!LOOPBACK.has(req.socket?.remoteAddress ?? "")) return send(reviewError("forbidden"), res);
      const method = req.method ?? "GET";
      const body = method === "GET" || method === "HEAD" ? undefined : await readNodeBody(req, MAX_REVIEW_BODY_BYTES);
      if (body === null) {
        res.setHeader("connection", "close");
        return send(reviewError("payload_too_large"), res);
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(key, value);
      }
      const request = new Request(`http://localhost${req.url}`, { method, headers, body: body && new Uint8Array(body) });
      await send(await handleProductFactReviewRequest(request, service), res);
    };
    handle().catch(next);
  };
}

export function productFactReviewApi(env: Record<string, string | undefined>): Plugin {
  const { service, problems } = createReviewServiceFromEnv(env);
  const middleware = createProductFactReviewMiddleware(service);
  return {
    name: "product-fact-review-api",
    configureServer: (server) => {
      if (problems.length) server.config.logger.info(`product fact review API: ${problems.join(", ")} (routes answer not_configured)`);
      server.middlewares.use(middleware);
    },
    configurePreviewServer: (server) => void server.middlewares.use(middleware),
  };
}
