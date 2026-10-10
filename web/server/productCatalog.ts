// Server-only. GET /api/product-catalog (#64, part of #5): the catalogue snapshot matching may use.
//
// Agents only (same requireAgent as /api/needs-analysis). Reads, never writes: five SELECTs through the Data API with
// the server's secret key, for the project the deployment is allowed to use (createSupabaseServerFromEnv in auth.ts).
// The rules (src/domain/catalog.ts):
//
//   - A product is recommendable only when products.status is "active" (on sale, confirmed by a person), it has
//     exactly one version that is "published", approved and in effect, the insurer has an official website on record,
//     and at least one fact of that version is usable.
//   - A fact is usable only when product_fact_usability.usable (#73, #76): a basis (a valid human approval, or a valid
//     machine verification under the current policy), a gate result other than "blocked", and a usable source: at
//     least one evidence row on an active document of the same product whose https source URL is on the insurer's
//     official domain and which has a SHA-256. Readiness and both publish functions use the same view, so a retired
//     document takes a human approval out of publishing and matching alike. The loader still builds the citations
//     itself and drops a fact without any. Unusable facts are counted, never sent.
//   - Facts of products that are not recommendable are never sent; only names, statuses and counts are.
//   - Hard conditions (fact types with recommendation_use = hard_filter) of a recommendable version that matching
//     cannot use are reported as open_conditions: type, reason and count only, never value or evidence. That covers a
//     current fact still needs_review, and an approved one without a usable source or that the gate does not allow as
//     a filter. Rejected and superseded facts are no longer conditions and are not reported.
//
// Failures are fixed codes: 503 not_configured / unavailable, 401/403 from auth. Nothing from the database error is
// returned or logged.
import { AGENT_ROLES, authErrorCode, authErrorResponse, supabaseServerFromEnv, type AgentAuth } from "./auth.ts";
import { secretKeyHeaders } from "./supabaseEnv.ts";
import {
  type CatalogFact, type CatalogProduct, type CatalogSnapshot, type CatalogVersion, type Citation, type Exclusion,
  type OpenCondition, type OpenConditionReason, type ProductStatus, type VersionStatus, PRODUCT_STATUSES, isOfficialUrl, recommendationGate,
} from "../src/domain/catalog.ts";

export const PRODUCT_CATALOG_PATH = "/api/product-catalog";
export const CATALOG_TIMEOUT_MS = 8_000;
// PostgREST answers at most max-rows (1000 on Supabase) per request; pages are read until a short one.
export const PAGE_SIZE = 1000;
const MAX_PAGES = 50;

/** Reads every row of one Data API query (path + query string, without the range). Throws on any failure. */
export type CatalogRead = (pathAndQuery: string) => Promise<Record<string, unknown>[]>;

export class CatalogUnavailable extends Error {}

export function supabaseCatalogRead(baseUrl: string, secret: string, fetchImpl: typeof fetch = fetch): CatalogRead {
  return async (pathAndQuery) => {
    const rows: Record<string, unknown>[] = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const from = page * PAGE_SIZE;
      let batch: unknown;
      try {
        const response = await fetchImpl(`${baseUrl}/rest/v1/${pathAndQuery}`, {
          headers: { ...secretKeyHeaders(secret), "range-unit": "items", range: `${from}-${from + PAGE_SIZE - 1}` },
          signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new CatalogUnavailable();
        }
        batch = await response.json();
      } catch {
        throw new CatalogUnavailable();
      }
      if (!Array.isArray(batch)) throw new CatalogUnavailable();
      rows.push(...(batch as Record<string, unknown>[]));
      if (batch.length < PAGE_SIZE) return rows;
    }
    throw new CatalogUnavailable(); // more rows than this route is meant to carry
  };
}

const PRODUCTS_QUERY =
  "products?select=id,slug,name_en,name_zh_hk,category,subcategory,status,official_product_url," +
  "insurers(official_website),product_versions(id,version_label,status,approved_at,effective_from,effective_to,publish_basis)&order=slug";
const FACT_STATUS_QUERY = "product_facts?select=id,product_version_id,fact_type,category,review_status&order=id";
const FACT_TYPES_QUERY = "product_fact_types?select=fact_type,category,display_name_zh_hk,recommendation_use&order=fact_type,category";
const factsQuery = (factIds: string[]) =>
  "product_facts?select=id,product_version_id,fact_type,category,fact_aspect,value_jsonb,conditions_jsonb,source_authority,review_status," +
  "product_fact_types(display_name_zh_hk,recommendation_use,requires_human_review,requires_policy_confirmation)," +
  "product_fact_evidence(page_number,source_section,evidence_text,product_documents(id,product_id,document_type,source_url,sha256,active))" +
  `&id=in.(${factIds.join(",")})&order=id`;
