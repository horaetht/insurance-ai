import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthError, type AgentAuth } from "./auth.ts";
import {
  PAGE_SIZE, createCatalogReadFromEnv, handleProductCatalogRequest, loadCatalogSnapshot, supabaseCatalogRead, type CatalogRead,
} from "./productCatalog.ts";
import { parseCatalogSnapshot } from "../src/domain/catalog.ts";
import { TEST_ENV, TEST_REF, TEST_SECRET, TEST_URL } from "./testAuth.ts";

// Synthetic Data API rows, shaped like the PostgREST replies for the queries in productCatalog.ts. Invented ids,
// products and evidence: nothing here is real product data.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const INSURER = { official_website: "https://www.example-insurer.test" };
const OFFICIAL_URL = "https://www.example-insurer.test/docs/synthetic.pdf";
const SHA = "c".repeat(64);
const NOW = new Date("2026-10-08T09:00:00Z");

const version = (n: number, extra: Record<string, unknown> = {}) => ({
  id: id(n), version_label: `SYN-${n}`, status: "published", approved_at: "2026-10-01T00:00:00Z", effective_from: null, effective_to: null, ...extra,
});
const productRow = (n: number, extra: Record<string, unknown> = {}) => ({
  id: id(n), slug: `synthetic-${n}`, name_en: null, name_zh_hk: `合成產品 ${n}`, category: "life", subcategory: "life_protection",
  status: "active", official_product_url: null, insurers: INSURER, product_versions: [version(n + 100)], ...extra,
});
const doc = (product: number, extra: Record<string, unknown> = {}) => ({
  id: id(900 + product), product_id: id(product), document_type: "product_brochure", source_url: OFFICIAL_URL, sha256: SHA, active: true, ...extra,
});
const evidence = (product: number, docExtra: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  page_number: 3, source_section: null, evidence_text: "合成證據", product_documents: doc(product, docExtra), ...extra,
});
const HARD = { display_name_zh_hk: "投保年齡", recommendation_use: "hard_filter", requires_human_review: false, requires_policy_confirmation: false };
// product_fact_types rows (the vocabulary): two hard conditions and one comparison type.
const TYPES = [
  { fact_type: "entry_age", category: "eligibility", display_name_zh_hk: "投保年齡", recommendation_use: "hard_filter" },
  { fact_type: "residency_requirement", category: "eligibility", display_name_zh_hk: "居住要求", recommendation_use: "hard_filter" },
  { fact_type: "policy_currency", category: "premium", display_name_zh_hk: "保單貨幣", recommendation_use: "comparison" },
];
const status = (n: number, review_status: string, fact_type = "entry_age", category = "eligibility", versionN = 101) => ({
  id: id(n), product_version_id: id(versionN), fact_type, category, review_status,
});
const factRow = (n: number, versionN: number, extra: Record<string, unknown> = {}) => ({
  id: id(n), product_version_id: id(versionN), fact_type: "entry_age", category: "eligibility", fact_aspect: null, value_jsonb: { min: { value: 18, unit: "years" } },
  conditions_jsonb: {}, source_authority: "product_summary", review_status: "approved", product_fact_types: HARD,
  product_fact_evidence: [evidence(1)], ...extra,
});

/** A fake reader: answers by table, records every query. `approved` answers the approved-facts query of candidates. */
function fakeRead(tables: Record<string, Record<string, unknown>[]>) {
  const read = vi.fn<CatalogRead>(async (query) => {
    if (query.includes("review_status=eq.approved")) return tables.approved ?? [];
    return tables[query.slice(0, query.indexOf("?"))] ?? [];
  });
  return read;
}

afterEach(() => vi.restoreAllMocks());

