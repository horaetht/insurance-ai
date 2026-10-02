// Server-only provider adapters. Swapping providers must not change the API or the UI contract.
import Anthropic from "@anthropic-ai/sdk";
import { ProviderError, type NeedsAnalysisProvider } from "./needsAnalysis.ts";
import { NEEDS_ANALYSIS_JSON_SCHEMA, SYSTEM_PROMPT, buildUserMessage } from "./prompt.ts";

export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";

// Must fit inside the Vercel function budget (vercel.json functions["api/needs-analysis.ts"].maxDuration,
// 30 s) with room to answer: one attempt, no retries, so the worst case is the timeout itself.
export const ANTHROPIC_TIMEOUT_MS = 20_000;
export const ANTHROPIC_MAX_RETRIES = 0;

type Env = Record<string, string | undefined>;

export function createAnthropicProvider({ apiKey, model }: { apiKey: string; model: string }): NeedsAnalysisProvider {
  const client = new Anthropic({ apiKey, timeout: ANTHROPIC_TIMEOUT_MS, maxRetries: ANTHROPIC_MAX_RETRIES });
  return {
    name: "anthropic",
    async analyze(text, signal) {
      let response;
      try {
        // Only the configured model runs; there is no automatic fallback to another model.
        response = await client.messages.create(
          {
            model,
            max_tokens: 4000,
            system: SYSTEM_PROMPT,
            output_config: { effort: "low", format: { type: "json_schema", schema: NEEDS_ANALYSIS_JSON_SCHEMA } },
            messages: [{ role: "user", content: buildUserMessage(text) }],
          },
          { signal },
        );
      } catch (error) {
        throw new ProviderError(error instanceof Anthropic.APIError ? `API error ${error.status ?? "network"}` : "request failed");
      }
      // A refusal (stop_reason "refusal") or a truncated answer is not a usable analysis.
      if (response.stop_reason !== "end_turn") throw new ProviderError(`stop_reason ${response.stop_reason}`);
      const output = response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
      try {
        return JSON.parse(output);
      } catch {
        return output; // not JSON: rejected as malformed by the caller
      }
    },
  };
}

// Deterministic keyword rules for local demos without an API key. Not an AI and not for pilots.
const STUB_RULES: [RegExp, string, string][] = [
  [/小朋友|子女|仔女|家人|家庭|收入/, "家庭保障", "描述提及家人或家庭收入（本地示範規則）"],
  [/醫療|住院|手術|醫藥/, "醫療保障", "描述提及醫療開支（本地示範規則）"],
  [/危疾|癌|中風|心臟病/, "危疾保障", "描述提及危疾（本地示範規則）"],
  [/人壽|身故/, "人壽保障", "描述提及人壽保障（本地示範規則）"],
  [/儲蓄|增值|儲錢/, "儲蓄增值", "描述提及儲蓄（本地示範規則）"],
  [/退休/, "退休規劃", "描述提及退休（本地示範規則）"],
  [/教育|讀書|升學/, "子女教育", "描述提及子女教育（本地示範規則）"],
  [/傳承|遺產|留給/, "財富傳承", "描述提及財富傳承（本地示範規則）"],
];

export function createStubProvider(): NeedsAnalysisProvider {
  return {
    name: "stub",
    async analyze(text) {
      const goals = STUB_RULES.filter(([pattern]) => pattern.test(text)).map(([, type, reason], index) => ({
        type,
        priority: index + 1,
        confidence: 0.5,
        reason,
      }));
      const children = /小朋友|子女|仔女/.test(text) ? true : null;
      return {
        goals,
        extracted_context: { age: null, dependents: null, has_children: children, years_until_funds_needed: null, risk_tolerance: null },
        needs: {
          income_protection: /收入/.test(text) ? true : null,
          debt_protection: /按揭|貸款|負債/.test(text) ? true : null,
          medical_protection: /醫療/.test(text) ? true : null,
          critical_illness: /危疾/.test(text) ? true : null,
        },
        unknowns: ["此結果由本地示範規則產生，並非 AI 分析"],
      };
    },
  };
}

// AI_PROVIDER selects the adapter; anything unset or incomplete leaves the feature switched off.
export function createProviderFromEnv(env: Env): NeedsAnalysisProvider | null {
  switch (env.AI_PROVIDER) {
    case "anthropic":
      return env.ANTHROPIC_API_KEY
        ? createAnthropicProvider({ apiKey: env.ANTHROPIC_API_KEY, model: env.AI_MODEL || DEFAULT_ANTHROPIC_MODEL })
        : null;
    case "stub":
      return createStubProvider();
    default:
      return null;
  }
}
