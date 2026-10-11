// Contract for AI-assisted needs input. The model only normalises a free-text description into
// canonical goals plus a closed set of context fields; it never picks products or changes the record.
// Every model response passes parseNeedsAnalysis on the server (and again in the browser) before use,
// and nothing here is written to the client until the advisor confirms it.
import type { ClientProfile, Level } from "./client.ts";
import { GOAL_OPTIONS, LEVEL_LABELS, addGoal, formatValue } from "./client.ts";

export type GoalOption = (typeof GOAL_OPTIONS)[number];

export const MAX_INPUT_LENGTH = 1000;

export interface AnalyzedGoal {
  type: GoalOption;
  priority: number; // 1 = most important; unique and consecutive after parsing
  confidence: number; // 0..1, how clearly the text states the need
  reason: string; // explanation shown in review only, never stored on the client
}

// Only facts the text states explicitly; null means not stated, never "no".
export interface ExtractedContext {
  age: number | null;
  dependents: number | null;
  has_children: boolean | null;
  years_until_funds_needed: number | null;
  risk_tolerance: Level;
}

export const NEED_LABELS = {
  income_protection: "保障家庭收入",
  debt_protection: "保障按揭或其他負債",
  medical_protection: "醫療開支保障",
  critical_illness: "危疾保障",
} as const;

export type NeedKey = keyof typeof NEED_LABELS;
export const NEED_KEYS = Object.keys(NEED_LABELS) as NeedKey[];

export interface NeedsAnalysisResult {
  goals: AnalyzedGoal[];
  extracted_context: ExtractedContext;
  // true: asked for; false: explicitly not wanted; null: not mentioned.
  needs: Record<NeedKey, boolean | null>;
  unknowns: string[]; // what the advisor still needs to confirm
}

export type ParseError = "malformed" | "non_canonical_goal";
export type ParseResult = { ok: true; value: NeedsAnalysisResult } | { ok: false; error: ParseError; detail: string };

const MAX_GOALS = 20;
const MAX_UNKNOWNS = 10;
const MAX_REASON = 200;
const MAX_UNKNOWN_TEXT = 120;

const CONTEXT_KEYS = ["age", "dependents", "has_children", "years_until_funds_needed", "risk_tolerance"] as const;
const INTEGER_RANGES = { age: 120, dependents: 30, years_until_funds_needed: 100 } as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isGoalOption = (value: unknown): value is GoalOption => (GOAL_OPTIONS as readonly unknown[]).includes(value);

class Reject extends Error {
  readonly code: ParseError;
  constructor(code: ParseError, message: string) {
    super(message);
    this.code = code;
  }
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], where: string) {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length) throw new Reject("malformed", `${where}: unexpected ${extra.join(", ")}`);
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function parseGoals(raw: unknown): AnalyzedGoal[] {
  if (!Array.isArray(raw) || raw.length > MAX_GOALS) throw new Reject("malformed", "goals must be a short array");
  const goals = raw.map((item, index): AnalyzedGoal => {
    if (!isObject(item)) throw new Reject("malformed", `goals[${index}] is not an object`);
    onlyKeys(item, ["type", "priority", "confidence", "reason"], `goals[${index}]`);
    const { type, priority, confidence, reason } = item;
    if (typeof type !== "string") throw new Reject("malformed", `goals[${index}].type missing`);
    if (!isGoalOption(type)) throw new Reject("non_canonical_goal", `goals[${index}].type is not a canonical goal`);
    if (typeof priority !== "number" || !Number.isInteger(priority) || priority < 1) {
      throw new Reject("malformed", `goals[${index}].priority must be a positive integer`);
    }
    if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw new Reject("malformed", `goals[${index}].confidence must be between 0 and 1`);
    }
    if (typeof reason !== "string") throw new Reject("malformed", `goals[${index}].reason missing`);
    return { type, priority, confidence, reason: clip(reason.trim(), MAX_REASON) };
  });
  // Deterministic order: priority, then higher confidence, then canonical order. A repeated goal keeps
  // its best-ranked entry; priorities are then renumbered 1..n so ties and gaps cannot reach the UI.
  goals.sort(
    (a, b) =>
      a.priority - b.priority || b.confidence - a.confidence || GOAL_OPTIONS.indexOf(a.type) - GOAL_OPTIONS.indexOf(b.type),
  );
  const seen = new Set<GoalOption>();
  return goals
    .filter((goal) => !seen.has(goal.type) && seen.add(goal.type))
    .map((goal, index) => ({ ...goal, priority: index + 1 }));
}

