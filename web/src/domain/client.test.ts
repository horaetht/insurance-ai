import { describe, expect, it } from "vitest";
import { cases } from "./syntheticCases";
import type { Client, ClientProfile } from "./client";
import {
  AGE_BASES,
  AGE_BASIS_LABELS,
  GOAL_OPTIONS,
  INTERVIEW_AGE_BASIS,
  ageBasisOf,
  ageReadiness,
  addGoal,
  clientTopics,
  coverageLabel,
  emergencyMonths,
  formatMoney,
  blankClient,
  hasEntries,
  missingFields,
  monthlyBudget,
  monthlySurplus,
  needsFlags,
  parseClientProfile,
} from "./client";

const byId = (id: string): Client => {
  const client = cases.find((c) => c.case_id === id);
  if (!client) throw new Error(`missing ${id}`);
  return structuredClone(client);
};

describe("synthetic cases", () => {
  it("loads all ten synthetic fixtures with draft labels", () => {
    expect(cases).toHaveLength(10);
    for (const client of cases) {
      expect(client.synthetic).toBe(true);
      expect(client.draft_analysis.status).toBe("draft");
      expect(client.draft_analysis.label).toBe("草稿，待經理覆核");
    }
  });

});

describe("unknown handling", () => {
  it("treats null as unknown, never zero", () => {
    const client = byId("synthetic-009");
    expect(monthlySurplus(client)).toBeNull();
    expect(emergencyMonths(client)).toBeNull();
    expect(monthlyBudget(client)).toBeNull();
    expect(formatMoney(client.monthly_income, client.currency, "月")).toBe("未知");
    expect(missingFields(client)).toContain("每月收入");
  });

  it("distinguishes unconfirmed coverage from confirmed none", () => {
    const client = byId("synthetic-001");
    expect(missingFields(client)).toContain("現有保障");
    expect(needsFlags(client).map((f) => f.text)).toContain("現有保障未確認，不能視為沒有保障。");

    client.existing_coverage = [];
    client.existing_coverage_status = "none";
    expect(missingFields(client)).not.toContain("現有保障");
    expect(needsFlags(client).map((f) => f.text)).toContain("客戶已確認目前沒有任何保障。");
  });

  it("keeps a known zero income as known", () => {
    const client = byId("synthetic-010");
    expect(client.monthly_income).toBe(0);
    expect(missingFields(client)).not.toContain("每月收入");
    expect(monthlySurplus(client)).toBe(-15000);
  });
});

describe("needs flags", () => {
  it("warns on short-term liquidity needs", () => {
    const texts = needsFlags(byId("synthetic-005")).map((f) => f.text);
    expect(texts.some((t) => t.startsWith("2 年內需要用錢"))).toBe(true);
  });

  it("warns when the budget exceeds the monthly surplus", () => {
    const client = byId("synthetic-002");
    client.annual_premium_budget = 60000;
    expect(needsFlags(client).map((f) => f.text)).toContain("保費預算高於每月盈餘，需確認能否持續供款。");
  });

  it("never outputs percentages", () => {
    for (const client of cases) {
      for (const flag of needsFlags(client)) expect(flag.text).not.toMatch(/[%％]/);
    }
  });
});

