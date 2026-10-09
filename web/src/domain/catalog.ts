// Product catalogue snapshot (#64, part of #5): what GET /api/product-catalog returns and what matching reads.
// The server builds it from the Product Catalog / Product Facts tables; the browser re-validates it here before use.
// Only facts that pass the recommendation gate, from a product that is recommendable, ever reach the browser, and
// every one carries the stored evidence (document, page, original text). Nothing here is written by a model.

export const PRODUCT_STATUSES = ["draft", "active", "possibly_discontinued", "discontinued"] as const;
export type ProductStatus = (typeof PRODUCT_STATUSES)[number];

export const VERSION_STATUSES = ["draft", "needs_review", "published", "archived"] as const;
export type VersionStatus = (typeof VERSION_STATUSES)[number];

// Why a product in the catalogue cannot be used for matching. Several can apply at once.
export const EXCLUSIONS = [
  "product_not_active", // products.status is not "active" (on sale not confirmed by a person)
  "no_published_version", // no version with status "published", approved and in effect
  "multiple_published_versions", // more than one: which one applies is ambiguous
  "official_domain_unknown", // the insurer has no official website on record, so sources cannot be checked
  "no_usable_facts", // nothing approved passes the gate with a valid source
  "not_ready", // the published version no longer meets the shared readiness rule (#73)
] as const;
export type Exclusion = (typeof EXCLUSIONS)[number];

export const EXCLUSION_LABELS: Record<Exclusion, string> = {
  product_not_active: "在售狀態未經確認",
  no_published_version: "沒有已核准發佈的產品版本",
  multiple_published_versions: "有多於一個已發佈版本，未能確定適用版本",
  official_domain_unknown: "未有保險公司官方網域記錄，未能核對來源",
  no_usable_facts: "沒有已核驗（人工或機器）而且有來源的產品事實",
  not_ready: "已發佈版本不再符合使用條件（例如投保年齡的核驗已失效）",
};

// What a fact may be used for: the result of product_fact_recommendation_gate (docs/PRODUCT_FACTS_SCHEMA.md §10).
export const FACT_USES = ["blocked", "adviser_review_only", "explanation", "comparison", "hard_filter_candidate"] as const;
export type FactUse = (typeof FACT_USES)[number];

/**
 * TypeScript copy of public.product_fact_recommendation_gate (supabase/migrations/20261006120000_product_facts_schema.sql).
 * The first matching rule wins; a missing flag counts as the strictest value. web/db/catalogGate.test.ts runs both
 * over every combination and requires the same answer.
 */
export function recommendationGate(
  reviewStatus: string | null,
  recommendationUse: string | null,
  requiresHumanReview: boolean | null,
  requiresPolicyConfirmation: boolean | null,
  sourceAuthority: string | null,
): FactUse {
  if (reviewStatus !== "approved") return "blocked";
  if ((requiresPolicyConfirmation ?? true) && sourceAuthority !== "contractual") return "blocked";
  if ((requiresHumanReview ?? true) || recommendationUse === "human_review_required") return "adviser_review_only";
  if (recommendationUse === "explanation_only") return "explanation";
  if (recommendationUse === "comparison" || recommendationUse === "policy_confirmation_required") return "comparison";
  if (recommendationUse === "hard_filter" && ["contractual", "regulatory", "product_summary"].includes(sourceAuthority ?? "")) {
    return "hard_filter_candidate";
  }
  return "blocked";
}

export interface Citation {
  document_id: string;
  document_type: string;
  source_url: string;
  sha256: string;
  page_number: number;
  source_section: string | null;
  evidence_text: string;
}

export interface CatalogFact {
  fact_id: string;
  fact_type: string;
  display_name: string | null;
  fact_aspect: string | null;
  value: unknown;
  conditions: Record<string, unknown>;
  use: Exclude<FactUse, "blocked">;
  // The fact type is a hard (eligibility) condition (product_fact_types.recommendation_use = hard_filter), whatever
  // use the gate allows. A hard condition that is not usable as hard_filter_candidate still needs a person.
  hard_condition: boolean;
  // How the fact became usable (#73): a person's approval, or a valid machine verification (policy and verifier version).
  basis: "human_review" | "machine_verification";
  verification: { policy_version: string; verifier_version: string } | null;
  // Ids of facts this one is in an unresolved conflicts relation with (product_fact_contractual_gate).
  conflicts_with: string[];
  citations: Citation[];
}

// A hard condition of the version that matching cannot use, reported without its content (#64 review): the value and
// evidence of an unapproved fact never leave the server. Rejected and superseded facts are not conditions any more and
// are never reported; a fact type with only such facts is simply absent.
export const OPEN_CONDITION_REASONS = [
  "needs_review", // a current fact of this type has no valid human approval and no valid machine verification
  "no_usable_source", // approved, but no evidence on an active, hashed, official document of this product
  "not_usable_for_filtering", // approved, but the gate does not allow it as a filter (e.g. policy confirmation pending)
] as const;
export type OpenConditionReason = (typeof OPEN_CONDITION_REASONS)[number];

export interface OpenCondition {
  fact_type: string;
  display_name: string | null;
  reason: OpenConditionReason;
  count: number;
}

export interface CatalogVersion {
  version_id: string;
  version_label: string | null;
  status: VersionStatus;
  approved_at: string | null;
  // Who published it: a person (human_review) or the machine verification policy (#73). Null for older rows.
  publish_basis: "human_review" | "machine_verification" | null;
}

export interface FactCounts {
  total: number;
  approved: number;
  needs_review: number;
  machine_verified: number;
  usable: number;
}

