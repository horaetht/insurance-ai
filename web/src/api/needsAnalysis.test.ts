import { afterEach, describe, expect, it, vi } from "vitest";
import { requestNeedsAnalysis, type AuthorizedFetch } from "./needsAnalysis";

const result = {
  goals: [{ type: "危疾保障", priority: 1, confidence: 0.8, reason: "" }],
  extracted_context: { age: null, dependents: null, has_children: null, years_until_funds_needed: null, risk_tolerance: null },
  needs: { income_protection: null, debt_protection: null, medical_protection: null, critical_illness: true },
  unknowns: [],
};

// The auth controller's authorizedFetch (it adds the Bearer token; tested in auth/controller.test.ts).
const sender = (respond: () => Promise<Response | null>) => vi.fn<AuthorizedFetch>(respond);
const reply = (body: unknown, status = 200) => sender(async () => new Response(JSON.stringify(body), { status }));

afterEach(() => vi.restoreAllMocks());

describe("requestNeedsAnalysis", () => {
  it("handles empty input without a request", async () => {
    const send = reply({});
    expect(await requestNeedsAnalysis("  ", send)).toEqual({ ok: false, error: "empty_input" });
    expect(send).not.toHaveBeenCalled();
  });

  it("posts only the text to our own API, through the authorized sender", async () => {
    const send = reply({ status: "ok", result });
    expect(await requestNeedsAnalysis("想要危疾保障", send)).toMatchObject({ ok: true, result: { goals: [{ type: "危疾保障" }] } });
    const [url, init] = send.mock.calls[0];
    expect(url).toBe("/api/needs-analysis");
    expect(JSON.parse(String(init?.body))).toEqual({ text: "想要危疾保障" });
    // The token is the sender's business: never in the body, the URL or this module's headers.
    expect(String(init?.body)).not.toMatch(/token|authorization|bearer/i);
  });

  it("re-validates the server's result", async () => {
    expect(await requestNeedsAnalysis("x", reply({ status: "ok", result: { ...result, goals: [{ type: "儲蓄保險", priority: 1, confidence: 1, reason: "" }] } })))
      .toEqual({ ok: false, error: "non_canonical_goal" });
    expect(await requestNeedsAnalysis("x", reply({ status: "ok", result: { goals: [] } }))).toEqual({ ok: false, error: "malformed" });
  });

  it("maps server and network errors", async () => {
    expect(await requestNeedsAnalysis("x", reply({ status: "error", error: "not_configured" }, 503))).toEqual({ ok: false, error: "not_configured" });
    expect(await requestNeedsAnalysis("x", reply({ status: "error", error: "provider_error" }, 502))).toEqual({ ok: false, error: "unavailable" });
    expect(await requestNeedsAnalysis("x", sender(async () => { throw new TypeError("Failed to fetch"); }))).toEqual({ ok: false, error: "unavailable" });
    expect(await requestNeedsAnalysis("x", sender(async () => new Response("<html>", { status: 404 })))).toEqual({ ok: false, error: "unavailable" });
  });

  it("maps auth refusals: 401 to session_expired, 403 to account_blocked, 503 to a temporary error", async () => {
    expect(await requestNeedsAnalysis("x", reply({ status: "error", error: "unauthenticated" }, 401))).toEqual({ ok: false, error: "session_expired" });
    for (const code of ["no_profile", "account_disabled", "forbidden"]) {
      expect(await requestNeedsAnalysis("x", reply({ status: "error", error: code }, 403)), code).toEqual({ ok: false, error: "account_blocked" });
    }
    for (const code of ["auth_not_configured", "auth_unavailable"]) {
      expect(await requestNeedsAnalysis("x", reply({ status: "error", error: code }, 503)), code).toEqual({ ok: false, error: "unavailable" });
    }
  });

  it("treats no session as expired: the sender sent nothing", async () => {
    const send = sender(async () => null);
    expect(await requestNeedsAnalysis("x", send)).toEqual({ ok: false, error: "session_expired" });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
