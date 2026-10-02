// Server-only provider adapters. Swapping providers must not change the API or the UI contract:
// each adapter returns raw JSON (or the raw text) and parseNeedsAnalysis decides what is usable.
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { ProviderError, type NeedsAnalysisProvider } from "./needsAnalysis.ts";
import { NEEDS_ANALYSIS_JSON_SCHEMA, SYSTEM_PROMPT, buildUserMessage } from "./prompt.ts";

export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";
// OpenAI's model guide suggests GPT-6.1 Sol to balance intelligence and cost; it supports
// Structured Outputs and reasoning effort "low" in the Responses API. Override with AI_MODEL.
export const DEFAULT_OPENAI_MODEL = "gpt-6.1-sol";

// Must fit inside the Vercel function budget (vercel.json functions["api/needs-analysis.ts"].maxDuration,
// 30 s) with room to answer: one attempt, no retries, so the worst case is the timeout itself.
export const PROVIDER_TIMEOUT_MS = 20_000;
export const PROVIDER_MAX_RETRIES = 0;
const MAX_OUTPUT_TOKENS = 4000;

type Env = Record<string, string | undefined>;

function parseJsonOutput(output: string): unknown {
  try {
    return JSON.parse(output);
  } catch {
    return output; // not JSON: rejected as malformed by the caller
  }
}

