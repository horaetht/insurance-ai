// A short personal summary for the top of the client screen (#83). Fixed Traditional Chinese templates over the
// client's own recorded entries only: the goal order, family responsibilities, existing cover, the premium budget and
// the time frame. Unknown entries are left out of the summary (they are listed as things to confirm), never written as
// "none" or 0. It never states or implies affordability: a budget is the client's own figure, the monthly balance is
// not money available for premiums, and nothing says a budget covers a single premium. The age is not restated: how
// it was counted is the adviser's to confirm, and nothing converts it.
import { type ClientProfile, formatMoney } from "./client.ts";

const goalSentence = (goals: string[]) => {
  if (goals.length === 0) return null;
  const [first, ...rest] = goals.map((g) => `「${g}」`);
  if (rest.length === 0) return `您最希望先處理的是${first}。`;
  const then = rest.length === 1 ? `其次是${rest[0]}` : `其次是${rest[0]}，然後是${rest.slice(1).join("、")}`;
  return `您最希望先處理的是${first}，${then}。`;
};

function coverageSentence(client: ClientProfile): string | null {
  if (client.existing_coverage_status === "none") return "您表示目前沒有任何保險保障。";
  if (client.existing_coverage_status === "unknown") return null;
  const list = client.existing_coverage ?? [];
  if (list.length === 0) return "您表示已有保險保障，內容我們會再了解。";
  const employer = list.some((c) => c.source === "employer") ? "，部分由公司提供" : "";
  return `您現有的保障包括${list.map((c) => c.coverage_type).join("、")}${employer}。`;
}

export function personalSummary(client: ClientProfile): string[] {
  const sentences = [
    goalSentence(client.goals),
    client.dependents === null ? null : client.dependents > 0 ? `您有 ${client.dependents} 位需要照顧或供養的家人。` : "您表示沒有需要供養的家人。",
    coverageSentence(client),
    client.annual_premium_budget === null
      ? null
      : `您預計每年可長期負擔約 ${formatMoney(client.annual_premium_budget, client.currency)} 的保費；實際保費以保險公司正式報價為準，現階段未能判斷任何產品是否在預算之內。`,
    client.years_until_funds_needed === null ? null : `您預計約 ${client.years_until_funds_needed} 年後需要動用這筆資金。`,
  ].filter((s): s is string => s !== null);
  return sentences.length > 0 ? sentences : ["我們會先了解您的需要，再一起看可以討論的方向。"];
}
