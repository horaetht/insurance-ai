import { describe, expect, it } from "vitest";
import { cases } from "./syntheticCases";
import type { Client } from "./client";
import {
  confirmedPatch,
  contextConflicts,
  contextLabels,
  fieldSuggestions,
  hasRecognizedNeed,
  mergeGoals,
  parseNeedsAnalysis,
  type NeedsAnalysisResult,
} from "./needsAnalysis";

const byId = (id: string): Client => {
  const client = cases.find((c) => c.case_id === id);
  if (!client) throw new Error(`missing ${id}`);
  return structuredClone(client);
};

const emptyContext = { age: null, dependents: null, has_children: null, years_until_funds_needed: null, risk_tolerance: null };
const emptyNeeds = { income_protection: null, debt_protection: null, medical_protection: null, critical_illness: null };

// Shape of a well-formed model answer for the example sentence in the form.
const sample = () => ({
  goals: [
    { type: "醫療保障", priority: 2, confidence: 0.9, reason: "希望補足醫療保障" },
    { type: "家庭保障", priority: 1, confidence: 0.97, reason: "希望發生意外時家人仍有收入" },
    { type: "危疾保障", priority: 3, confidence: 0.85, reason: "希望補足危疾保障" },
  ],
  extracted_context: { ...emptyContext, has_children: true },
  needs: { ...emptyNeeds, income_protection: true, medical_protection: true, critical_illness: true },
  unknowns: ["子女人數", "現有保障"],
});

const parsed = (raw: unknown): NeedsAnalysisResult => {
  const result = parseNeedsAnalysis(raw);
  if (!result.ok) throw new Error(result.detail);
  return result.value;
};

describe("parseNeedsAnalysis", () => {
  it("accepts canonical goals and orders them by priority", () => {
    const result = parsed(sample());
    expect(result.goals.map((g) => [g.priority, g.type])).toEqual([
      [1, "家庭保障"],
      [2, "醫療保障"],
      [3, "危疾保障"],
    ]);
    expect(result.extracted_context.has_children).toBe(true);
    expect(hasRecognizedNeed(result)).toBe(true);
  });

  it("rejects a goal outside GOAL_OPTIONS", () => {
    const raw = sample();
    raw.goals[0].type = "意外保障";
    expect(parseNeedsAnalysis(raw)).toMatchObject({ ok: false, error: "non_canonical_goal" });
  });

  it.each([
    ["non-object", "家庭保障"],
    ["null", null],
    ["goals not an array", { ...sample(), goals: "家庭保障" }],
    ["confidence above 1", { ...sample(), goals: [{ type: "家庭保障", priority: 1, confidence: 1.4, reason: "" }] }],
    ["fractional priority", { ...sample(), goals: [{ type: "家庭保障", priority: 1.5, confidence: 0.5, reason: "" }] }],
    ["missing reason", { ...sample(), goals: [{ type: "家庭保障", priority: 1, confidence: 0.5 }] }],
    ["extra goal field", { ...sample(), goals: [{ type: "家庭保障", priority: 1, confidence: 0.5, reason: "", product: "X" }] }],
    ["extra top-level field", { ...sample(), recommended_product: "X" }],
    ["unknown context field", { ...sample(), extracted_context: { ...emptyContext, income: 30000 } }],
    ["negative age", { ...sample(), extracted_context: { ...emptyContext, age: -1 } }],
    ["string age", { ...sample(), extracted_context: { ...emptyContext, age: "40" } }],
    ["bad risk level", { ...sample(), extracted_context: { ...emptyContext, risk_tolerance: "aggressive" } }],
    ["unknown need", { ...sample(), needs: { ...emptyNeeds, guaranteed_return: true } }],
    ["non-boolean need", { ...sample(), needs: { ...emptyNeeds, income_protection: "yes" } }],
    ["non-string unknown", { ...sample(), unknowns: [1] }],
  ])("rejects malformed output: %s", (_label, raw) => {
    expect(parseNeedsAnalysis(raw)).toMatchObject({ ok: false, error: "malformed" });
  });

  it("collapses duplicate goals, keeping the best-ranked entry, and renumbers priorities", () => {
    const result = parsed({
      ...sample(),
      goals: [
        { type: "醫療保障", priority: 4, confidence: 0.6, reason: "後" },
        { type: "醫療保障", priority: 2, confidence: 0.9, reason: "先" },
        { type: "家庭保障", priority: 2, confidence: 0.95, reason: "" },
      ],
    });
    expect(result.goals.map((g) => [g.priority, g.type, g.reason])).toEqual([
      [1, "家庭保障", ""],
      [2, "醫療保障", "先"],
    ]);
  });

  it("breaks priority ties deterministically", () => {
    const tie = (order: string[]) =>
      parsed({ ...sample(), goals: order.map((type) => ({ type, priority: 1, confidence: 0.8, reason: "" })) }).goals.map((g) => g.type);
    expect(tie(["危疾保障", "醫療保障"])).toEqual(tie(["醫療保障", "危疾保障"]));
    expect(tie(["危疾保障", "醫療保障"])).toEqual(["醫療保障", "危疾保障"]);
  });

  it("treats missing context and need keys as unknown, not false", () => {
    const result = parsed({ goals: [], extracted_context: {}, needs: {}, unknowns: [] });
    expect(result.extracted_context).toEqual(emptyContext);
    expect(result.needs).toEqual(emptyNeeds);
    expect(hasRecognizedNeed(result)).toBe(false);
  });

  it("caps and de-duplicates free text", () => {
    const result = parsed({ ...sample(), unknowns: ["子女人數", " 子女人數 ", "", "x".repeat(500)] });
    expect(result.unknowns).toHaveLength(2);
    expect(result.unknowns[1].length).toBeLessThanOrEqual(120);
  });
});

