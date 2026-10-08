import { describe, expect, it } from "vitest";
import { cases } from "./syntheticCases";
import type { Client } from "./client";
import {
  GOAL_OPTIONS,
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
    expect(missingFields(blank)).toContain("年齡");
    expect(missingFields(blank)).toContain("保障或財務目標");
    expect("case_id" in blank || "draft_analysis" in blank || "synthetic" in blank).toBe(false);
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
    expect(clientTopics(byId("synthetic-010"))).toEqual(["您的性別（按投保文件所需資料確認）"]);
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