describe("loadCatalogSnapshot", () => {
  it("excludes draft products without published versions and never reads their facts (the state recorded on 2026-10-08)", async () => {
    const read = fakeRead({
      products: [productRow(1, { status: "draft", product_versions: [version(101, { status: "needs_review", approved_at: null })] })],
      product_facts: [{ id: id(1001), product_version_id: id(101), review_status: "needs_review" }, { id: id(1002), product_version_id: id(101), review_status: "approved" }],
    });
    const snapshot = await loadCatalogSnapshot(read, NOW);
    expect(snapshot.products[0]).toMatchObject({
      exclusions: ["product_not_active", "no_published_version"],
      version: null,
      facts: [],
      fact_counts: { total: 2, approved: 1, needs_review: 1, usable: 0 },
    });
    expect(read.mock.calls.map(([q]) => q.split("?")[0])).toEqual(["products", "product_facts", "product_fact_types"]);
    expect(parseCatalogSnapshot(snapshot).ok).toBe(true);
  });

  it("names every other reason a product cannot be used", async () => {
    const read = fakeRead({
      products: [
        productRow(1, { product_versions: [version(101), version(102)] }),
        productRow(2, { product_versions: [version(201, { effective_from: "2026-12-01" })] }),
        productRow(3, { insurers: { official_website: null } }),
        productRow(4, { status: "possibly_discontinued" }),
      ],
      product_facts: [],
    });
    const products = (await loadCatalogSnapshot(read, NOW)).products;
    expect(products.map((p) => p.exclusions)).toEqual([
      ["multiple_published_versions"],
      ["no_published_version"],
      ["official_domain_unknown"],
      ["product_not_active"],
    ]);
  });

  it("sends only approved facts that pass the gate and have an official, hashed, active source of the same product", async () => {
    const v = 101;
    const facts = [
      factRow(1, v), // usable
      factRow(2, v, { product_fact_types: { ...HARD, requires_policy_confirmation: true } }), // gate: blocked
      factRow(3, v, { product_fact_evidence: [] }), // no evidence
      factRow(4, v, { product_fact_evidence: [evidence(1, { source_url: "https://mirror.example.test/synthetic.pdf" })] }),
      factRow(5, v, { product_fact_evidence: [evidence(1, { active: false })] }),
      factRow(6, v, { product_fact_evidence: [evidence(1, { product_id: id(2) })] }),
      factRow(7, v, { product_fact_evidence: [evidence(1, { sha256: null })] }),
      factRow(8, v, { product_fact_evidence: [evidence(1, {}, { evidence_text: "  " })] }),
      factRow(9, v, { product_fact_types: { ...HARD, recommendation_use: "comparison" }, fact_type: "policy_currency" }),
    ];
    const read = fakeRead({ products: [productRow(1)], product_fact_types: TYPES, approved: facts });
    const snapshot = await loadCatalogSnapshot(read, NOW);
    const [product] = snapshot.products;
    expect(product.exclusions).toEqual([]);
    expect(product.facts.map((f) => [f.fact_id, f.use])).toEqual([[id(1), "hard_filter_candidate"], [id(9), "comparison"]]);
    expect(product.facts[0].citations).toEqual([
      { document_id: id(901), document_type: "product_brochure", source_url: OFFICIAL_URL, sha256: SHA, page_number: 3, source_section: null, evidence_text: "合成證據" },
    ]);
    expect(product.fact_counts.usable).toBe(2);
    // Only approved facts of the one published version are asked for.
    const factsQuery = read.mock.calls.map(([q]) => q).find((q) => q.includes("review_status=eq.approved"))!;
    expect(factsQuery).toContain(`product_version_id=in.(${id(101)})`);
    expect(parseCatalogSnapshot(snapshot).ok).toBe(true);
  });

  it("marks a product without any usable fact as not usable", async () => {
    const read = fakeRead({ products: [productRow(1)], product_fact_types: TYPES, approved: [factRow(1, 101, { product_fact_evidence: [] })] });
    const [product] = (await loadCatalogSnapshot(read, NOW)).products;
    expect(product.exclusions).toEqual(["no_usable_facts"]);
    expect(product.facts).toEqual([]);
    expect(product.open_conditions).toEqual([]);
  });

  it("carries unresolved conflicts and ignores ones with a rejected or superseded side", async () => {
    const statuses = [status(1, "approved"), status(2, "needs_review"), status(3, "rejected"), status(4, "approved")];
    const relations = [
      { source_fact_id: id(1), target_fact_id: id(2) },
      { source_fact_id: id(3), target_fact_id: id(4) },
    ];
    const read = fakeRead({
      products: [productRow(1)], product_facts: statuses, product_fact_types: TYPES, product_fact_relations: relations,
      approved: [factRow(1, 101), factRow(4, 101)],
    });
    const [product] = (await loadCatalogSnapshot(read, NOW)).products;
    expect(product.facts.map((f) => [f.fact_id, f.conflicts_with])).toEqual([[id(1), [id(2)]], [id(4), []]]);
  });
});