// #73: each current fact's basis (human_review | machine_verification | none) and the shared readiness rule.
const usabilityQuery = (versionIds: string[]) =>
  "product_fact_usability?select=product_fact_id,product_version_id,fact_type,category,review_status,recommendation_use,basis,machine_refuted,policy_version,verifier_version,source_usable,gate_use,usable" +
  `&product_version_id=in.(${versionIds.join(",")})&order=product_fact_id`;
const readinessQuery = (versionIds: string[]) =>
  `product_version_readiness_status?select=product_version_id,publish_basis,readiness&product_version_id=in.(${versionIds.join(",")})&order=product_version_id`;
// Readiness blockers that take a published version out of matching. Open hard conditions do not: matching shows them.
const READINESS_EXCLUDES = new Set(["product_not_active", "entry_age_not_usable", "unresolved_conflicts", "product_check_failed"]);
const MACHINE_PUBLISH_EXCLUDES = new Set(["product_check_missing", "product_check_stale"]);
const FACT_ID_CHUNK = 80;
const relationsQuery = (versionIds: string[]) =>
  `product_fact_relations?select=source_fact_id,target_fact_id&relation_type=eq.conflicts&product_version_id=in.(${versionIds.join(",")})&order=id`;

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;

function officialHost(insurer: unknown): string | null {
  const website = str((insurer as { official_website?: unknown } | null)?.official_website);
  if (!website) return null;
  try {
    const url = new URL(website);
    return url.protocol === "https:" ? url.hostname : null;
  } catch {
    return null;
  }
}

/** The one version matching may use: published, approved and in effect on `today` (YYYY-MM-DD). */
function publishedVersions(versions: unknown, today: string): CatalogVersion[] {
  if (!Array.isArray(versions)) return [];
  return versions
    .filter((v) => {
      const from = str(v?.effective_from);
      const to = str(v?.effective_to);
      // Published by a person (approved_at) or by the machine policy (#73); the database enforces which applies.
      const decided = str(v?.approved_at) || v?.publish_basis === "machine_verification";
      return v?.status === "published" && decided && (!from || from <= today) && (!to || to >= today) && UUID.test(String(v?.id));
    })
    .map((v) => ({
      version_id: v.id, version_label: str(v.version_label), status: v.status as VersionStatus, approved_at: str(v.approved_at),
      publish_basis: v.publish_basis === "human_review" || v.publish_basis === "machine_verification" ? v.publish_basis : null,
    }));
}

function citationsOf(fact: Record<string, unknown>, productId: string, host: string): Citation[] {
  const evidence = Array.isArray(fact.product_fact_evidence) ? fact.product_fact_evidence : [];
  const citations: Citation[] = [];
  for (const row of evidence as Record<string, unknown>[]) {
    const doc = row.product_documents as Record<string, unknown> | null;
    const url = str(doc?.source_url);
    const sha = str(doc?.sha256);
    const text = str(row.evidence_text);
    if (
      !doc || doc.active !== true || doc.product_id !== productId || !url || !isOfficialUrl(url, host) || !sha || !SHA256.test(sha) ||
      !Number.isInteger(row.page_number) || (row.page_number as number) < 1 || !text?.trim()
    ) continue;
    citations.push({
      document_id: String(doc.id),
      document_type: str(doc.document_type) ?? "other",
      source_url: url,
      sha256: sha,
      page_number: row.page_number as number,
      source_section: str(row.source_section),
      evidence_text: text,
    });
  }
  return citations.sort((a, b) => a.page_number - b.page_number || a.document_id.localeCompare(b.document_id));
}

