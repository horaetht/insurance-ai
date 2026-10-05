import { describe, expect, it } from "vitest";
import {
  CONTRACTUAL_LABELS, CONTRACTUAL_NOT_APPROVAL, POLICY_WARNING_EN, POLICY_WARNING_ZH, STATUS_LABELS, canApproveOrReject, canCorrect,
  contractualState, groupEvidence, parseAspect, parseEditorJson,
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

  it("shows brochure vs policy provisions evidence without treating either as an approval (#34)", () => {
    expect(contractualState(["product_brochure"])).toBe("brochure_only");
    expect(contractualState(["product_brochure", "policy_provisions"])).toBe("contractual_confirmed");
    expect(contractualState(["policy_provisions"])).toBe("contractual_only");
    expect(contractualState(["policy_provisions"], "REFINES")).toBe("contractual_refinement");
    expect(contractualState(["policy_provisions"], "CONFLICTS")).toBe("contractual_conflict");
    expect(contractualState(["product_brochure", "policy_provisions"], "CONFLICTS")).toBe("contractual_conflict");
    expect(contractualState(["policy_provisions"], "UNMATCHED")).toBe("needs_alignment");
    expect(contractualState(["premium_table"])).toBe("other_sources");
    expect(CONTRACTUAL_LABELS.contractual_confirmed.en).toBe("CONTRACTUAL CONFIRMED");
    expect(CONTRACTUAL_LABELS.contractual_conflict.en).toBe("CONTRACTUAL CONFLICT");
    expect(CONTRACTUAL_LABELS.contractual_refinement.en).toBe("CONTRACTUAL REFINEMENT");
    expect(Object.values(CONTRACTUAL_LABELS).some((label) => /APPROVED/.test(label.en) || label.zh.includes("核准"))).toBe(false);
    expect(CONTRACTUAL_NOT_APPROVAL).toContain("不等於已核准");
  });

  it("groups evidence brochure first, policy provisions next, keeping each group's order", () => {
    const rows = [
      { document_type: "policy_provisions", page_number: 10 }, { document_type: "product_brochure", page_number: 25 },
      { document_type: "policy_provisions", page_number: 3 },
    ];
    expect(groupEvidence(rows).map((group) => [group.label, group.items.map((item) => item.page_number)])).toEqual([
      ["產品冊子", [25]], ["保單條款", [10, 3]],
    ]);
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
