import { describe, expect, it } from "vitest";
import { formatWholeNumber, parseWholeNumber } from "./numbers";

const value = (text: string) => {
  const result = parseWholeNumber(text);
  if (!result.ok) throw new Error(result.error);
  return result.value;
};
const error = (text: string) => {
  const result = parseWholeNumber(text);
  if (result.ok) throw new Error(`expected "${text}" to be rejected`);
  return result.error;
};

describe("parseWholeNumber", () => {
  it("keeps empty as unknown and zero as a known value", () => {
    expect(value("")).toBeNull();
    expect(value("   ")).toBeNull();
    expect(value("0")).toBe(0);
  });

  it("accepts plain and correctly grouped integers", () => {
    expect(value("35000")).toBe(35000);
    expect(value(" 35,000 ")).toBe(35000);
    expect(value("1,234,567")).toBe(1234567);
  });

  it("rejects decimals instead of truncating them", () => {
    expect(error("12.5")).toContain("小數");
    expect(error("35,000.50")).toContain("小數");
    expect(error(".5")).toContain("小數");
  });

  it("rejects negatives instead of dropping the sign", () => {
    expect(error("-100")).toContain("負數");
    expect(error("−100")).toContain("負數");
  });

  it("rejects strings that would previously have been stripped into another number", () => {
    for (const text of ["12abc", "1e5", "HKD 500", "1,23", "12,3456", "1 000", "abc"]) {
      expect(error(text)).toContain("只可輸入數字");
    }
  });

  it("rejects numbers beyond safe integer precision", () => {
    expect(error("99999999999999999")).toContain("過大");
  });
});

describe("formatWholeNumber", () => {
  it("formats known values and leaves unknown empty", () => {
    expect(formatWholeNumber(0)).toBe("0");
    expect(formatWholeNumber(3000000)).toBe("3,000,000");
    expect(formatWholeNumber(null)).toBe("");
  });
});