/** Builds the snapshot from the database. `today` is the date versions must be in effect on (YYYY-MM-DD). */
export async function loadCatalogSnapshot(read: CatalogRead, now: Date = new Date()): Promise<CatalogSnapshot> {
  const today = now.toISOString().slice(0, 10);
  const [productRows, statusRows, typeRows] = await Promise.all([read(PRODUCTS_QUERY), read(FACT_STATUS_QUERY), read(FACT_TYPES_QUERY)]);
  const typeKey = (row: Record<string, unknown>) => `${String(row.fact_type)}\u0000${String(row.category)}`;
  const types = new Map(typeRows.map((row) => [typeKey(row), row]));
  const isHard = (row: Record<string, unknown>) => types.get(typeKey(row))?.recommendation_use === "hard_filter";
  const typeName = (row: Record<string, unknown>) => str(types.get(typeKey(row))?.display_name_zh_hk);

  const statusById = new Map<string, string>();
  const countsByVersion = new Map<string, { total: number; approved: number; needs_review: number }>();
  for (const row of statusRows) {
    const version = String(row.product_version_id);
    const status = String(row.review_status);
    statusById.set(String(row.id), status);
    const counts = countsByVersion.get(version) ?? { total: 0, approved: 0, needs_review: 0 };
    counts.total += 1;
    if (status === "approved") counts.approved += 1;
    if (status === "needs_review") counts.needs_review += 1;
    countsByVersion.set(version, counts);
  }

  const drafts = productRows.map((row) => {
    const status = PRODUCT_STATUSES.includes(row.status as ProductStatus) ? (row.status as ProductStatus) : "draft";
    const host = officialHost(row.insurers);
    const published = publishedVersions(row.product_versions, today);
    const versionIds = Array.isArray(row.product_versions) ? (row.product_versions as { id: unknown }[]).map((v) => String(v.id)) : [];
    const exclusions: Exclusion[] = [];
    if (status !== "active") exclusions.push("product_not_active");
    if (published.length === 0) exclusions.push("no_published_version");
    if (published.length > 1) exclusions.push("multiple_published_versions");
    if (!host) exclusions.push("official_domain_unknown");
    const counts = versionIds.reduce(
      (sum, id) => {
        const c = countsByVersion.get(id);
        return c ? { total: sum.total + c.total, approved: sum.approved + c.approved, needs_review: sum.needs_review + c.needs_review } : sum;
      },
      { total: 0, approved: 0, needs_review: 0 },
    );
    const product: CatalogProduct = {
      product_id: String(row.id),
      slug: String(row.slug),
      name_zh_hk: str(row.name_zh_hk),
      name_en: str(row.name_en),
      category: str(row.category),
      subcategory: str(row.subcategory),
      status,
      official_product_url: str(row.official_product_url),
      version: published.length === 1 ? published[0] : null,
      exclusions,
      fact_counts: { ...counts, machine_verified: 0, usable: 0 },
      facts: [],
      open_conditions: [],
    };
    return { product, host };
  });

  // Facts are read only for products that have passed every other rule.
  const candidates = drafts.filter((d) => d.product.exclusions.length === 0);
  const versionIds = candidates.map((d) => d.product.version!.version_id);
  const [usabilityRows, readinessRows, relationRows] = versionIds.length
    ? await Promise.all([read(usabilityQuery(versionIds)), read(readinessQuery(versionIds)), read(relationsQuery(versionIds))])
    : [[], [], []];
  const usability = new Map(usabilityRows.map((row) => [String(row.product_fact_id), row]));
  const hasBasis = (row: Record<string, unknown>) => row.basis === "human_review" || row.basis === "machine_verification";
  const usableIds = usabilityRows.filter((row) => hasBasis(row) && row.usable === true).map((row) => String(row.product_fact_id));
  const factRows: Record<string, unknown>[] = [];
  for (let i = 0; i < usableIds.length; i += FACT_ID_CHUNK) factRows.push(...(await read(factsQuery(usableIds.slice(i, i + FACT_ID_CHUNK)))));
  const readiness = new Map(readinessRows.map((row) => [String(row.product_version_id), row]));

  // product_fact_contractual_gate: a conflict counts while both facts are still needs_review or approved.
  const open = (id: string) => ["needs_review", "approved"].includes(statusById.get(id) ?? "");
  const conflicts = new Map<string, string[]>();
  for (const row of relationRows) {
    const a = String(row.source_fact_id);
    const b = String(row.target_fact_id);
    if (!open(a) || !open(b)) continue;
    conflicts.set(a, [...(conflicts.get(a) ?? []), b]);
    conflicts.set(b, [...(conflicts.get(b) ?? []), a]);
  }

  for (const { product, host } of candidates) {
    const versionId = product.version!.version_id;
    const facts: CatalogFact[] = [];
    // Open hard conditions, keyed by fact type and reason. Content is never kept, only the count.
    const open = new Map<string, OpenCondition>();
    const addOpen = (row: Record<string, unknown>, reason: OpenConditionReason) => {
      const key = `${String(row.fact_type)}\u0000${reason}`;
      const embedded = str((row.product_fact_types as Record<string, unknown> | undefined)?.display_name_zh_hk);
      const entry = open.get(key) ?? { fact_type: String(row.fact_type), display_name: typeName(row) ?? embedded, reason, count: 0 };
      entry.count += 1;
      open.set(key, entry);
    };
    // A hard condition with no basis (neither a valid human approval nor a valid machine verification) is open, unless
    // the machine refuted it against the source (a resolved error, kept out of matching and listed for review).
    // A decided one that the shared rule does not allow (#76) is open for that reason: the gate, else its source.
    for (const row of usabilityRows) {
      if (String(row.product_version_id) !== versionId || !isHard(row)) continue;
      if (row.basis == null && row.machine_refuted !== true) addOpen(row, "needs_review");
      else if (hasBasis(row) && row.usable !== true) addOpen(row, row.gate_use === "blocked" ? "not_usable_for_filtering" : "no_usable_source");
    }
    const ready = readiness.get(versionId)?.readiness as { blockers?: unknown } | undefined;
    const blockers = Array.isArray(ready?.blockers) ? (ready!.blockers as string[]) : ["readiness_unknown"];
    const machinePublished = product.version!.publish_basis === "machine_verification";
    if (blockers.some((b) => READINESS_EXCLUDES.has(b) || b === "readiness_unknown" || (machinePublished && MACHINE_PUBLISH_EXCLUDES.has(b)))) {
      product.exclusions.push("not_ready");
    }
    for (const row of factRows.filter((f) => f.product_version_id === versionId)) {
      const type = (row.product_fact_types ?? {}) as Record<string, unknown>;
      const basisRow = usability.get(String(row.id));
      const basis = basisRow?.basis === "human_review" || basisRow?.basis === "machine_verification" ? basisRow.basis : null;
      if (!basis) continue;
      // A fact with a basis is gated like an approved one; the gate's other rules (policy confirmation, adviser-only
      // types, source authority) apply unchanged.
      const use = recommendationGate(
        "approved",
        str(type.recommendation_use),
        typeof type.requires_human_review === "boolean" ? type.requires_human_review : null,
        typeof type.requires_policy_confirmation === "boolean" ? type.requires_policy_confirmation : null,
        str(row.source_authority),
      );
      const hard = type.recommendation_use === "hard_filter";
      if (use === "blocked") {
        if (hard) addOpen(row, "not_usable_for_filtering");
        continue;
      }
      const citations = citationsOf(row, product.product_id, host!);
      if (citations.length === 0) {
        if (hard) addOpen(row, "no_usable_source"); // no checkable source: not usable
        continue;
      }
      const value = row.value_jsonb;
      const conditions = row.conditions_jsonb;
      facts.push({
        fact_id: String(row.id),
        fact_type: String(row.fact_type),
        display_name: str(type.display_name_zh_hk),
        fact_aspect: str(row.fact_aspect),
        value,
        conditions: conditions && typeof conditions === "object" && !Array.isArray(conditions) ? (conditions as Record<string, unknown>) : {},
        use,
        hard_condition: hard,
        basis,
        verification: basis === "machine_verification" ? { policy_version: String(basisRow!.policy_version), verifier_version: String(basisRow!.verifier_version) } : null,
        conflicts_with: conflicts.get(String(row.id)) ?? [],
        citations,
      });
    }
    product.facts = facts;
    product.fact_counts.usable = facts.length;
    product.fact_counts.machine_verified = usabilityRows.filter((r) => String(r.product_version_id) === versionId && r.basis === "machine_verification").length;
    product.open_conditions = [...open.values()].sort((a, b) => a.fact_type.localeCompare(b.fact_type) || a.reason.localeCompare(b.reason));
    if (facts.length === 0) {
      product.exclusions.push("no_usable_facts");
      product.open_conditions = [];
    }
  }

  return { generated_at: now.toISOString(), products: drafts.map((d) => d.product) };
}