function parseContext(raw: unknown): ExtractedContext {
  if (!isObject(raw)) throw new Reject("malformed", "extracted_context must be an object");
  onlyKeys(raw, CONTEXT_KEYS, "extracted_context");
  const integer = (key: keyof typeof INTEGER_RANGES): number | null => {
    const value = raw[key] ?? null;
    if (value === null) return null;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > INTEGER_RANGES[key]) {
      throw new Reject("malformed", `extracted_context.${key} out of range`);
    }
    return value;
  };
  const hasChildren = raw.has_children ?? null;
  if (hasChildren !== null && typeof hasChildren !== "boolean") throw new Reject("malformed", "has_children must be boolean");
  const risk = raw.risk_tolerance ?? null;
  if (risk !== null && risk !== "low" && risk !== "medium" && risk !== "high") {
    throw new Reject("malformed", "risk_tolerance must be low, medium or high");
  }
  return {
    age: integer("age"),
    dependents: integer("dependents"),
    has_children: hasChildren,
    years_until_funds_needed: integer("years_until_funds_needed"),
    risk_tolerance: risk,
  };
}

function parseNeeds(raw: unknown): Record<NeedKey, boolean | null> {
  if (!isObject(raw)) throw new Reject("malformed", "needs must be an object");
  onlyKeys(raw, NEED_KEYS, "needs");
  return Object.fromEntries(
    NEED_KEYS.map((key) => {
      const value = raw[key] ?? null;
      if (value !== null && typeof value !== "boolean") throw new Reject("malformed", `needs.${key} must be boolean`);
      return [key, value];
    }),
  ) as Record<NeedKey, boolean | null>;
}

function parseUnknowns(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > MAX_UNKNOWNS * 2) throw new Reject("malformed", "unknowns must be a short array");
  const items = raw.map((item) => {
    if (typeof item !== "string") throw new Reject("malformed", "unknowns must be strings");
    return clip(item.trim(), MAX_UNKNOWN_TEXT);
  });
  return [...new Set(items.filter(Boolean))].slice(0, MAX_UNKNOWNS);
}

// Treats the input as untrusted (raw LLM output or an API response). Any structural problem
// rejects the whole result; nothing is partially accepted.
export function parseNeedsAnalysis(raw: unknown): ParseResult {
  try {
    if (!isObject(raw)) throw new Reject("malformed", "result is not an object");
    onlyKeys(raw, ["goals", "extracted_context", "needs", "unknowns"], "result");
    return {
      ok: true,
      value: {
        goals: parseGoals(raw.goals),
        extracted_context: parseContext(raw.extracted_context),
        needs: parseNeeds(raw.needs),
        unknowns: parseUnknowns(raw.unknowns),
      },
    };
  } catch (error) {
    if (error instanceof Reject) return { ok: false, error: error.code, detail: error.message };
    throw error;
  }
}

export function hasRecognizedNeed(result: NeedsAnalysisResult): boolean {
  return result.goals.length > 0 || NEED_KEYS.some((key) => result.needs[key] === true);
}

// Existing order and any legacy goals stay as they are; new goals are appended in the given order.
export function mergeGoals(existing: string[], incoming: readonly string[]): string[] {
  return incoming.reduce(addGoal, existing);
}

