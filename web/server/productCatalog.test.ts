import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthError, type AgentAuth } from "./auth.ts";
import {
  PAGE_SIZE, createCatalogReadFromEnv, handleProductCatalogRequest, loadCatalogSnapshot, supabaseCatalogRead, type CatalogRead,
} from "./productCatalog.ts";
import { isOfficialUrl, parseCatalogSnapshot, recommendationGate } from "../src/domain/catalog.ts";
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

/**
 * A fake reader: answers by table, records every query. `approved` holds the facts that have a basis (default
 * human_review; a row may set `basis` / `machine_refuted`); the usability and readiness views are derived from the
 * tables unless a test gives them. source_usable / gate_use / usable follow the database rule
 * (product_fact_has_usable_source, migration 20261015120000), computed here from the same synthetic rows.
 */
function fakeRead(tables: Record<string, Record<string, unknown>[]>) {
  const typeOf = (row: Record<string, unknown>) => TYPES.find((t) => t.fact_type === row.fact_type && t.category === row.category);
  const productOf = (versionId: unknown) =>
    (tables.products ?? []).find((p) => (p.product_versions as { id: string }[]).some((v) => v.id === versionId));
  const sourceUsable = (row: Record<string, unknown>) => {
    const product = productOf(row.product_version_id);
    const website = (product?.insurers as { official_website?: string } | null)?.official_website;
    const host = website ? new URL(website).hostname : null;
    return ((row.product_fact_evidence ?? []) as Record<string, unknown>[]).some((e) => {
      const d = e.product_documents as Record<string, unknown> | null;
      return !!d && !!host && d.active === true && d.product_id === product?.id && typeof d.source_url === "string" && isOfficialUrl(d.source_url, host) &&
        typeof d.sha256 === "string" && /^[0-9a-f]{64}$/.test(d.sha256) && Number(e.page_number) >= 1 && String(e.evidence_text ?? "").trim() !== "";
    });
  };
  const usability = () => {
    const withBasis = (tables.approved ?? []).map((row) => {
      const type = (row.product_fact_types ?? {}) as Record<string, unknown>;
      const basis = row.basis === undefined ? "human_review" : row.basis;
      const gate = recommendationGate("approved", (type.recommendation_use as string) ?? null, (type.requires_human_review as boolean) ?? null,
        (type.requires_policy_confirmation as boolean) ?? null, (row.source_authority as string) ?? null);
      const source = sourceUsable(row);
      return {
        product_fact_id: row.id, product_version_id: row.product_version_id, fact_type: row.fact_type, category: row.category,
        review_status: row.review_status, recommendation_use: type.recommendation_use ?? typeOf(row)?.recommendation_use,
        basis, machine_refuted: row.machine_refuted ?? false,
        policy_version: row.basis === "machine_verification" ? "mv-1" : null, verifier_version: row.basis === "machine_verification" ? "mv-1.0" : null,
        source_usable: source, gate_use: gate, usable: basis != null && source && gate !== "blocked",
      };
    });
    const known = new Set(withBasis.map((r) => r.product_fact_id));
    const without = (tables.product_facts ?? [])
      .filter((row) => !known.has(row.id) && ["needs_review", "approved"].includes(String(row.review_status)))
      .map((row) => ({ product_fact_id: row.id, product_version_id: row.product_version_id, fact_type: row.fact_type, category: row.category,
        review_status: row.review_status, recommendation_use: typeOf(row)?.recommendation_use, basis: null, machine_refuted: row.machine_refuted ?? false,
        source_usable: false, gate_use: null, usable: false }));
    return [...withBasis, ...without];
  };
  const readiness = () => (tables.products ?? []).flatMap((p) => (p.product_versions as { id: string }[]).map((v) => ({ product_version_id: v.id, readiness: { blockers: [] } })));
  const read = vi.fn<CatalogRead>(async (query) => {
    const table = query.slice(0, query.indexOf("?"));
    const ids = /&id=in\.\(([^)]*)\)/.exec(query);
    if (table === "product_facts" && ids) return (tables.approved ?? []).filter((row) => ids[1].split(",").includes(String(row.id)));
    if (table === "product_fact_usability") return tables.product_fact_usability ?? usability();
    if (table === "product_version_readiness_status") return tables.product_version_readiness_status ?? readiness();
    return tables[table] ?? [];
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
      fact_counts: { total: 2, approved: 1, needs_review: 1, machine_verified: 0, usable: 0 },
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
    // Content is asked for by id, only for facts with a basis in the one published version.
    expect(read.mock.calls.map(([q]) => q).find((q) => q.startsWith("product_fact_usability"))).toContain(`product_version_id=in.(${id(101)})`);
    expect(read.mock.calls.map(([q]) => q).find((q) => q.includes("&id=in.("))).toContain(id(1));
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
    const contentQueries = factQueries.filter((q) => q.includes("value_jsonb"));
    expect(contentQueries.every((q) => q.includes("&id=in.(") && !q.includes(id(2)) && !q.includes(id(3)))).toBe(true);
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

describe("machine verification basis (#73)", () => {
  it("sends a machine-verified fact with its basis and versions, and a human-approved one as human_review", async () => {
    const read = fakeRead({
      products: [productRow(1)], product_fact_types: TYPES,
      approved: [factRow(1, 101, { basis: "machine_verification" }), factRow(9, 101, { fact_type: "policy_currency", category: "premium", product_fact_types: { ...HARD, recommendation_use: "comparison" } })],
    });
    const [product] = (await loadCatalogSnapshot(read, NOW)).products;
    expect(product.facts.map((f) => [f.fact_id, f.basis, f.verification])).toEqual([
      [id(1), "machine_verification", { policy_version: "mv-1", verifier_version: "mv-1.0" }],
      [id(9), "human_review", null],
    ]);
    expect(product.fact_counts.machine_verified).toBe(1);
  });

  it("keeps a refuted hard condition out of the open conditions, and an unverified or withdrawn one in", async () => {
    const read = fakeRead({
      products: [productRow(1)], product_fact_types: TYPES,
      product_facts: [
        status(2, "needs_review", "residency_requirement"),
        { ...status(3, "needs_review", "residency_requirement"), machine_refuted: true },
        status(4, "approved", "residency_requirement"), // approval withdrawn: no basis
      ],
      approved: [factRow(1, 101)],
    });
    const [product] = (await loadCatalogSnapshot(read, NOW)).products;
    expect(product.open_conditions).toEqual([{ fact_type: "residency_requirement", display_name: "居住要求", reason: "needs_review", count: 2 }]);
  });

  it("excludes a published version that fails the shared readiness rule, and accepts a machine publish", async () => {
    const machine = productRow(1, { product_versions: [version(101, { approved_at: null, publish_basis: "machine_verification" })] });
    const ok = await loadCatalogSnapshot(fakeRead({ products: [machine], product_fact_types: TYPES, approved: [factRow(1, 101, { basis: "machine_verification" })] }), NOW);
    expect(ok.products[0]).toMatchObject({ exclusions: [], version: { publish_basis: "machine_verification" } });
    for (const blockers of [["entry_age_not_usable"], ["product_check_stale"], ["unresolved_conflicts"]]) {
      const read = fakeRead({ products: [machine], product_fact_types: TYPES, approved: [factRow(1, 101, { basis: "machine_verification" })],
        product_version_readiness_status: [{ product_version_id: id(101), readiness: { blockers } }] });
      expect((await loadCatalogSnapshot(read, NOW)).products[0].exclusions, blockers.join()).toEqual(["not_ready"]);
    }
    // Open hard conditions are not an exclusion: matching shows them as needs_confirmation.
    const open = fakeRead({ products: [machine], product_fact_types: TYPES, approved: [factRow(1, 101, { basis: "machine_verification" })],
      product_version_readiness_status: [{ product_version_id: id(101), readiness: { blockers: ["open_hard_conditions"] } }] });
    expect((await loadCatalogSnapshot(open, NOW)).products[0].exclusions).toEqual([]);
    // An unpublished-looking row (neither approved nor machine-published) is never a usable version.
    const neither = productRow(1, { product_versions: [version(101, { approved_at: null })] });
    expect((await loadCatalogSnapshot(fakeRead({ products: [neither], product_fact_types: TYPES }), NOW)).products[0].exclusions).toEqual(["no_published_version"]);
  });

  it("follows the shared usable rule when a human approval's document is retired (#76)", async () => {
    // A published, human-approved version; the entry age's only evidence document has been retired. The rows below
    // are what the database returns then (productFactUsableSource.test.ts): basis kept, source_usable and usable false,
    // and readiness reports entry_age_not_usable.
    const retired = factRow(1, 101, { product_fact_evidence: [evidence(1, { active: false })] });
    const usabilityRow = { product_fact_id: id(1), product_version_id: id(101), fact_type: "entry_age", category: "eligibility", review_status: "approved",
      recommendation_use: "hard_filter", basis: "human_review", machine_refuted: false, policy_version: null, verifier_version: null,
      source_usable: false, gate_use: "hard_filter_candidate", usable: false };
    const read = fakeRead({
      products: [productRow(1)], product_fact_types: TYPES, approved: [retired], product_fact_usability: [usabilityRow],
      product_version_readiness_status: [{ product_version_id: id(101), readiness: { blockers: ["entry_age_not_usable", "open_hard_conditions"] } }],
    });
    const [product] = (await loadCatalogSnapshot(read, NOW)).products;
    expect(product.exclusions).toEqual(["not_ready", "no_usable_facts"]);
    expect(product.facts).toEqual([]);
    // The fact's content is never asked for: only usable facts are read.
    expect(read.mock.calls.map(([q]) => q).some((q) => q.startsWith("product_facts?") && q.includes("value_jsonb"))).toBe(false);
    // The derived view in the fake agrees with the database rule for the same rows.
    const derived = fakeRead({ products: [productRow(1)], product_fact_types: TYPES, approved: [retired] });
    const [open] = (await loadCatalogSnapshot(derived, NOW)).products;
    expect(open.facts).toEqual([]);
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