describe("mergeGoals", () => {
  it("keeps manual order and appends new goals in AI priority order", () => {
    expect(mergeGoals(["家庭保障"], ["家庭保障", "危疾保障", "醫療保障"])).toEqual(["家庭保障", "危疾保障", "醫療保障"]);
  });

  it("never adds a goal twice", () => {
    const goals = mergeGoals(["醫療保障"], ["醫療保障", "醫療保障"]);
    expect(goals).toEqual(["醫療保障"]);
  });

  it("keeps legacy goals untouched and unconverted", () => {
    expect(mergeGoals(["置業首期", "家庭收入保障"], ["家庭保障"])).toEqual(["置業首期", "家庭收入保障", "家庭保障"]);
  });
});

describe("structured field review", () => {
  it("proposes filling unknown fields and flags conflicts instead of overwriting", () => {
    const unknownAge = byId("synthetic-009"); // age and dependents unknown
    const ctx = { ...emptyContext, age: 40, dependents: 2 };
    expect(fieldSuggestions(unknownAge, ctx).map((s) => [s.field, s.kind])).toEqual([
      ["age", "fill"],
      ["dependents", "fill"],
    ]);
    const knownAge = byId("synthetic-005"); // age 29, dependents 0
    const [conflict] = fieldSuggestions(knownAge, { ...ctx, age: 30, dependents: null });
    expect(conflict).toMatchObject({ field: "age", kind: "conflict", current: "29 歲", proposed: "30 歲" });
    expect(fieldSuggestions(knownAge, { ...ctx, age: 29, dependents: 0 })).toEqual([]);
  });

  it("flags children mentioned against zero recorded dependents", () => {
    expect(contextConflicts(byId("synthetic-005"), { ...emptyContext, has_children: true })).toHaveLength(1);
    expect(contextConflicts(byId("synthetic-006"), { ...emptyContext, has_children: true })).toEqual([]);
  });

  it("lists other identified information", () => {
    expect(contextLabels(parsed(sample()))).toEqual(["有子女", "希望保障家庭收入", "希望醫療開支保障", "希望危疾保障"]);
  });
});

describe("confirmedPatch", () => {
  const result = parsed({ ...sample(), extracted_context: { ...emptyContext, has_children: true, age: 30 } });

  it("applies only selected goals and only ticked field changes", () => {
    const client = byId("synthetic-005"); // goals ["置業首期", "醫療保障"], age 29
    const patch = confirmedPatch(client, result, new Set(["家庭保障", "醫療保障"]), new Set());
    expect(patch).toEqual({ goals: ["置業首期", "醫療保障", "家庭保障"] });
    // Applying the analysis's age leaves the age basis unconfirmed (#5).
    expect(confirmedPatch(client, result, new Set(), new Set(["age"]))).toEqual({ age: 30, age_basis: null });
  });

  it("returns an empty patch when nothing new is selected", () => {
    const client = byId("synthetic-005");
    expect(confirmedPatch(client, result, new Set(["醫療保障"]), new Set())).toEqual({});
  });

  it("does not modify the client it is given", () => {
    const client = byId("synthetic-005");
    const before = structuredClone(client);
    confirmedPatch(client, result, new Set(["家庭保障", "危疾保障"]), new Set(["age"]));
    expect(client).toEqual(before);
  });
});

describe("age basis stays with the adviser (#5)", () => {
  it("refuses an age_basis in the analysis, at the top level or in the context", () => {
    expect(parseNeedsAnalysis({ ...sample(), age_basis: "actual_age" })).toMatchObject({ ok: false, error: "malformed" });
    expect(parseNeedsAnalysis({ ...sample(), extracted_context: { ...emptyContext, age: 30, age_basis: "actual_age" } })).toMatchObject({ ok: false, error: "malformed" });
  });

  it("clears the basis when the analysis's age is applied, even an equal number, and keeps it otherwise", () => {
    const client = { ...byId("synthetic-005"), age_basis: "actual_age" as const };
    expect(confirmedPatch(client, result30(), new Set(), new Set(["age"]))).toEqual({ age: 30, age_basis: null });
    // An equal age is never offered as a change, but applying it still leaves the basis to be chosen again.
    expect(confirmedPatch({ ...client, age: 30 }, result30(), new Set(), new Set(["age"]))).toEqual({ age_basis: null });
    // Not applying the age (only a goal, or another field) keeps the adviser's choice.
    const kept = confirmedPatch(client, result30(), new Set(["家庭保障"]), new Set(["dependents"]));
    expect("age_basis" in kept).toBe(false);
  });
});

function result30() {
  return parsed({ ...sample(), extracted_context: { ...emptyContext, age: 30, dependents: 2 } });
}