describe("open hard conditions (#64 review)", () => {
  it("reports a current needs_review hard condition by type and count only, so an approved entry age alone cannot make it eligible", async () => {
    const pendingValue = "合成待覆核值-不得外洩";
    const read = fakeRead({
      products: [productRow(1)],
      product_fact_types: TYPES,
      product_facts: [
        status(1, "approved"),
        status(2, "needs_review", "residency_requirement"),
        status(3, "needs_review", "residency_requirement"),
        status(4, "needs_review", "policy_currency", "premium"), // not a hard condition: not reported
        status(5, "rejected", "residency_requirement"), // no longer a condition
        status(6, "superseded", "residency_requirement"), // replaced: no longer a condition
        status(7, "needs_review", "residency_requirement", "eligibility", 999), // another version
      ],
      approved: [factRow(1, 101)],
    });
    const snapshot = await loadCatalogSnapshot(read, NOW);
    const [product] = snapshot.products;
    expect(product.exclusions).toEqual([]);
    expect(product.open_conditions).toEqual([{ fact_type: "residency_requirement", display_name: "居住要求", reason: "needs_review", count: 2 }]);
    // Unapproved content is never asked for, so it cannot be sent.
    const factQueries = read.mock.calls.map(([q]) => q).filter((q) => q.startsWith("product_facts"));
    expect(factQueries.filter((q) => q.includes("value_jsonb")).every((q) => q.includes("review_status=eq.approved"))).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain(pendingValue);
    expect(parseCatalogSnapshot(snapshot).ok).toBe(true);
  });

  it("reports approved hard conditions that have no usable source or that the gate blocks, and drops neither silently", async () => {
    const read = fakeRead({
      products: [productRow(1)],
      product_fact_types: TYPES,
      product_facts: [status(1, "approved"), status(2, "approved"), status(3, "approved", "residency_requirement")],
      approved: [
        factRow(1, 101),
        factRow(2, 101, { product_fact_evidence: [evidence(1, { source_url: "https://mirror.example.test/a.pdf" })] }),
        factRow(3, 101, { fact_type: "residency_requirement", product_fact_types: { ...HARD, display_name_zh_hk: "居住要求", requires_policy_confirmation: true } }),
      ],
    });
    const [product] = (await loadCatalogSnapshot(read, NOW)).products;
    expect(product.facts.map((f) => [f.fact_id, f.hard_condition])).toEqual([[id(1), true]]);
    expect(product.open_conditions).toEqual([
      { fact_type: "entry_age", display_name: "投保年齡", reason: "no_usable_source", count: 1 },
      { fact_type: "residency_requirement", display_name: "居住要求", reason: "not_usable_for_filtering", count: 1 },
    ]);
  });

  it("marks comparison facts as not hard conditions", async () => {
    const read = fakeRead({
      products: [productRow(1)], product_fact_types: TYPES,
      approved: [factRow(9, 101, { fact_type: "policy_currency", product_fact_types: { ...HARD, recommendation_use: "comparison" } })],
    });
    const [product] = (await loadCatalogSnapshot(read, NOW)).products;
    expect(product.facts.map((f) => [f.use, f.hard_condition])).toEqual([["comparison", false]]);
  });
});

