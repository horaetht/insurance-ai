import { afterEach, describe, expect, it, vi } from "vitest";
import { requestNeedsAnalysis } from "./needsAnalysis";

const result = {
  goals: [{ type: "危疾保障", priority: 1, confidence: 0.8, reason: "" }],
  extracted_context: { age: null, dependents: null, has_children: null, years_until_funds_needed: null, risk_tolerance: null },
  needs: { income_protection: null, debt_protection: null, medical_protection: null, critical_illness: true },
  unknowns: [],
};

const reply = (body: unknown, status = 200) =>
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(body), { status }));

afterEach(() => vi.restoreAllMocks());

describe("requestNeedsAnalysis", () => {
  it("handles empty input without a request", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    expect(await requestNeedsAnalysis("  ")).toEqual({ ok: false, error: "empty_input" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("posts only the text to our own API", async () => {
    const fetch = reply({ status: "ok", result });
    expect(await requestNeedsAnalysis("想要危疾保障")).toMatchObject({ ok: true, result: { goals: [{ type: "危疾保障" }] } });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("/api/needs-analysis");
    expect(JSON.parse(String(init?.body))).toEqual({ text: "想要危疾保障" });
  });

  it("re-validates the server's result", async () => {
    reply({ status: "ok", result: { ...result, goals: [{ type: "儲蓄保險", priority: 1, confidence: 1, reason: "" }] } });
    expect(await requestNeedsAnalysis("x")).toEqual({ ok: false, error: "non_canonical_goal" });
    reply({ status: "ok", result: { goals: [] } });
    expect(await requestNeedsAnalysis("x")).toEqual({ ok: false, error: "malformed" });
  });

  it("maps server and network errors", async () => {
    reply({ status: "error", error: "not_configured" }, 503);
    expect(await requestNeedsAnalysis("x")).toEqual({ ok: false, error: "not_configured" });
    reply({ status: "error", error: "provider_error" }, 502);
    expect(await requestNeedsAnalysis("x")).toEqual({ ok: false, error: "unavailable" });
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await requestNeedsAnalysis("x")).toEqual({ ok: false, error: "unavailable" });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("<html>", { status: 404 }));
    expect(await requestNeedsAnalysis("x")).toEqual({ ok: false, error: "unavailable" });
  });
});
