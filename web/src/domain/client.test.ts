import { describe, expect, it } from "vitest";
import { cases, verifiedProductCount } from "./cases";
import type { Client } from "./client";
import { DRAFT_LABEL, emergencyMonths, formatMoney, missingFields, monthlyBudget, monthlySurplus, needsFlags } from "./client";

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
      expect(client.draft_analysis.label).toBe(DRAFT_LABEL);
    }
  });

  it("ships no verified products", () => {
    expect(verifiedProductCount).toBe(0);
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