describe("supabaseCatalogRead", () => {
  it("reads every page with the secret key, GET only, and stops at a short page", async () => {
    const full = Array.from({ length: PAGE_SIZE }, (_, i) => ({ i }));
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const range = new Headers(init?.headers).get("range");
      return new Response(JSON.stringify(range === `0-${PAGE_SIZE - 1}` ? full : [{ i: "last" }]), { status: 200 });
    });
    const rows = await supabaseCatalogRead(TEST_URL, TEST_SECRET, fetchImpl)("products?select=id");
    expect(rows).toHaveLength(PAGE_SIZE + 1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe(`${TEST_URL}/rest/v1/products?select=id`);
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(new Headers(init?.headers).get("apikey")).toBe(TEST_SECRET);
  });

  it("fails on an error status, a network error or a non-array reply", async () => {
    for (const respond of [
      async () => new Response("{}", { status: 500 }),
      async () => Promise.reject(new Error("network")),
      async () => new Response(JSON.stringify({ message: "x" }), { status: 200 }),
    ]) {
      await expect(supabaseCatalogRead(TEST_URL, TEST_SECRET, vi.fn<typeof fetch>(respond))("products?select=id")).rejects.toThrow();
    }
  });
});

describe("createCatalogReadFromEnv", () => {
  it("uses only the committed project for this deployment", () => {
    const refs = { developmentRef: TEST_REF, productionRef: null };
    expect(createCatalogReadFromEnv(TEST_ENV, { platform: "local", ...refs })).not.toBeNull();
    expect(createCatalogReadFromEnv({ ...TEST_ENV, SUPABASE_PROJECT_REF: "otherprojectref00000" }, { platform: "local", ...refs })).toBeNull();
    expect(createCatalogReadFromEnv({ ...TEST_ENV, SUPABASE_SECRET_KEY: "" }, { platform: "local", ...refs })).toBeNull();
    expect(createCatalogReadFromEnv({ ...TEST_ENV, VERCEL_ENV: "production" }, { platform: "vercel", ...refs })).toBeNull();
  });
});

describe("handleProductCatalogRequest", () => {
  const allow: AgentAuth = { requireAgent: async () => ({ user_id: id(77), display_name: "Synthetic agent", role: "agent", status: "active" }) };
  const refuse = (code: "unauthenticated" | "account_disabled" | "auth_not_configured"): AgentAuth => ({
    requireAgent: async () => {
      throw new AuthError(code);
    },
  });
  const get = (method = "GET") => new Request("http://localhost/api/product-catalog", { method });

  it("checks the agent before reading anything", async () => {
    const read = vi.fn<CatalogRead>(async () => []);
    for (const [code, status] of [["unauthenticated", 401], ["account_disabled", 403], ["auth_not_configured", 503]] as const) {
      const response = await handleProductCatalogRequest(get(), read, refuse(code));
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ status: "error", error: code });
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("answers GET only", async () => {
    expect((await handleProductCatalogRequest(get("POST"), fakeRead({}), allow)).status).toBe(405);
  });

  it("reports not_configured and unavailable as they are, with no detail and no fallback", async () => {
    const notConfigured = await handleProductCatalogRequest(get(), null, allow);
    expect([notConfigured.status, await notConfigured.json()]).toEqual([503, { status: "error", error: "not_configured" }]);

    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = vi.fn<CatalogRead>(async () => {
      throw new Error("relation products does not exist; key sb_secret_xyz");
    });
    const unavailable = await handleProductCatalogRequest(get(), failing, allow);
    expect([unavailable.status, await unavailable.json()]).toEqual([503, { status: "error", error: "unavailable" }]);
    expect(log.mock.calls.flat().join(" ")).toBe("product-catalog error=unavailable");
  });

  it("returns the snapshot with no-store", async () => {
    const response = await handleProductCatalogRequest(get(), fakeRead({ products: [], product_facts: [], product_fact_types: TYPES }), allow);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body.status).toBe("ok");
    expect(parseCatalogSnapshot(body.result)).toMatchObject({ ok: true, value: { products: [] } });
  });
});