describe("blank interview", () => {
  it("starts with every client field unknown and only the form defaults set", () => {
    const blank = blankClient();
    expect(blank.currency).toBe("HKD");
    expect(blank.existing_coverage_status).toBe("unknown");
    expect(blank.goals).toEqual([]);
    expect(Object.entries(blank).filter(([key, value]) => value !== null && !["currency", "existing_coverage_status", "goals"].includes(key))).toEqual([]);
    expect(missingFields(blank)).toContain("投保年齡（最接近生日）");
    expect(missingFields(blank)).toContain("保障或財務目標");
    expect("case_id" in blank || "draft_analysis" in blank || "synthetic" in blank).toBe(false);
  });

  it("asks for the age nearest birthday, then for confirming an age not typed as one (#5)", () => {
    const blank = blankClient();
    expect(blank.age_basis).toBeNull();
    expect(INTERVIEW_AGE_BASIS).toBe("age_nearest_birthday");
    // Blank: the age itself is asked for, not a separate basis.
    expect(missingFields(blank)).toContain("投保年齡（最接近生日）");
    expect(missingFields(blank)).not.toContain("確認投保年齡（最接近生日）");
    // An age with no basis (from the AI analysis, or older input without the field) needs confirming.
    const legacy: Partial<ClientProfile> = { ...blank, age: 40 };
    delete legacy.age_basis;
    for (const unconfirmed of [{ ...blank, age: 40 }, legacy as ClientProfile]) {
      expect(missingFields(unconfirmed)).toContain("確認投保年齡（最接近生日）");
      expect(missingFields(unconfirmed)).not.toContain("投保年齡（最接近生日）");
    }
    expect(missingFields({ ...blank, age: 40, age_basis: INTERVIEW_AGE_BASIS })).not.toContain("確認投保年齡（最接近生日）");
    expect(ageBasisOf(legacy as ClientProfile)).toBeNull();
    expect(ageBasisOf({ age_basis: "age_last_birthday" as never })).toBeNull();
    expect(AGE_BASES.map((b) => AGE_BASIS_LABELS[b])).toEqual(["實際年齡（已滿周歲）", "最接近生日年齡", "下次生日年齡"]);
  });

  it("lets matching run only on an age confirmed as the age nearest birthday; 0 is an age (#5)", () => {
    const blank = blankClient();
    expect(ageReadiness(blank)).toBe("age_missing");
    expect(ageReadiness({ age: null, age_basis: INTERVIEW_AGE_BASIS })).toBe("age_missing");
    expect(ageReadiness({ age: 0, age_basis: INTERVIEW_AGE_BASIS })).toBe("ready");
    expect(ageReadiness({ age: 0, age_basis: null })).toBe("age_unconfirmed");
    expect(ageReadiness({ age: 45, age_basis: null })).toBe("age_unconfirmed");
    // The interview records one basis; any other recorded one is not what the age field says.
    expect(ageReadiness({ age: 45, age_basis: "actual_age" })).toBe("age_unconfirmed");
    const legacy: Partial<ClientProfile> = { ...blank, age: 45 };
    delete legacy.age_basis;
    expect(ageReadiness(legacy as ClientProfile)).toBe("age_unconfirmed");
  });

  it("detects entries and clears once values are back to blank", () => {
    const blank = blankClient();
    expect(hasEntries(blank)).toBe(false);
    expect(hasEntries({ ...blank, monthly_income: 0 })).toBe(true);
    expect(hasEntries({ ...blank, goals: ["醫療保障"] })).toBe(true);
    expect(hasEntries({ ...blank, monthly_income: null })).toBe(false);
  });
});

describe("client-facing wording", () => {
  it("never reuses internal draft analysis text", () => {
    for (const client of cases) {
      const shown = [...clientTopics(client), ...needsFlags(client).map((f) => f.clientText)];
      const internal = [
        ...client.draft_analysis.follow_up_questions,
        ...client.draft_analysis.needs_priority,
        ...client.draft_analysis.open_items,
      ];
      for (const text of internal) expect(shown).not.toContain(text);
    }
  });

  it("keeps client wording separate from advisor wording", () => {
    for (const client of cases) {
      for (const flag of needsFlags(client)) {
        expect(flag.clientText).not.toBe(flag.text);
        expect(flag.clientText).not.toMatch(/[%％]|核保結果|不能推斷/);
      }
    }
  });

  it("asks about every missing topic in plain language", () => {
    const topics = clientTopics(byId("synthetic-009"));
    expect(topics).toContain("您現有的保險，包括公司提供的保障");
    expect(topics).toContain("您每月大約的收入");
    // The fixtures predate age_basis: a missing field is asked about, never taken as a recorded basis.
    expect(clientTopics(byId("synthetic-010"))).toEqual(["確認您的投保年齡（按最接近生日計算）", "您的性別（按投保文件所需資料確認）"]);
  });
});

describe("goals", () => {
  it("offers each canonical goal once", () => {
    expect(new Set(GOAL_OPTIONS).size).toBe(GOAL_OPTIONS.length);
  });

  it("appends a goal at the lowest priority and ignores duplicates", () => {
    const goals = addGoal(addGoal([], "家庭保障"), "醫療保障");
    expect(goals).toEqual(["家庭保障", "醫療保障"]);
    expect(addGoal(goals, "家庭保障")).toBe(goals);
  });

  it("keeps existing non-canonical goals when adding", () => {
    expect(addGoal(["置業首期"], "醫療保障")).toEqual(["置業首期", "醫療保障"]);
  });
});