export interface CatalogProduct {
  product_id: string;
  slug: string;
  name_zh_hk: string | null;
  name_en: string | null;
  category: string | null;
  subcategory: string | null;
  status: ProductStatus;
  official_product_url: string | null;
  // The version matching uses: the single published one, or null.
  version: CatalogVersion | null;
  exclusions: Exclusion[];
  fact_counts: FactCounts;
  // Present only when exclusions is empty.
  facts: CatalogFact[];
  // Hard conditions of the version that are not usable yet (only when exclusions is empty). Any entry means the product
  // can be at most needs_confirmation.
  open_conditions: OpenCondition[];
}

export interface CatalogSnapshot {
  generated_at: string;
  products: CatalogProduct[];
}

export const isRecommendable = (product: CatalogProduct) => product.exclusions.length === 0;

export const productName = (product: Pick<CatalogProduct, "name_zh_hk" | "name_en" | "slug">) =>
  product.name_zh_hk ?? product.name_en ?? product.slug;

/** True for an https URL on the official host or one of its subdomains. */
export function isOfficialUrl(url: string, officialHost: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const official = officialHost.toLowerCase().replace(/^www\./, "");
    return parsed.protocol === "https:" && !parsed.username && !parsed.password && (host === official || host.endsWith(`.${official}`));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Browser-side validation of the API reply. Anything malformed is refused as a whole: a partial catalogue could
// silently hide an exclusion or a source.

type Parsed<T> = { ok: true; value: T } | { ok: false };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isNullableString = (value: unknown): value is string | null => value === null || typeof value === "string";
const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;
const SHA256 = /^[0-9a-f]{64}$/;

function validCitation(value: unknown): value is Citation {
  return (
    isObject(value) &&
    isString(value.document_id) &&
    isString(value.document_type) &&
    isString(value.source_url) &&
    value.source_url.startsWith("https://") &&
    typeof value.sha256 === "string" &&
    SHA256.test(value.sha256) &&
    Number.isInteger(value.page_number) &&
    (value.page_number as number) > 0 &&
    isNullableString(value.source_section) &&
    isString(value.evidence_text) &&
    value.evidence_text.trim().length > 0
  );
}

function validFact(value: unknown): value is CatalogFact {
  return (
    isObject(value) &&
    isString(value.fact_id) &&
    isString(value.fact_type) &&
    isNullableString(value.display_name) &&
    isNullableString(value.fact_aspect) &&
    "value" in value &&
    isObject(value.conditions) &&
    FACT_USES.includes(value.use as FactUse) &&
    value.use !== "blocked" &&
    typeof value.hard_condition === "boolean" &&
    (value.basis === "human_review" || value.basis === "machine_verification") &&
    (value.basis === "machine_verification"
      ? isObject(value.verification) && isString(value.verification.policy_version) && isString(value.verification.verifier_version)
      : value.verification === null) &&
    Array.isArray(value.conflicts_with) &&
    value.conflicts_with.every(isString) &&
    Array.isArray(value.citations) &&
    value.citations.length > 0 &&
    value.citations.every(validCitation)
  );
}

function validOpenCondition(value: unknown): value is OpenCondition {
  return (
    isObject(value) &&
    isString(value.fact_type) &&
    isNullableString(value.display_name) &&
    OPEN_CONDITION_REASONS.includes(value.reason as OpenConditionReason) &&
    Number.isInteger(value.count) &&
    (value.count as number) > 0
  );
}

function validProduct(value: unknown): value is CatalogProduct {
  if (!isObject(value)) return false;
  const version = value.version;
  const counts = value.fact_counts;
  const exclusions = value.exclusions;
  const facts = value.facts;
  const open = value.open_conditions;
  return (
    isString(value.product_id) &&
    isString(value.slug) &&
    isNullableString(value.name_zh_hk) &&
    isNullableString(value.name_en) &&
    isNullableString(value.category) &&
    isNullableString(value.subcategory) &&
    PRODUCT_STATUSES.includes(value.status as ProductStatus) &&
    isNullableString(value.official_product_url) &&
    (version === null ||
      (isObject(version) &&
        isString(version.version_id) &&
        isNullableString(version.version_label) &&
        VERSION_STATUSES.includes(version.status as VersionStatus) &&
        isNullableString(version.approved_at) &&
        (version.publish_basis === null || version.publish_basis === "human_review" || version.publish_basis === "machine_verification"))) &&
    Array.isArray(exclusions) &&
    exclusions.every((e) => EXCLUSIONS.includes(e as Exclusion)) &&
    isObject(counts) &&
    isCount(counts.total) &&
    isCount(counts.approved) &&
    isCount(counts.needs_review) &&
    isCount(counts.machine_verified) &&
    isCount(counts.usable) &&
    Array.isArray(facts) &&
    facts.every(validFact) &&
    Array.isArray(open) &&
    open.every(validOpenCondition) &&
    // A product with any exclusion carries no facts or conditions; a recommendable one has a published version and facts.
    (exclusions.length > 0
      ? facts.length === 0 && open.length === 0
      : version !== null && version.status === "published" && facts.length > 0)
  );
}

export function parseCatalogSnapshot(value: unknown): Parsed<CatalogSnapshot> {
  if (!isObject(value) || !isString(value.generated_at) || !Array.isArray(value.products)) return { ok: false };
  if (!value.products.every(validProduct)) return { ok: false };
  return { ok: true, value: { generated_at: value.generated_at, products: value.products as CatalogProduct[] } };
}
