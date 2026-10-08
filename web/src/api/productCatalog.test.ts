import { describe, expect, it, vi } from "vitest";
import type { AuthorizedFetch } from "./needsAnalysis";
import { requestProductCatalog } from "./productCatalog";

const reply = (body: unknown, status = 200) => vi.fn<AuthorizedFetch>(async () => new Response(JSON.stringify(body), { status }));

describe("requestProductCatalog", () => {
  it("reads our own API with GET and re-validates the snapshot", async () => {
    const send = reply({ status: "ok", result: { generated_at: "2026-10-08T00:00:00Z", products: [] } });
    expect(await requestProductCatalog(send)).toEqual({ ok: true, snapshot: { generated_at: "2026-10-08T00:00:00Z", products: [] } });
    expect(send.mock.calls[0][0]).toBe("/api/product-catalog");
    expect(send.mock.calls[0][1]?.method).toBe("GET");
    expect(await requestProductCatalog(reply({ status: "ok", result: { products: [{ slug: "x" }] } }))).toEqual({ ok: false, error: "malformed" });
  });

  it("maps every failure to a real state, never to a fallback catalogue", async () => {
    const cases: [AuthorizedFetch, string][] = [
      [reply({ status: "error", error: "not_configured" }, 503), "not_configured"],
      [reply({ status: "error", error: "auth_not_configured" }, 503), "not_configured"],
      [reply({ status: "error", error: "unavailable" }, 503), "unavailable"],
      [reply({ status: "error", error: "unauthenticated" }, 401), "session_expired"],
      [reply({ status: "error", error: "account_disabled" }, 403), "account_blocked"],
      [vi.fn<AuthorizedFetch>(async () => null), "session_expired"],
      [vi.fn<AuthorizedFetch>(async () => Promise.reject(new TypeError("network"))), "unavailable"],
      [vi.fn<AuthorizedFetch>(async () => new Response("<html>", { status: 200 })), "unavailable"],
    ];
    for (const [send, error] of cases) expect(await requestProductCatalog(send)).toEqual({ ok: false, error });
  });
});