// Plain-language list of what the analysis picked up, shown under 其他識別資料.
export function contextLabels(result: NeedsAnalysisResult): string[] {
  const { age, dependents, has_children, years_until_funds_needed, risk_tolerance } = result.extracted_context;
  const labels: string[] = [];
  if (has_children !== null) labels.push(has_children ? "有子女" : "沒有子女");
  if (age !== null) labels.push(`年齡 ${age} 歲`);
  if (dependents !== null) labels.push(`受養人 ${dependents} 人`);
  if (years_until_funds_needed !== null) labels.push(`${years_until_funds_needed} 年後需要用錢`);
  if (risk_tolerance !== null) labels.push(`風險意願${LEVEL_LABELS[risk_tolerance]}`);
  for (const key of NEED_KEYS) {
    if (result.needs[key] === true) labels.push(`希望${NEED_LABELS[key]}`);
    if (result.needs[key] === false) labels.push(`表示不需要${NEED_LABELS[key]}`);
  }
  return labels;
}

// Context fields that map onto structured client fields. Nothing is applied automatically:
// "fill" proposes a value for an unknown field, "conflict" differs from what is already recorded.
export type SuggestibleField = "age" | "dependents" | "years_until_funds_needed" | "risk_tolerance";

export interface FieldSuggestion {
  field: SuggestibleField;
  label: string;
  kind: "fill" | "conflict";
  current: string;
  proposed: string;
  value: number | Exclude<Level, null>;
}

const SUGGESTIBLE: { field: SuggestibleField; label: string; format: (value: never) => string }[] = [
  { field: "age", label: "年齡", format: (v: number | null) => formatValue(v, " 歲") },
  { field: "dependents", label: "受養人數目", format: (v: number | null) => formatValue(v, " 人") },
  { field: "years_until_funds_needed", label: "幾年後需要用錢", format: (v: number | null) => formatValue(v, " 年") },
  { field: "risk_tolerance", label: "風險意願", format: (v: Level) => (v === null ? "未知" : LEVEL_LABELS[v]) },
];

export function fieldSuggestions(client: ClientProfile, context: ExtractedContext): FieldSuggestion[] {
  return SUGGESTIBLE.flatMap(({ field, label, format }) => {
    const proposed = context[field];
    const current = client[field];
    if (proposed === null || proposed === current) return [];
    return [
      {
        field,
        label,
        kind: current === null ? "fill" : "conflict",
        current: format(current as never),
        proposed: format(proposed as never),
        value: proposed,
      },
    ];
  });
}

// Mismatches that cannot be resolved by a single field change; shown for the advisor to check.
export function contextConflicts(client: ClientProfile, context: ExtractedContext): string[] {
  const notes: string[] = [];
  if (context.has_children === true && client.dependents === 0) {
    notes.push("描述提及子女，但受養人數目記錄為 0 人，請核實。");
  }
  return notes;
}

// The patch applied on 確認套用: only goals and field changes the advisor left selected.
export function confirmedPatch(
  client: ClientProfile,
  result: NeedsAnalysisResult,
  selectedGoals: ReadonlySet<string>,
  selectedFields: ReadonlySet<SuggestibleField>,
): Partial<ClientProfile> {
  const patch: Partial<ClientProfile> = {};
  const goals = mergeGoals(
    client.goals,
    result.goals.filter((goal) => selectedGoals.has(goal.type)).map((goal) => goal.type),
  );
  if (goals !== client.goals) patch.goals = goals;
  for (const suggestion of fieldSuggestions(client, result.extracted_context)) {
    if (selectedFields.has(suggestion.field)) Object.assign(patch, { [suggestion.field]: suggestion.value });
  }
  // The analysis never states an age basis. Applying its age, even an equal number, leaves the basis unconfirmed until
  // the adviser chooses it again; not applying it keeps the adviser's choice.
  if (selectedFields.has("age") && result.extracted_context.age !== null) patch.age_basis = null;
  return patch;
}