export type CatalogErrorCode = "method_not_allowed" | "not_configured" | "unavailable";
const STATUS: Record<CatalogErrorCode, number> = { method_not_allowed: 405, not_configured: 503, unavailable: 503 };

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

export const catalogError = (error: CatalogErrorCode) => json({ status: "error", error }, STATUS[error]);

// Web-standard handler shared by the Vercel function and the Vite dev/preview middleware. A null reader means this
// deployment has no valid Supabase configuration (auth then refuses first with auth_not_configured).
export async function handleProductCatalogRequest(request: Request, read: CatalogRead | null, auth: AgentAuth): Promise<Response> {
  if (request.method !== "GET") return catalogError("method_not_allowed");
  try {
    await auth.requireAgent(request, { roles: AGENT_ROLES });
  } catch (error) {
    const code = authErrorCode(error);
    return authErrorResponse(code, { status: "error", error: code });
  }
  if (!read) return catalogError("not_configured");
  try {
    return json({ status: "ok", result: await loadCatalogSnapshot(read) }, 200);
  } catch {
    console.error("product-catalog error=unavailable");
    return catalogError("unavailable");
  }
}

/** The catalogue reader for this deployment's Supabase project, or null when it is not configured. */
export function createCatalogReadFromEnv(
  env: Record<string, string | undefined>,
  options: Parameters<typeof supabaseServerFromEnv>[1],
  fetchImpl: typeof fetch = fetch,
): CatalogRead | null {
  const { server } = supabaseServerFromEnv(env, options);
  return server ? supabaseCatalogRead(server.baseUrl, server.secret, fetchImpl) : null;
}
