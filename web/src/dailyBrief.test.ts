import { expect, it, vi } from "vitest";
import { planBrief } from "./dailyBrief";

it("only uses installed models and accepts bounded task codes", async () => {
  const create = vi.fn(async () => ({ prompt: async () => "B", destroy() {} }));
  const model = { availability: async () => "downloadable", create };
  expect(await planBrief("O1", model)).toBeNull();
  for (const payload of ["", "O4", "T0".repeat(9), "customer", {}, null]) {
    expect(await planBrief(payload, { ...model, availability: async () => "available" })).toBeNull();
  }
  expect(create).not.toHaveBeenCalled();
});

it("accepts one focus per task, discards arbitrary model text and releases sessions", async () => {
  const destroy = vi.fn();
  const prompt = vi.fn(async (_input: string) => " CA ");
  const model = { availability: async () => "available", create: async () => ({ prompt, destroy }) };
  expect(await planBrief("O2T0", model)).toBe("CA");
  expect(prompt.mock.calls[0][0]).toMatch(/Tasks: O2T0$/);
  for (const text of ["A", "ABC", "AX", "<b>reply</b>"]) {
    prompt.mockResolvedValueOnce(text);
    expect(await planBrief("O2T0", model)).toBeNull();
  }
  prompt.mockRejectedValueOnce(new Error("offline"));
  expect(await planBrief("O2T0", model)).toBeNull();
  expect(destroy).toHaveBeenCalledTimes(6);
});
