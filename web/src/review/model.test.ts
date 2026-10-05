import { describe, expect, it } from "vitest";
import {
  POLICY_WARNING_EN, POLICY_WARNING_ZH, STATUS_LABELS, canApproveOrReject, canCorrect, parseAspect, parseEditorJson,
} from "./model";

describe("review page model", () => {
  it("labels all four review states clearly", () => {
    expect(Object.fromEntries(Object.entries(STATUS_LABELS).map(([k, v]) => [k, v.en]))).toEqual({
      needs_review: "NEEDS REVIEW", approved: "APPROVED", rejected: "REJECTED", superseded: "SUPERSEDED",
    });
  });

  it("never presents brochure facts as contractual", () => {
    expect(POLICY_WARNING_EN).toBe("Product brochure information has not yet been confirmed against policy provisions.");
    expect(POLICY_WARNING_ZH).toContain("尚未與保單條款核對");
  });

  it("offers only forward actions", () => {
    expect([canApproveOrReject("needs_review"), canApproveOrReject("approved"), canApproveOrReject("rejected"), canApproveOrReject("superseded")])
      .toEqual([true, false, false, false]);
    expect([canCorrect("needs_review"), canCorrect("approved"), canCorrect("rejected"), canCorrect("superseded")]).toEqual([true, true, false, false]);
  });

  it("validates the correction editor before anything is sent", () => {
    expect(parseEditorJson('{"value": 30, "unit": "days"}', "value")).toEqual({ ok: true, value: { value: 30, unit: "days" } });
    expect(parseEditorJson("[1]", "value").ok).toBe(true);
    for (const text of ["{}", "[]", "30", "not json", "null"]) expect(parseEditorJson(text, "value").ok, text).toBe(false);
    expect(parseEditorJson("{}", "conditions")).toEqual({ ok: true, value: {} });
    expect(parseEditorJson("[]", "conditions").ok).toBe(false);
    expect(parseAspect("")).toEqual({ ok: true, value: null });
    expect(parseAspect(" cap ")).toEqual({ ok: true, value: "cap" });
    expect(parseAspect("Bad Aspect").ok).toBe(false);
  });
});