describe("coverage state and sex", () => {
  it("does not equate known coverage without details to none", () => {
    const client = byId("synthetic-001");
    client.existing_coverage_status = "some";
    client.existing_coverage = [];
    expect(coverageLabel(client)).toBe("有保障，詳情待補");
    expect(missingFields(client)).toContain("現有保障詳情");
    expect(needsFlags(client).map((f) => f.id)).toContain("coverage_details_missing");
    expect(needsFlags(client).map((f) => f.id)).not.toContain("coverage_none");
    expect(clientTopics(client)).toContain("您已有保障的類型及來源");
  });

  it("shows recorded coverage types and distinguishes all states", () => {
    const client = byId("synthetic-001");
    expect(coverageLabel(client)).toBe("待確認");
    client.existing_coverage_status = "none";
    client.existing_coverage = [];
    expect(coverageLabel(client)).toBe("確認沒有保障");
    client.existing_coverage_status = "some";
    client.existing_coverage = [{ coverage_type: "虛構醫療保障", source: "personal", sum_assured: null, currency: "HKD" }];
    expect(coverageLabel(client)).toBe("虛構醫療保障");
    expect(missingFields(client)).not.toContain("現有保障詳情");
  });

  it("keeps fixture sex unknown and detects a manual edit", () => {
    for (const client of cases) expect(client.sex).toBeNull();
    const client = byId("synthetic-001");
    expect(missingFields(client)).toContain("性別");
    const edited = { ...client, sex: "female" as const };
    expect(missingFields(edited)).not.toContain("性別");
    expect(monthlyBudget(edited)).toBe(monthlyBudget(client));
  });
});

describe("parseClientProfile (#81: the only thing POST /api/recommendation accepts)", () => {
  const filled = (): ClientProfile => ({
    ...blankClient(),
    age: 38, age_basis: "age_nearest_birthday", sex: "female", dependents: 0, monthly_income: 0, monthly_expenses: 42000, total_debt: 0,
    liquid_assets: 150000, annual_premium_budget: 24000, existing_coverage_status: "some",
    existing_coverage: [{ coverage_type: "合成團體醫療", source: "employer", sum_assured: null, currency: "HKD" }],
    goals: ["人壽保障", "家庭保障"], years_until_funds_needed: 0, preferred_currency: "usd", risk_tolerance: "low", loss_capacity: "medium",
    smoking_status: "non_smoker", health_summary: "合成：無已知病歷",
  });

  it("accepts a blank and a filled profile unchanged (0 stays 0, null stays unknown)", () => {
    expect(parseClientProfile(blankClient())).toEqual({ ok: true, value: blankClient() });
    expect(parseClientProfile(filled())).toEqual({ ok: true, value: filled() });
  });

  it.each([
    ["an extra key (e.g. a forged verification status)", { verification: "machine_verification" }],
    ["a forged facts list", { facts: [] }],
    ["a negative amount", { monthly_income: -1 }],
    ["a fraction", { liquid_assets: 1.5 }],
    ["a number as text", { age: "38" }],
    ["an unsafe integer", { total_debt: 2 ** 60 }],
    ["an unknown age basis", { age_basis: "age_last_birthday" }],
    ["an unknown coverage status", { existing_coverage_status: "maybe" }],
    ["an unknown level", { risk_tolerance: "very_low" }],
    ["a currency that is not a code", { currency: "港元" }],
    ["duplicate goals", { goals: ["人壽保障", "人壽保障"] }],
    ["an empty goal", { goals: [" "] }],
    ["too many goals", { goals: Array.from({ length: 21 }, (_, i) => `目標${i}`) }],
    ["over-long text", { health_summary: "合".repeat(1001) }],
    ["a coverage item with an extra key", { existing_coverage: [{ coverage_type: "x", source: "personal", sum_assured: null, currency: "HKD", verified: true }] }],
    ["a coverage item with an unknown source", { existing_coverage: [{ coverage_type: "x", source: "family", sum_assured: null, currency: "HKD" }] }],
  ])("refuses %s", (_, patch) => {
    expect(parseClientProfile({ ...filled(), ...patch })).toEqual({ ok: false });
  });

  it("refuses a missing key and anything that is not an object", () => {
    const { goals: _goals, ...missing } = filled();
    for (const value of [missing, null, [], "profile", 1]) expect(parseClientProfile(value)).toEqual({ ok: false });
  });
});
