import type { Plugin } from "vite";
import type { AgentAuth } from "./auth.ts";
import { readNodeBody } from "./vitePlugin.ts";

// Explicit dev-only opt-in. Keep the data directory outside Vite's served tree.
export function teamPlugin(auth: AgentAuth, directory: string): Plugin {
  return {
    name: "local-synthetic-team",
    apply: "serve",
    config: () => ({ define: { "import.meta.env.VITE_TEAM_LOCAL_MODE": JSON.stringify("on") } }),
    configureServer(server) {
      const open = async () => {
        const { PGlite } = await import("@electric-sql/pglite");
        const { prepareTeam, teamRequest } = await import("../db/teamSnapshot.ts");
        const db = new PGlite(directory);
        await prepareTeam(db);
        return { db, teamRequest };
      };
      let connection: ReturnType<typeof open> | undefined;
      server.httpServer?.once("close", () => { void connection?.then(({ db }) => db.close()).catch(() => {}); });
      server.middlewares.use(async (req, res, next) => {
        if (req.url !== "/api/local-team") return next();
        res.setHeader("cache-control", "no-store");
        res.setHeader("content-type", "application/json");
        const fail = (status: number) => { res.statusCode = status; res.end("{}"); };
        const host = req.headers.host ?? "";
        if (!["::1","127.0.0.1","::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") ||
            !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) ||
            (req.headers.origin && req.headers.origin !== "http://" + host) ||
            !req.headers.authorization?.startsWith("Bearer ")) return fail(403);
        if (req.method !== "GET" && req.method !== "POST") return fail(405);
        try {
          const body = req.method === "POST" ? await readNodeBody(req, 4096) : undefined;
          if (body === null) return fail(413);
          const request = new Request("http://localhost/api/local-team", {
            method: req.method, headers: { authorization: req.headers.authorization }, body: body?.toString("utf8"),
          });
          const { db, teamRequest } = await (connection ??= open());
          const response = await teamRequest(db, auth, request);
          res.statusCode = response.status;
          res.end(await response.text());
        } catch { fail(500); }
      });
    },
  };
}
