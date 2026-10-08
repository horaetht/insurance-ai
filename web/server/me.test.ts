// GET /api/me (#52), through the real auth module with a fake JWKS and agent_profiles. No network.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentAuthFromEnv } from "./auth.ts";
import { handleMeRequest } from "./me.ts";
import { IDS, accessToken, fakeSupabase, signingKey, withBearer, type SigningKey } from "./testAuth.ts";
import { createMeMiddleware } from "./vitePlugin.ts";

let key: SigningKey;
beforeEach(async () => {
  key = await signingKey("key-1");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const reply = async (response: Response) => ({ status: response.status, body: await response.json(), headers: response.headers });

describe("GET /api/me", () => {
  it("returns the active agent's public fields only, uncached", async () => {
    const { auth } = fakeSupabase([key]);
    const { status, body, headers } = await reply(await handleMeRequest(withBearer(await accessToken(key)), auth));
    expect(status).toBe(200);
    expect(body).toEqual({ user_id: IDS.agent, display_name: "Synthetic agent", role: "agent", status: "active" });
    expect(Object.keys(body)).toEqual(["user_id", "display_name", "role", "status"]); // no email, metadata or timestamps
    expect(headers.get("cache-control")).toBe("no-store");
  });

  it.each([["manager", IDS.manager], ["admin", IDS.admin]] as const)("returns %s for an active %s", async (role, sub) => {
    const { auth } = fakeSupabase([key]);
    expect((await reply(await handleMeRequest(withBearer(await accessToken(key, { sub })), auth))).body).toMatchObject({ user_id: sub, role });
  });

  it("refuses with fixed codes: 401 without a valid token, 403 without an active profile, 503 without configuration", async () => {
    const { auth } = fakeSupabase([key]);
    const unauthenticated = await reply(await handleMeRequest(new Request("http://localhost/api/me"), auth));
    expect(unauthenticated).toMatchObject({ status: 401, body: { error: "unauthenticated" } });
    expect(unauthenticated.headers.get("www-authenticate")).toBe("Bearer");
    expect(await reply(await handleMeRequest(withBearer("a.b.c"), auth))).toMatchObject({ status: 401, body: { error: "unauthenticated" } });
    expect(await reply(await handleMeRequest(withBearer(await accessToken(key, { sub: IDS.disabled })), auth)))
      .toMatchObject({ status: 403, body: { error: "account_disabled" } });
    expect(await reply(await handleMeRequest(withBearer(await accessToken(key, { sub: IDS.stranger })), auth)))
      .toMatchObject({ status: 403, body: { error: "no_profile" } });
    const unconfigured = createAgentAuthFromEnv({}, { platform: "local" }).auth;
    expect(await reply(await handleMeRequest(withBearer(await accessToken(key)), unconfigured)))
      .toMatchObject({ status: 503, body: { error: "auth_not_configured" } });
    expect(await reply(await handleMeRequest(new Request("http://localhost/api/me", { method: "POST" }), auth)))
      .toMatchObject({ status: 405, body: { error: "method_not_allowed" } });
  });

  it("never passes on a Supabase error: the body is the fixed code alone", async () => {
    const { auth, state } = fakeSupabase([key]);
    state.profileStatus = 500;
    const response = await handleMeRequest(withBearer(await accessToken(key)), auth);
    expect(response.status).toBe(503);
    expect(await response.text()).toBe(JSON.stringify({ error: "auth_unavailable" }));
  });

  it("answers for the token's user whatever the query, body or headers claim", async () => {
    const { auth } = fakeSupabase([key]);
    const request = withBearer(await accessToken(key, { user_metadata: { role: "admin" } }), {
      headers: { "x-user-id": IDS.admin, "x-role": "admin" },
    }, `http://localhost/api/me?user_id=${IDS.admin}&role=admin`);
    expect((await reply(await handleMeRequest(request, auth))).body).toMatchObject({ user_id: IDS.agent, role: "agent" });
  });
});

describe("Vite middleware for /api/me", () => {
  let server: Server;
  let port: number;
  let auth: ReturnType<typeof fakeSupabase>["auth"];
  beforeEach(async () => {
    auth = fakeSupabase([key]).auth;
    const middleware = createMeMiddleware(auth);
    server = createServer((req, res) => middleware(req as never, res, () => {
      res.statusCode = 404;
      res.end();
    }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it("serves the shared handler and leaves other paths alone", async () => {
    const ok = await fetch(`http://127.0.0.1:${port}/api/me`, { headers: { authorization: `Bearer ${await accessToken(key)}` } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ user_id: IDS.agent });
    expect((await fetch(`http://127.0.0.1:${port}/api/me`)).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${port}/api/other`)).status).toBe(404);
  });
});