export function createAnthropicProvider({ apiKey, model }: { apiKey: string; model: string }): NeedsAnalysisProvider {
  const client = new Anthropic({ apiKey, timeout: PROVIDER_TIMEOUT_MS, maxRetries: PROVIDER_MAX_RETRIES });
  return {
    name: "anthropic",
    async analyze(text, signal) {
      let response;
      try {
        // Only the configured model runs; there is no automatic fallback to another model.
        response = await client.messages.create(
          {
            model,
            max_tokens: MAX_OUTPUT_TOKENS,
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
      return parseJsonOutput(response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""));
    },
  };
}

// Direct OpenAI base URL, pinned so an OPENAI_BASE_URL in the environment (which the SDK would
// otherwise read) can never send this key, or the advisor's text, somewhere else.
export const OPENAI_BASE_URL = "https://api.openai.com/v1";

// Reasoning effort for Responses API requests. "omit" leaves the parameter out, for deployments of
// non-reasoning models (e.g. gpt-4.1) that reject it.
const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "omit"] as const;
type ReasoningSetting = (typeof REASONING_EFFORTS)[number];
export const DEFAULT_REASONING_EFFORT: ReasoningSetting = "low";

interface ResponsesConfig {
  name: "openai" | "azure_openai";
  apiKey: string;
  baseURL: string;
  model: string; // a model ID for OpenAI; the deployment name for Azure OpenAI
  reasoningEffort: ReasoningSetting;
}

// Responses API with strict json_schema Structured Outputs, shared by OpenAI and Azure OpenAI (v1 API).
// store: false because both services otherwise keep responses (and so the advisor's text) for 30 days.
function createResponsesProvider({ name, apiKey, baseURL, model, reasoningEffort }: ResponsesConfig): NeedsAnalysisProvider {
  const client = new OpenAI({ apiKey, baseURL, timeout: PROVIDER_TIMEOUT_MS, maxRetries: PROVIDER_MAX_RETRIES });
  return {
    name,
    async analyze(text, signal) {
      let response;
      try {
        response = await client.responses.create(
          {
            model,
            instructions: SYSTEM_PROMPT,
            input: [{ role: "user", content: buildUserMessage(text) }],
            text: { format: { type: "json_schema", name: "needs_analysis", schema: NEEDS_ANALYSIS_JSON_SCHEMA, strict: true } },
            ...(reasoningEffort === "omit" ? {} : { reasoning: { effort: reasoningEffort } }),
            max_output_tokens: MAX_OUTPUT_TOKENS,
            store: false,
          },
          { signal },
        );
      } catch (error) {
        throw new ProviderError(error instanceof OpenAI.APIError ? `API error ${error.status ?? "network"}` : "request failed");
      }
      // "incomplete" (max_output_tokens, content_filter, ...), "failed" or any other non-final state
      // is not a usable analysis, and neither is a refusal item in an otherwise completed response.
      if (response.status !== "completed") throw new ProviderError(`status ${response.status}`);
      const refused = response.output.some(
        (item) => item.type === "message" && item.content.some((part) => part.type === "refusal"),
      );
      if (refused) throw new ProviderError("refusal");
      return parseJsonOutput(response.output_text);
    },
  };
}

export function createOpenAIProvider({ apiKey, model }: { apiKey: string; model: string }): NeedsAnalysisProvider {
  return createResponsesProvider({ name: "openai", apiKey, baseURL: OPENAI_BASE_URL, model, reasoningEffort: DEFAULT_REASONING_EFFORT });
}

// Azure OpenAI hosts documented for the v1 API. Anything else is refused so the key is never sent
// to an unexpected host.
const AZURE_HOST = /^[a-z0-9][a-z0-9-]{0,62}\.(openai\.azure\.com|services\.ai\.azure\.com)$/;
// Azure deployment names: letters, digits, "-", "_" and ".".
const AZURE_DEPLOYMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// Accepts the resource endpoint as shown in the Azure portal (https://<resource>.openai.azure.com/),
// with or without the /openai/v1 path, and returns the v1 base URL. Returns null when invalid.
export function azureV1BaseURL(endpoint: string): string | null {
  let url: URL;
  try {
    url = new URL(endpoint.trim());
  } catch {
    return null;
  }
  const path = url.pathname.replace(/\/+$/, "");
  const valid =
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port &&
    !url.search &&
    !url.hash &&
    AZURE_HOST.test(url.hostname) &&
    (path === "" || path === "/openai/v1");
  return valid ? `https://${url.hostname}/openai/v1/` : null;
}

export function createAzureOpenAIProvider({
  apiKey,
  endpoint,
  deployment,
  reasoningEffort = DEFAULT_REASONING_EFFORT,
}: {
  apiKey: string;
  endpoint: string;
  deployment: string;
  reasoningEffort?: string;
}): NeedsAnalysisProvider | null {
  const baseURL = azureV1BaseURL(endpoint);
  const effort = REASONING_EFFORTS.find((value) => value === reasoningEffort);
  if (!baseURL || !AZURE_DEPLOYMENT.test(deployment) || !effort) return null;
  return createResponsesProvider({ name: "azure_openai", apiKey, baseURL, model: deployment, reasoningEffort: effort });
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

const PROVIDERS = ["azure_openai", "openai", "anthropic", "stub"] as const;

// AI_PROVIDER selects the adapter; anything unset, unknown or incomplete leaves the feature switched
// off (the API answers 503). A set but unusable configuration logs a fixed code, never a value.
export function createProviderFromEnv(env: Env): NeedsAnalysisProvider | null {
  const selected = env.AI_PROVIDER?.trim();
  if (!selected) return null;
  const provider = providerFor(selected, env);
  if (!provider) {
    const known = PROVIDERS.find((name) => name === selected);
    console.error(`needs-analysis config_error=${known ?? "unknown_provider"}`);
  }
  return provider;
}

function providerFor(selected: string, env: Env): NeedsAnalysisProvider | null {
  switch (selected) {
    case "azure_openai":
      return env.AZURE_OPENAI_API_KEY && env.AZURE_OPENAI_ENDPOINT && env.AZURE_OPENAI_DEPLOYMENT
        ? createAzureOpenAIProvider({
            apiKey: env.AZURE_OPENAI_API_KEY,
            endpoint: env.AZURE_OPENAI_ENDPOINT,
            deployment: env.AZURE_OPENAI_DEPLOYMENT,
            reasoningEffort: env.AZURE_OPENAI_REASONING_EFFORT || undefined,
          })
        : null;
    case "openai":
      return env.OPENAI_API_KEY
        ? createOpenAIProvider({ apiKey: env.OPENAI_API_KEY, model: env.AI_MODEL || DEFAULT_OPENAI_MODEL })
        : null;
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
