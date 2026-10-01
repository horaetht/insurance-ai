// Client figures are whole, nonnegative numbers. Anything else is rejected with a reason
// instead of being coerced, so a typo can never silently become a different amount.
export type ParseResult = { ok: true; value: number | null } | { ok: false; error: string };

const PLAIN = /^\d+$/;
const GROUPED = /^\d{1,3}(,\d{3})+$/;

export function parseWholeNumber(input: string): ParseResult {
  const text = input.trim();
  if (text === "") return { ok: true, value: null };
  if (/^[-−]/.test(text)) return { ok: false, error: "不可輸入負數。" };
  if (/^[\d,]*\.\d*$/.test(text)) return { ok: false, error: "不接受小數，請輸入整數。" };
  if (!PLAIN.test(text) && !GROUPED.test(text)) {
    return { ok: false, error: "只可輸入數字，千位可用逗號分隔，例如 35,000。" };
  }
  const value = Number(text.replaceAll(",", ""));
  if (!Number.isSafeInteger(value)) return { ok: false, error: "數字過大，請再確認。" };
  return { ok: true, value };
}

export function formatWholeNumber(value: number | null): string {
  return value === null ? "" : value.toLocaleString("en-US");
}
