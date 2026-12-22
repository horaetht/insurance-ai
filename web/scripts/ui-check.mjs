// Starts the dev server (fresh dependency cache) and checks the app renders without console or page
// errors, then builds its own copy of the app (synthetic browser auth settings) and serves it in
// Chromium, checking on desktop and iPad sizes: no horizontal overflow, a real 44×44px hit area for
// every visible control, regression flows for the blank start (#64), number input, blocked presentation,
// goals, AI needs review, client wording, product matching states (#64), the needs-based recommendation, its adviser
// confirmation and client presentation (#81) and agent login (#54); then saves screenshots for PR review. AI responses,
// GET /api/me, POST /api/recommendation and Supabase Auth are stubbed with page.route, so no model, provider or Supabase
// project is ever called. The recommendation stub answers with the app's own domain code (loaded through Vite) run on a
// stubbed catalogue, as the server would. The app starts blank; tests type synthetic values into the form, and the
// stubbed catalogue holds invented products only. Exits non-zero on any failure.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build, createServer, preview } from "vite";

// Synthetic browser auth settings (#54): the app shows nothing but the login page without them. Set before Vite
// starts so the dev server and the build both see them. Every request to this host is answered by stubAuth.
const AUTH_ORIGIN = "https://uicheckprojectref000.supabase.co";
process.env.VITE_SUPABASE_URL = AUTH_ORIGIN;
process.env.VITE_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_ui_check_synthetic";
const AUTH_KEY = "insurance-ai-agent-auth";
const AGENT = { user_id: "00000000-0000-4000-8000-0000000000c1", display_name: "測試顧問", role: "agent", status: "active" };
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
// A JWT-shaped synthetic token (never verified here: /api/me is stubbed). It must never reach the DOM, a URL or a log.
const ACCESS_TOKEN = `${b64({ alg: "ES256", typ: "JWT" })}.${b64({ sub: AGENT.user_id, aud: "authenticated", role: "authenticated", exp: 4102444800, marker: "ui-check" })}.dWktY2hlY2stc2lnbmF0dXJl`;
const SESSION = {
  access_token: ACCESS_TOKEN, token_type: "bearer", expires_in: 3600, expires_at: 4102444800, refresh_token: "ui-check-refresh-token",
  // Metadata claiming admin must change nothing: the app trusts /api/me only.
  user: { id: AGENT.user_id, aud: "authenticated", role: "authenticated", email: "agent-test@example.com", app_metadata: { provider: "email", role: "admin" }, user_metadata: { role: "admin" } },
};
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET, POST, OPTIONS" };

// Stubs Supabase Auth (sign-in, sign-out) and GET /api/me for one page. /api/me answers 401 to anything but the
// synthetic Bearer token. Replace stub.me / stub.token to change the answers; calls are recorded.
// With holdLogout (#57), a /logout request is received but not answered until releaseLogouts(): proves the stored
// session is gone without waiting for the server.
async function stubAuth(page, { me = () => ({ status: 200, json: AGENT }), token = () => ({ status: 200, json: SESSION }), holdLogout = false } = {}) {
  const held = [];
  const stub = {
    me, token, holdLogout, meCalls: [], tokenCalls: 0, grants: [], logoutScopes: [], logoutsAnswered: 0,
    releaseLogouts: () => held.splice(0).forEach((release) => release()),
  };
  await page.route(`${AUTH_ORIGIN}/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    const path = new URL(request.url()).pathname;
    if (path === "/auth/v1/token") {
      stub.tokenCalls += 1;
      stub.grants.push(new URL(request.url()).searchParams.get("grant_type"));
      const reply = await stub.token();
      return route.fulfill({ status: reply.status, json: reply.json, headers: CORS });
    }
    if (path === "/auth/v1/logout") {
      stub.logoutScopes.push(new URL(request.url()).searchParams.get("scope"));
      if (stub.holdLogout) await new Promise((resolve) => held.push(resolve));
      stub.logoutsAnswered += 1;
      return route.fulfill({ status: 204, headers: CORS }).catch(() => {}); // the page may have reloaded meanwhile
    }
    failures.push(`unexpected Supabase call ${request.method()} ${path}`);
    return route.fulfill({ status: 404, json: {}, headers: CORS });
  });
  await page.route("**/api/me", async (route) => {
    const authorization = route.request().headers().authorization;
    stub.meCalls.push(authorization);
    if (authorization !== `Bearer ${ACCESS_TOKEN}`) return route.fulfill({ status: 401, json: { error: "unauthenticated" } });
    const reply = await stub.me();
    if (reply.delay) await new Promise((r) => setTimeout(r, reply.delay));
    return route.fulfill({ status: reply.status, json: reply.json });
  });
  return stub;
}

const outDir = fileURLToPath(new URL("../../docs/screenshots/interview-prototype/", import.meta.url));

const MIN_HIT = 44;
const AI_PATH = "/api/needs-analysis";
const CATALOG_PATH = "/api/recommendation";

// #5: the one age field. Typing into it records the age nearest birthday; an age applied from the AI needs confirming.
const AGE = "受保人投保年齡（最接近生日）";

// Synthetic interview values typed into the blank form by the tests (#64). Invented; not a fixture the app can load.
const PROFILES = {
  basic: { numbers: { [AGE]: "29", 受養人數目: "0", 每月收入: "35,000", 每月開支: "25,000" }, goals: ["醫療保障"] },
  family: { numbers: { [AGE]: "38", 受養人數目: "2", 每月收入: "60,000", 每月開支: "42,000", 流動資產: "150,000", 可持續保費預算: "24,000" }, goals: ["人壽保障", "家庭保障"] },
  short: { numbers: { [AGE]: "45", 每月收入: "20,000", 每月開支: "21,000", 幾年後需要用錢: "2" }, goals: ["儲蓄增值"] },
  // #81: three goals in a recorded order, two dependents, cover status left unconfirmed.
  rec: { numbers: { [AGE]: "40", 受養人數目: "2", 每月收入: "60,000", 每月開支: "42,000", 流動資產: "150,000", 可持續保費預算: "24,000" }, goals: ["危疾保障", "人壽保障", "儲蓄增值"] },
};

// Synthetic catalogue replies for GET /api/product-catalog. Invented products, URLs and evidence only.
const SYN_SHA = "d".repeat(64);
const synCitation = (page, text) => ({
  document_id: "00000000-0000-4000-8000-00000000d0c1", document_type: "product_brochure",
  source_url: "https://www.example-insurer.test/docs/synthetic-term.pdf", sha256: SYN_SHA, page_number: page, source_section: null, evidence_text: text,
});
const synProduct = (n, extra = {}) => ({
  product_id: `00000000-0000-4000-8000-00000000000${n}`, slug: `synthetic-${n}`, name_zh_hk: `合成測試產品 ${n}`, name_en: null,
  category: "life", subcategory: "life_protection", status: "draft", official_product_url: null, version: null,
  exclusions: ["product_not_active", "no_published_version"], fact_counts: { total: 20, approved: 0, needs_review: 20, machine_verified: 0, usable: 0 }, facts: [],
  open_conditions: [],
  ...extra,
});
const CATALOG = {
  // The shape of the catalogue recorded on 2026-10-08: nothing recommendable.
  none: { generated_at: "2026-10-08T09:00:00Z", products: [synProduct(1), synProduct(2, { subcategory: "savings" })] },
  usable: {
    generated_at: "2026-10-08T09:00:00Z",
    products: [
      synProduct(1, {
        status: "active", exclusions: [], fact_counts: { total: 20, approved: 1, needs_review: 18, machine_verified: 1, usable: 2 },
        version: { version_id: "00000000-0000-4000-8000-0000000000f1", version_label: "SYN-TERM (01/2026)", status: "published", approved_at: null, publish_basis: "machine_verification" },
        facts: [
          { fact_id: "00000000-0000-4000-8000-000000000101", fact_type: "entry_age", display_name: "投保年齡", fact_aspect: null,
            value: { min: { value: 18, unit: "years" }, max: { value: 60, unit: "years" } }, conditions: {}, use: "hard_filter_candidate",
            hard_condition: true, basis: "machine_verification", verification: { policy_version: "mv-1", verifier_version: "mv-1.0" }, conflicts_with: [], citations: [synCitation(3, "合成證據：投保年齡 18 至 60 歲")] },
          { fact_id: "00000000-0000-4000-8000-000000000102", fact_type: "policy_currency", display_name: "保單貨幣", fact_aspect: null,
            value: { currency: "HKD" }, conditions: {}, use: "comparison", hard_condition: false, basis: "human_review", verification: null, conflicts_with: [], citations: [synCitation(4, "合成證據：保單貨幣港元")] },
          { fact_id: "00000000-0000-4000-8000-000000000103", fact_type: "age_basis", display_name: null, fact_aspect: null,
            value: { value: "age_nearest_birthday", label_zh: "最接近生日之年齡" }, conditions: {}, use: "hard_filter_candidate", hard_condition: true, basis: "machine_verification",
            verification: { policy_version: "mv-1", verifier_version: "mv-1.0" }, conflicts_with: [], citations: [synCitation(3, "合成證據：年齡指最接近生日之年齡")] },
        ],
        // A hard condition still under review: reported by type and count only, so the card can be at most 需確認.
        open_conditions: [{ fact_type: "residency_requirement", display_name: "居住要求", reason: "needs_review", count: 1 }],
      }),
      // A long-term product published by a person, with a cited liquidity fact (explanation only, never a filter).
      synProduct(2, {
        subcategory: "savings", status: "active", exclusions: [], fact_counts: { total: 6, approved: 2, needs_review: 4, machine_verified: 0, usable: 2 },
        version: { version_id: "00000000-0000-4000-8000-0000000000f2", version_label: "SYN-SAVE (01/2026)", status: "published", approved_at: "2026-10-08T08:00:00Z", publish_basis: "human_review" },
        facts: [
          { fact_id: "00000000-0000-4000-8000-000000000201", fact_type: "entry_age", display_name: "投保年齡", fact_aspect: null,
            value: { min: { value: 0, unit: "years" }, max: { value: 70, unit: "years" } }, conditions: {}, use: "hard_filter_candidate",
            hard_condition: true, basis: "human_review", verification: null, conflicts_with: [], citations: [synCitation(2, "合成證據：投保年齡 0 至 70 歲")] },
          { fact_id: "00000000-0000-4000-8000-000000000202", fact_type: "liquidity_risk", display_name: null, fact_aspect: null,
            value: { stated: true }, conditions: {}, use: "explanation", hard_condition: false, basis: "human_review", verification: null, conflicts_with: [],
            citations: [synCitation(7, "合成證據：提早退保可能取回少於已繳保費")] },
        ],
      }),
      // #5: a product whose verified age basis differs from the interview's: its entry age is never compared.
      synProduct(3, {
        status: "active", exclusions: [], fact_counts: { total: 4, approved: 2, needs_review: 2, machine_verified: 0, usable: 2 },
        version: { version_id: "00000000-0000-4000-8000-0000000000f3", version_label: "SYN-ACT (01/2026)", status: "published", approved_at: "2026-10-08T08:00:00Z", publish_basis: "human_review" },
        facts: [
          { fact_id: "00000000-0000-4000-8000-000000000301", fact_type: "entry_age", display_name: "投保年齡", fact_aspect: null,
            value: { min: { value: 18, unit: "years" }, max: { value: 65, unit: "years" } }, conditions: {}, use: "hard_filter_candidate",
            hard_condition: true, basis: "human_review", verification: null, conflicts_with: [], citations: [synCitation(2, "合成證據：投保年齡 18 至 65 歲")] },
          { fact_id: "00000000-0000-4000-8000-000000000302", fact_type: "age_basis", display_name: null, fact_aspect: null,
            value: { value: "actual_age", label_zh: "實際年齡" }, conditions: {}, use: "hard_filter_candidate", hard_condition: true, basis: "human_review",
            verification: null, conflicts_with: [], citations: [synCitation(2, "合成證據：年齡指實際年齡")] },
        ],
      }),
    ],
  },
};
// Product 1 alone: with an age outside its range there is no candidate at all.
CATALOG.single = { ...CATALOG.usable, products: [CATALOG.usable.products[0]] };
// #81: the usable products plus a critical illness product whose every checked condition is met for a 40-year-old.
const synFact = (id, fact_type, value, page, text, extra = {}) => ({
  fact_id: `00000000-0000-4000-8000-00000000${id}`, fact_type, display_name: null, fact_aspect: null, value, conditions: {}, use: "comparison",
  hard_condition: false, basis: "machine_verification", verification: { policy_version: "mv-1", verifier_version: "mv-1.0" }, conflicts_with: [],
  citations: [synCitation(page, text)], ...extra,
});
const ciProduct = (versionLabel) => synProduct(4, {
  subcategory: "critical_illness", status: "active", exclusions: [], fact_counts: { total: 2, approved: 0, needs_review: 0, machine_verified: 2, usable: 2 },
  version: { version_id: "00000000-0000-4000-8000-0000000000f4", version_label: versionLabel, status: "published", approved_at: null, publish_basis: "machine_verification" },
  facts: [
    { fact_id: "00000000-0000-4000-8000-000000000401", fact_type: "entry_age", display_name: "投保年齡", fact_aspect: null,
      value: { min: { value: 18, unit: "years" }, max: { value: 55, unit: "years" } }, conditions: {}, use: "hard_filter_candidate", hard_condition: true,
      basis: "machine_verification", verification: { policy_version: "mv-1", verifier_version: "mv-1.0" }, conflicts_with: [], citations: [synCitation(2, "合成證據：投保年齡 18 至 55 歲")] },
    { fact_id: "00000000-0000-4000-8000-000000000402", fact_type: "age_basis", display_name: null, fact_aspect: null,
      value: { value: "age_nearest_birthday", label_zh: "最接近生日之年齡" }, conditions: {}, use: "hard_filter_candidate", hard_condition: true, basis: "machine_verification",
      verification: { policy_version: "mv-1", verifier_version: "mv-1.0" }, conflicts_with: [], citations: [synCitation(2, "合成證據：年齡指最接近生日之年齡")] },
    // #83: a positioning from verified attributes and three complete brochure features (one needs its eligibility fact).
    synFact("0403", "product_type", { value: "critical_illness_lump_sum", label_zh: "危疾保障產品" }, 14, "合成證據：危疾保障產品", { use: "hard_filter_candidate", hard_condition: true }),
    synFact("0404", "coverage_term", { to_age: 100 }, 14, "合成證據：保障至100歲", { use: "hard_filter_candidate", hard_condition: true }),
    synFact("0405", "covered_condition_count", { up_to: 123 }, 2, "合成證據：涵蓋多達123種危疾及疾病"),
    synFact("0406", "premium_waiver", { waives: "all_future_basic_plan_premiums" }, 4, "合成證據：賠償後豁免未來保費", { conditions: { trigger: "major_ci_or_icu_level_2_claim" } }),
    synFact("0407", "inflation_protection_option", { increase_per_year: { percent: 5, of: "initial_nominal_amount" }, max_years: 10, extra_premium: true }, 10, "合成證據：每年遞增5%最多10年"),
    synFact("0408", "inflation_protection_option", { insured_age_at_issue_below: 50, standard_policies_only: true }, 19, "合成證據：只適用於50歲以下標準保單", { fact_aspect: "eligibility" }),
    // #85: every dependency the three features need (synthetic; the policy-confirmation ones stand for a future
    // contractual source, which a brochure cannot be).
    synFact("0409", "covered_condition_count", { count: 60 }, 4, "合成證據：60種嚴重危疾", { conditions: { illness_stage: "major" } }),
    synFact("0410", "covered_condition_count", { count: 44 }, 4, "合成證據：44種早期危疾", { conditions: { illness_stage: "early" } }),
    synFact("0411", "covered_condition_count", { count: 19 }, 4, "合成證據：19種兒童疾病", { conditions: { illness_stage: "juvenile" } }),
    synFact("0412", "claim_benefit", { policy_issued_before_insured_age: 16, diagnosed_before_age: 18 }, 18, "合成證據：兒童疾病只適用於16歲前簽發", { fact_aspect: "eligibility", conditions: { illness_stage: "juvenile" } }),
    synFact("0413", "death_benefit", { not_payable: ["guaranteed_cash_value", "maturity_benefit", "death_benefit"] }, 19, "合成證據：賠償後不再支付現金價值等", { conditions: { after: "major_ci_or_icu_level_2_claim" } }),
    synFact("0414", "inflation_protection_option", { election: "at_application_only", extra_premium_each_exercise: true, extra_premium_basis: "age_and_premium_rate_at_exercise", premium_rates_may_change: true }, 19, "合成證據：須於申請時附加", { fact_aspect: "terms" }),
    synFact("0415", "termination_conditions", { items_zh: ["合成終止情況"] }, 22, "合成證據：通脹加保終止條件", { conditions: { benefit_scope: [{ code: "inflation_protection_option", label_zh_hk: null }] } }),
  ],
});
CATALOG.rich = { ...CATALOG.usable, products: [...CATALOG.usable.products, ciProduct("SYN-CI (01/2026)")] };
CATALOG.richNewVersion = { ...CATALOG.usable, products: [...CATALOG.usable.products, ciProduct("SYN-CI (02/2026)")] };

const viewports = {
  desktop: { width: 1440, height: 900, hasTouch: false },
  "ipad-landscape": { width: 1180, height: 820, hasTouch: true },
  "ipad-portrait": { width: 820, height: 1180, hasTouch: true },
  phone: { width: 390, height: 844, hasTouch: true },
};

const failures = [];
const check = (ok, message) => ok || failures.push(message);
const textOf = async (locator) => ((await locator.count()) ? ((await locator.first().textContent()) ?? "") : "");
// Polls until the UI settles; immediate reads (count, textContent) do not wait for re-render.
async function eventually(predicate, timeout = 2000) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
}

// Opens the app signed in as the synthetic agent (a session seeded once into this tab's sessionStorage, as after a
// login), or signed out with { signedIn: false }. page.auth is the stubAuth control. beforeLoad(page) runs before the
// first navigation (e.g. to add an init script).
async function open(browser, viewport, profile, base = url, { signedIn = true, session = SESSION, auth = {}, waitUntil = "networkidle", beforeLoad, catalog = () => ({ status: 200, json: { status: "ok", result: CATALOG.none } }) } = {}) {
  const { width, height, hasTouch } = viewports[viewport];
  const page = await browser.newPage({ viewport: { width, height }, hasTouch, locale: "zh-HK" });
  page.on("pageerror", (e) => failures.push(`${viewport}: page error ${e.message}`));
  // Error replies from the stubbed AI, catalogue, /api/me and Supabase Auth endpoints are deliberate; everything else must succeed.
  const expected = (u) => u.includes(AI_PATH) || u.includes(CATALOG_PATH) || u.includes("/api/me") || u.startsWith(AUTH_ORIGIN);
  page.on("console", (m) => {
    if (m.text().includes(ACCESS_TOKEN)) failures.push(`${viewport}: access token written to the console`);
    if (["error", "warning"].includes(m.type()) && !expected(m.location().url)) failures.push(`${viewport}: console ${m.type()} ${m.text()}`);
  });
  page.on("request", (r) => r.url().includes(ACCESS_TOKEN) && failures.push(`${viewport}: access token in a URL`));
  page.on("response", (r) => r.status() >= 400 && !expected(r.url()) && failures.push(`${viewport}: HTTP ${r.status()} ${r.url()}`));
  page.auth = await stubAuth(page, auth);
  // POST /api/recommendation (#81): page.catalog gives the catalogue the stubbed server reads (or its error), and the
  // reply is built from it and the posted profile by the app's own rules, as the server does. page.tamper(result) may
  // alter a reply before it is sent; page.delay (ms) holds every reply back. Requests are recorded.
  page.catalog = catalog;
  page.tamper = null;
  page.delay = 0;
  page.catalogRequests = [];
  await page.route(`**${CATALOG_PATH}`, async (route) => {
    page.catalogRequests.push(route.request());
    const reply = await page.catalog();
    if (page.delay) await new Promise((r) => setTimeout(r, page.delay));
    // The app may have cancelled the request meanwhile: answering it then fails, which is expected.
    if (reply === "abort") return route.abort().catch(() => {});
    if (reply.status !== 200 || reply.json.status !== "ok") return route.fulfill({ status: reply.status, json: reply.json }).catch(() => {});
    let result;
    try {
      result = await domain.buildRecommendationReply(reply.json.result, JSON.parse(route.request().postData()).client);
    } catch {
      result = { rules_version: "unknown", snapshot: reply.json.result, outcome: null, fingerprint: "" }; // a malformed catalogue
    }
    if (page.tamper) page.tamper(result);
    return route.fulfill({ status: 200, json: { status: "ok", result } }).catch(() => {});
  });
  if (signedIn) {
    await page.addInitScript(([key, value]) => {
      // Playwright also injects into child frames. Seed only the app, never a sandboxed demo.
      if (window !== window.top) return;
      if (sessionStorage.getItem("ui-check-seeded")) return; // once per tab: a reload or a logout must not re-seed
      sessionStorage.setItem("ui-check-seeded", "1");
      sessionStorage.setItem(key, value);
    }, [AUTH_KEY, JSON.stringify(session)]);
  }
  if (beforeLoad) await beforeLoad(page);
  await page.goto(base, { waitUntil });
  if (signedIn && waitUntil === "networkidle") await page.locator(".topbar").waitFor({ timeout: 5000 });
  if (profile) await fillProfile(page, PROFILES[profile]);
  return page;
}

// Types synthetic values into the blank form, as an adviser would.
async function fillProfile(page, { numbers = {}, goals = [] }) {
  for (const [label, value] of Object.entries(numbers)) await field(page, label).locator("input").fill(value);
  for (const goal of goals) await page.getByRole("button", { name: `加入目標 ${goal}`, exact: true }).click();
}

const authKeys = (page) => page.evaluate((key) => Object.keys(sessionStorage).filter((k) => k.startsWith(key)), AUTH_KEY);

// #57: records the auth keys in sessionStorage (and the localStorage size) in the same DOM mutation that first shows
// `text` in an auth message, i.e. at the moment the user can see it; read with page.evaluate(() => window.__authAtMessage).
const watchAuthMessage = (text) => (page) => page.addInitScript(([key, text]) => {
  if (window !== window.top) return;
  window.__authAtMessage = null;
  new MutationObserver(() => {
    if (window.__authAtMessage) return;
    const shown = [...document.querySelectorAll(".auth-message, .auth-notice")].some((el) => el.textContent.includes(text));
    if (!shown) return;
    window.__authAtMessage = {
      keys: Object.keys(sessionStorage).filter((k) => k === key || k.startsWith(`${key}-`)),
      local: Object.keys(localStorage).length,
    };
  }).observe(document, { childList: true, subtree: true, characterData: true });
}, [AUTH_KEY, text]);

const tab = (page, name) => page.locator(".tabs").getByRole("button", { name }).click();
const field = (page, label) => page.locator(".field", { has: page.locator(`label:text-is("${label}")`) });
// #5: shown under the age field only for an age not typed there (e.g. applied from the AI analysis).
const ageConfirm = (page) => page.locator(".age-confirm");
const CONFIRM_AGE = "已確認此數字為最接近生日投保年齡";
const metric = (page, label) => page.locator(".metric", { hasText: label }).locator("dd").textContent();

// Probes points 21px from the centre in each direction (a 42px box inside the 44px target);
// each must hit the control itself, so pseudo-element hit areas count and visual-only size does not.
async function checkLayout(page, label) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check(overflow <= 0, `${label}: horizontal overflow ${overflow}px`);
  const small = await page.evaluate((min) => {
    const scope = document.querySelector(".presentation") ?? document;
    const half = min / 2 - 1;
    const bad = [];
    for (const el of scope.querySelectorAll("button, select, input, textarea")) {
      if (!el.checkVisibility() || el.disabled) continue;
      el.scrollIntoView({ block: "center", inline: "center" });
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const points = [
        [cx - half, cy],
        [cx + half, cy],
        [cx, cy - half],
        [cx, cy + half],
      ];
      const missed = points.filter(([x, y]) => {
        const hit = document.elementFromPoint(x, y);
        return !hit || !(hit === el || el.contains(hit));
      });
      if (missed.length) bad.push(`${el.tagName.toLowerCase()} "${(el.textContent || el.getAttribute("aria-label") || "").trim()}" ${Math.round(r.width)}×${Math.round(r.height)}`);
    }
    window.scrollTo(0, 0);
    return bad;
  }, MIN_HIT);
  check(small.length === 0, `${label}: hit area under ${MIN_HIT}×${MIN_HIT}px: ${small.join("; ")}`);
}

async function coverageAndSexRegressions(browser) {
  for (const viewport of Object.keys(viewports)) {
    const page = await open(browser, viewport, null);
    const press = (locator) => viewports[viewport].hasTouch ? locator.tap() : locator.click();
    const states = page.getByRole("radiogroup", { name: "現有保障狀態", exact: true });
    const selected = (name) => states.getByRole("radio", { name, exact: true });
    const details = page.getByRole("textbox", { name: "保障類型", exact: true });
    const sex = page.getByRole("radiogroup", { name: "性別", exact: true });
    const assertState = async (name, visible) => {
      check(await eventually(async () => (await selected(name).getAttribute("aria-checked")) === "true"),
        `${viewport}: coverage selection ${name}`);
      check((await details.isVisible()) === visible, `${viewport}: wrong detail visibility for ${name}`);
    };
    await assertState("未確認", false);
    await press(selected("確認沒有保障"));
    await assertState("確認沒有保障", false);
    await press(selected("有保障"));
    await assertState("有保障", true);
    await checkLayout(page, `${viewport}/coverage-empty`);
    await press(sex.getByRole("radio", { name: "女", exact: true }));
    check(await eventually(async () => (await sex.getByRole("radio", { name: "女", exact: true }).getAttribute("aria-checked")) === "true"),
      `${viewport}: sex choice not selected`);
    await tab(page, "需求摘要");
    check((await page.locator(".content").innerText()).includes("有保障，詳情待補"),
      `${viewport}: summary misstates empty known coverage`);
    await tab(page, "客戶資料");
    await assertState("有保障", true);
    await page.getByRole("button", { name: "客戶展示", exact: true }).click();
    await page.getByRole("button", { name: /明白/ }).click();
    await page.locator(".client-data > summary").click(); // the entries sit in an expandable section (#83)
    const facts = page.locator(".pfacts");
    check((await facts.innerText()).includes("有保障，詳情待補"), `${viewport}: presentation loses coverage status`);
    check((await facts.innerText()).includes("女"), `${viewport}: presentation loses sex`);
    await page.getByRole("button", { name: "返回工作台" }).click();

    await details.fill("虛構醫療保障");
    await press(page.getByRole("radiogroup", { name: "保障來源" }).getByRole("radio", { name: "僱主", exact: true }));
    await press(page.getByRole("button", { name: "新增", exact: true }));
    check(await eventually(() => page.getByRole("button", { name: "移除 虛構醫療保障", exact: true }).isVisible()),
      `${viewport}: coverage item not added`);
    await press(page.getByRole("button", { name: "移除 虛構醫療保障", exact: true }));
    await assertState("有保障", true); // Removing details must not assert no coverage.
    await press(selected("未確認"));
    await assertState("未確認", false);
    await press(selected("有保障"));
    await assertState("有保障", true);
    await press(selected("確認沒有保障"));
    await assertState("確認沒有保障", false);
    await press(selected("有保障"));
    await assertState("有保障", true);

    await press(sex.getByRole("radio", { name: "男", exact: true }));
    await press(sex.getByRole("radio", { name: "未知", exact: true }));
    check(await eventually(async () => (await sex.getByRole("radio", { name: "未知", exact: true }).getAttribute("aria-checked")) === "true"),
      `${viewport}: sex unknown not restored`);
    await press(sex.getByRole("radio", { name: "女", exact: true }));
    // 清除全部 starts a new blank interview: nothing carries over.
    await press(page.getByRole("button", { name: "清除全部", exact: true }));
    await assertState("未確認", false);
    check((await sex.getByRole("radio", { name: "未知", exact: true }).getAttribute("aria-checked")) === "true",
      `${viewport}: sex kept after 清除全部`);
    await page.close();
  }
}

async function regressions(browser) {
  await coverageAndSexRegressions(browser);
  // 1. The app starts blank (#64): no case selector, no prefilled client, no drafted analysis or demo result.
  //    Entering anything offers 清除全部, which returns to the blank state.
  {
    const page = await open(browser, "ipad-portrait", null);
    check((await page.locator("select").count()) === 0, "blank: a case selector is still shown");
    for (const label of [AGE, "每月收入", "每月開支", "流動資產"]) {
      check((await field(page, label).locator("input").inputValue()) === "", `blank: ${label} prefilled`);
    }
    check((await page.locator(".chips li").count()) === 0, "blank: goals prefilled");
    const text = await page.locator(".app").innerText();
    for (const word of ["synthetic-", "虛構案例", "草稿，待經理覆核", "方向參考", "可考慮的類別"]) check(!text.includes(word), `blank: shows "${word}"`);
    check((await page.getByRole("button", { name: "清除全部" }).count()) === 0, "blank: 清除全部 shown before any entry");
    await tab(page, "需求摘要");
    check((await metric(page, "每月盈餘")) === "未知", "blank: summary shows a computed surplus");
    const summary = await page.locator(".content").innerText();
    check(!summary.includes("需求排序") && !summary.includes("補問清單"), "blank: summary shows a drafted analysis");
    await tab(page, "客戶資料");
    // #5: one age field, no basis selector; its hint says the number is not converted.
    check((await page.getByRole("radiogroup", { name: "年齡計算方式" }).count()) === 0, "age: a basis selector is shown");
    check((await field(page, AGE).innerText()).includes("系統不會自動換算足歲"), "age: field hint missing");
    check((await ageConfirm(page).count()) === 0, "age: confirmation shown on a blank form");
    await fillProfile(page, PROFILES.basic);
    check((await ageConfirm(page).count()) === 0, "age: a typed age asked for confirmation");
    await field(page, AGE).locator("input").fill("31");
    check((await ageConfirm(page).count()) === 0, "age: an edited typed age asked for confirmation");
    check(await page.getByRole("button", { name: "清除全部" }).isVisible(), "blank: 清除全部 not offered after entries");
    await page.getByRole("button", { name: "清除全部" }).click();
    check((await field(page, "每月收入").locator("input").inputValue()) === "", "blank: 清除全部 kept the income");
    check((await field(page, AGE).locator("input").inputValue()) === "" && (await ageConfirm(page).count()) === 0, "blank: 清除全部 kept the age");
    check((await page.locator(".chips li").count()) === 0, "blank: 清除全部 kept the goals");
    await page.close();
  }

  // 2. Number input rejects bad text without changing the stored amount; 0 and unknown stay distinct.
  {
    const page = await open(browser, "ipad-portrait", "basic");
    const income = field(page, "每月收入");
    const input = income.locator("input");
    const surplus = () => tab(page, "需求摘要").then(() => metric(page, "每月盈餘"));
    for (const [text, expected] of [
      ["-100", "負數"],
      ["12.5", "小數"],
      ["12abc", "只可輸入數字"],
    ]) {
      await tab(page, "客戶資料");
      await input.fill(text);
      const error = await income.locator(".field-error").textContent();
      check(error?.includes(expected) && error.includes("35,000"), `"${text}" error should mention ${expected} and the kept value, got: ${error}`);
      check((await surplus()) === "HKD 10,000／月", `"${text}" changed the surplus`);
      check(await page.locator(".field-error", { hasText: "每月收入" }).isVisible(), `"${text}" not flagged in summary`);
    }
    await tab(page, "客戶資料");
    await input.fill("0");
    check((await income.locator(".field-error").count()) === 0, "0 rejected");
    check((await income.getByRole("button", { name: "未知" }).getAttribute("aria-pressed")) === "false", "0 shown as unknown");
    check((await surplus()) === "HKD -25,000／月", "0 income not used as a known value");
    await tab(page, "客戶資料");
    await income.getByRole("button", { name: "未知" }).click();
    check((await surplus()) === "未知", "unknown income still produced a surplus");
    await tab(page, "客戶資料");
    await input.fill("-1");
    await income.getByRole("button", { name: "未知" }).click();
    check((await income.locator(".field-error").count()) === 0, "未知 did not clear rejected text");
    check((await input.inputValue()) === "", "未知 left rejected text in the input");
    await page.close();
  }

  // 3. Presentation cannot open while any number field holds rejected input; fixing, 未知 or 清除全部 re-enables it.
  {
    const page = await open(browser, "ipad-portrait", "basic");
    const present = () => page.getByRole("button", { name: "客戶展示" }).click();
    const notice = page.locator(".blocked-notice");
    const isPresenting = () => eventually(async () => (await page.locator(".presentation").count()) > 0);
    // The notice and the overlay would render in the same commit, so wait for the notice first.
    const blocked = async () =>
      (await eventually(() => notice.isVisible())) && (await page.locator(".presentation").count()) === 0;
    const exit = () => page.getByRole("button", { name: "返回工作台" }).click();

    await field(page, "每月收入").locator("input").fill("-5");
    await field(page, "每月開支").locator("input").fill("1.5");
    await present();
    check(await blocked(), "presentation opened with invalid input");
    const text = await textOf(notice);
    check(text.includes("請先修正輸入錯誤") && text.includes("每月收入") && text.includes("每月開支"), `blocked notice incomplete: ${text}`);

    await tab(page, "需求摘要");
    await present();
    check(await blocked(), "presentation opened from summary tab with invalid input");
    await notice.getByRole("button", { name: "前往客戶資料" }).click();
    check(await field(page, "每月收入").isVisible(), "前往客戶資料 did not return to the form");

    await field(page, "每月收入").locator("input").fill("35,000");
    const updated = await eventually(async () => {
      const after = await textOf(notice);
      return !after.includes("每月收入") && after.includes("每月開支");
    });
    check(updated, `notice not updated after fixing one field: ${await textOf(notice)}`);
    await present();
    check(await blocked(), "presentation opened while one field still invalid");

    await field(page, "每月開支").getByRole("button", { name: "未知" }).click();
    check(await eventually(async () => (await notice.count()) === 0), "notice remains after 未知 cleared the last error");
    await present();
    check(await isPresenting(), "presentation still blocked after errors cleared via 未知");
    await exit();

    await field(page, "負債總額").locator("input").fill("abc");
    await present();
    check(await blocked(), "presentation opened with new invalid input");
    await page.getByRole("button", { name: "清除全部" }).click();
    check(await eventually(async () => (await notice.count()) === 0), "notice remains after 清除全部");
    await present();
    check(await isPresenting(), "presentation still blocked after 清除全部");
    await exit();

    await field(page, "流動資產").locator("input").fill("1e5");
    await present();
    await field(page, "流動資產").locator("input").fill("180000");
    check(await eventually(async () => (await notice.count()) === 0), "notice remains after typing a valid value");
    await present();
    check(await isPresenting(), "presentation still blocked after typing a valid value");
    await page.close();
  }

  // 4. Goals come only from predefined options; order is priority, no duplicates, removal renumbers.
  //    Also checked at phone width.
  for (const viewport of ["ipad-portrait", "phone"]) {
    const page = await open(browser, viewport, "basic");
    const goals = page.locator(".field", { has: page.locator('label:text-is("目標（按優先次序）")') });
    const chips = () => goals.locator(".chips li").allInnerTexts();
    const option = (name) => goals.locator(".goal-options").getByRole("button", { name: `加入目標 ${name}` });
    const remove = (name) => goals.getByRole("button", { name: `移除目標 ${name}` }).click();
    const norm = async () => (await chips()).map((t) => t.replace(/\s+/g, "").replace("×", ""));
    check((await goals.locator("input").count()) === 0, `${viewport}: free-text goal input still present`);
    check((await option("醫療保障").count()) === 0, `${viewport}: already-selected goal still offered`);
    check(JSON.stringify(await norm()) === JSON.stringify(["1醫療保障"]), `${viewport}: initial goals ${await norm()}`);
    await option("危疾保障").focus();
    await page.keyboard.press("Enter");
    const focused = await page.evaluate(() => document.activeElement?.closest(".goal-options") !== null);
    check(focused, `${viewport}: keyboard focus left the goal picker after adding`);
    await option("子女教育").click();
    check((await option("危疾保障").count()) === 0, `${viewport}: selected goal still offered (duplicate possible)`);
    check(JSON.stringify(await norm()) === JSON.stringify(["1醫療保障", "2危疾保障", "3子女教育"]), `${viewport}: after add ${await norm()}`);
    await remove("醫療保障");
    check(JSON.stringify(await norm()) === JSON.stringify(["1危疾保障", "2子女教育"]), `${viewport}: after remove ${await norm()}`);
    check((await option("醫療保障").count()) === 1, `${viewport}: removed goal not offered again`);
    // Full-page layout is only checked on supported tablet/desktop sizes; at phone width the goals field must still fit.
    if (viewport === "phone") {
      const right = await goals.evaluate((el) =>
        Math.max(...[el, ...el.querySelectorAll("*")].map((e) => e.getBoundingClientRect().right)) - document.documentElement.clientWidth,
      );
      check(right <= 0, `phone/goals: goals field overflows by ${right}px`);
      const small = await goals.evaluate((el, min) =>
        [...el.querySelectorAll("button")]
          .filter((b) => { const r = b.getBoundingClientRect(); return r.width < min || r.height < min; })
          .map((b) => b.getAttribute("aria-label")),
      MIN_HIT);
      check(small.length === 0, `phone/goals: buttons under ${MIN_HIT}px: ${small.join(", ")}`);
    } else {
      await checkLayout(page, `${viewport}/goals`);
    }
    await tab(page, "需求摘要");
    await page.getByRole("button", { name: "客戶展示" }).click();
    await page.getByRole("button", { name: /明白/ }).click();
    const shown = await page.locator(".presentation").innerText();
    check(shown.includes("危疾保障") && shown.includes("子女教育") && !shown.includes("醫療保障"), `${viewport}: presentation goals not updated`);
    await page.close();
  }

  // 6. AI needs analysis is a proposal: nothing changes before 確認套用, cancel changes nothing,
  //    duplicates are safe, structured fields change only when ticked, and every
  //    failure leaves the client as it was. Keyboard-only confirm; iPad and phone layouts.
  for (const viewport of ["ipad-portrait", "phone"]) {
    const page = await open(browser, viewport, "basic", url, { catalog: () => ({ status: 200, json: { status: "ok", result: CATALOG.usable } }) }); // goals 醫療保障; age 29; dependents 0
    const replies = [];
    let calls = 0;
    await page.route(`**${AI_PATH}`, async (route) => {
      calls += 1;
      // #54: every analysis request carries the session's Bearer token, and never in the URL or body.
      const request = route.request();
      check(request.headers().authorization === `Bearer ${ACCESS_TOKEN}`, `${viewport}/ai: request without the Bearer token`);
      check(!(request.postData() ?? "").includes(ACCESS_TOKEN), `${viewport}/ai: token in the request body`);
      const next = replies.shift();
      await (next ? next(route) : route.fulfill({ status: 500, json: { status: "error", error: "provider_error" } }));
    });
    const reply = (status, json, delay = 0) =>
      replies.push(async (route) => {
        if (delay) await new Promise((r) => setTimeout(r, delay));
        await route.fulfill({ status, json });
      });
    const ok = (result, delay) => reply(200, { status: "ok", result }, delay);
    const context = { age: 30, dependents: null, has_children: true, years_until_funds_needed: null, risk_tolerance: null };
    const needs = { income_protection: true, debt_protection: null, medical_protection: true, critical_illness: true };
    const aiResult = {
      goals: [
        { type: "家庭保障", priority: 1, confidence: 0.97, reason: "希望發生意外時家人仍然有收入" },
        { type: "醫療保障", priority: 2, confidence: 0.9, reason: "希望補足醫療保障" },
        { type: "危疾保障", priority: 3, confidence: 0.85, reason: "希望補足危疾保障" },
      ],
      extracted_context: context,
      needs,
      unknowns: ["子女人數", "現有保障"],
    };

    const panel = page.locator(".needs-analysis");
    const textarea = panel.locator("textarea");
    const analyze = panel.locator(".analysis-actions button");
    const alert = panel.locator(".field-error");
    const review = panel.locator(".analysis-review");
    const confirm = review.getByRole("button", { name: "確認套用" });
    const goalsField = page.locator(".field", { has: page.locator('label:text-is("目標（按優先次序）")') });
    const goals = async () =>
      (await goalsField.locator(".chips li").allInnerTexts()).map((t) => t.replace(/\s+|×/g, "").replace(/^\d+/, ""));
    const age = () => field(page, AGE).locator("input").inputValue();
    const focusedLabel = () =>
      page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent?.trim());
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const unchanged = async (step) => {
      const now = await goals();
      check(same(now, ["醫療保障"]) && (await age()) === "29", `${viewport}/ai: client changed ${step}: ${now} age ${await age()}`);
    };
    const runAnalysis = async () => {
      await analyze.click();
      return eventually(() => review.isVisible(), 3000);
    };

    // Empty input is handled locally.
    await analyze.click();
    check((await textOf(alert)).includes("請先輸入"), `${viewport}/ai: empty input not reported`);
    check(calls === 0, `${viewport}/ai: empty input reached the API`);

    // Loading, then review; nothing is applied yet.
    await textarea.fill("我剛有小朋友，希望如果我發生意外，家人仍然有收入，同時想補足醫療和危疾保障。");
    check((await alert.count()) === 0, `${viewport}/ai: empty-input error not cleared after typing`);
    ok(aiResult, 600);
    await analyze.click();
    check(
      await eventually(async () => (await analyze.isDisabled()) && (await analyze.innerText()).includes("分析中")),
      `${viewport}/ai: no loading state`,
    );
    check(await eventually(() => review.isVisible(), 3000), `${viewport}/ai: review not shown`);
    check(
      await eventually(() => page.evaluate(() => document.activeElement?.closest(".analysis-review") != null)),
      `${viewport}/ai: focus not moved to review`,
    );
    const reviewText = await review.innerText();
    for (const text of ["家庭保障", "危疾保障", "已在目標中", "有子女", "希望保障家庭收入", "受養人數目記錄為 0 人", "與現有記錄不同", "子女人數"]) {
      check(reviewText.includes(text), `${viewport}/ai: review lacks "${text}"`);
    }
    await unchanged("before confirmation");

    if (viewport === "phone") {
      const right = await panel.evaluate(
        (el) => Math.max(...[el, ...el.querySelectorAll("*")].map((e) => e.getBoundingClientRect().right)) - document.documentElement.clientWidth,
      );
      check(right <= 0, `phone/ai: review overflows by ${right}px`);
      const small = await panel.evaluate(
        (el, min) =>
          [...el.querySelectorAll("button:not(:disabled), textarea")]
            .filter((b) => {
              const r = b.getBoundingClientRect();
              return r.width < min || r.height < min;
            })
            .map((b) => b.getAttribute("aria-label") || b.textContent.trim()),
        MIN_HIT,
      );
      check(small.length === 0, `phone/ai: controls under ${MIN_HIT}px: ${small.join(", ")}`);
    } else {
      await checkLayout(page, `${viewport}/ai-review`);
    }
    await mkdir(outDir, { recursive: true });
    await review.screenshot({ path: `${outDir}${viewport}-ai-review.png` });

    // Cancel leaves the client unchanged and returns focus to the text.
    await review.getByRole("button", { name: "取消" }).click();
    check((await review.count()) === 0, `${viewport}/ai: review still shown after cancel`);
    check(await textarea.evaluate((el) => el === document.activeElement), `${viewport}/ai: focus not returned after cancel`);
    await unchanged("after cancel");

    // Editing the text after analysis blocks confirmation until it is analysed again.
    ok(aiResult);
    check(await runAnalysis(), `${viewport}/ai: re-analysis did not show review`);
    await textarea.fill("我剛有小朋友，想補足醫療保障。");
    check(await review.locator(".stale-notice").isVisible(), `${viewport}/ai: no stale notice after editing`);
    check(await confirm.isDisabled(), `${viewport}/ai: confirm enabled for stale result`);
    ok(aiResult);
    await analyze.click();
    check(
      await eventually(async () => (await review.locator(".stale-notice").count()) === 0 && (await confirm.isEnabled())),
      `${viewport}/ai: re-analysis did not clear stale state`,
    );

    // Keyboard only: untick 危疾保障, tick the age change, confirm.
    const tabTo = async (label) => {
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press("Tab");
        if ((await focusedLabel()) === label) return true;
      }
      return false;
    };
    await review.locator("h3").focus();
    check(await tabTo("加入 AI 識別目標 危疾保障"), `${viewport}/ai: cannot tab to 危疾保障`);
    await page.keyboard.press("Space");
    const critical = review.getByRole("checkbox", { name: "加入 AI 識別目標 危疾保障" });
    check((await critical.getAttribute("aria-checked")) === "false", `${viewport}/ai: Space did not untick goal`);
    check(await tabTo("以描述更新 年齡"), `${viewport}/ai: cannot tab to age change`);
    await page.keyboard.press("Space");
    check(await tabTo("確認套用"), `${viewport}/ai: cannot tab to 確認套用`);
    await page.keyboard.press("Enter");
    check(same(await goals(), ["醫療保障", "家庭保障"]), `${viewport}/ai: confirmed goals ${await goals()}`);
    check((await age()) === "30", `${viewport}/ai: ticked age change not applied (${await age()})`);
    const notice = await textOf(panel.locator(".analysis-notice"));
    check(notice.includes("新增 1 個目標、更新 1 項資料") && notice.includes("未確認為最接近生日投保年齡"), `${viewport}/ai: applied notice "${notice}"`);
    check(await textarea.evaluate((el) => el === document.activeElement), `${viewport}/ai: focus not returned after confirm`);
    // #5: the applied age is not the age nearest birthday until confirmed; matching waits for it.
    check(await ageConfirm(page).isVisible(), `${viewport}/ai: applied age not marked unconfirmed`);
    await tab(page, "候選比較");
    const compareView = page.locator(".content > div:not([hidden])");
    check(await eventually(async () => (await compareView.innerText()).includes("投保年齡未確認為最接近生日計算"), 3000), `${viewport}/ai: matching ran on an unconfirmed age`);
    check((await page.locator(".match-card").count()) === 0, `${viewport}/ai: candidates shown for an unconfirmed age`);
    await page.getByRole("button", { name: "前往確認投保年齡" }).click();
    check(await eventually(() => ageConfirm(page).isVisible(), 3000), `${viewport}/ai: 前往確認投保年齡 did not return to the age`);
    await ageConfirm(page).getByRole("button", { name: CONFIRM_AGE }).click();
    check((await ageConfirm(page).count()) === 0, `${viewport}/ai: confirmation kept after confirming`);
    await tab(page, "候選比較");
    check(await eventually(async () => (await page.locator(".match-card").count()) > 0, 3000), `${viewport}/ai: no matching after the age was confirmed`);
    await tab(page, "客戶資料");

    // Goals already present are never added twice; earlier goals keep their priority.
    ok(aiResult);
    check(await runAnalysis(), `${viewport}/ai: third analysis did not show review`);
    await confirm.click();
    const settled = ["醫療保障", "家庭保障", "危疾保障"];
    check(same(await goals(), settled), `${viewport}/ai: after second confirm ${await goals()}`);
    ok(aiResult);
    check(await runAnalysis(), `${viewport}/ai: fourth analysis did not show review`);
    check(await confirm.isDisabled(), `${viewport}/ai: confirm enabled with nothing new to apply`);
    await review.getByRole("button", { name: "取消" }).click();

    // Every failure is reported and leaves the client untouched.
    const failure = async (setup, message, label) => {
      setup();
      await analyze.click();
      check(
        await eventually(async () => (await textOf(alert)).includes(message), 3000),
        `${viewport}/ai: ${label} not reported: ${await textOf(alert)}`,
      );
      check((await review.count()) === 0 && same(await goals(), settled), `${viewport}/ai: ${label} changed the client`);
    };
    await failure(() => reply(502, { status: "error", error: "provider_error" }), "暫時未能完成", "provider error");
    await failure(() => reply(503, { status: "error", error: "not_configured" }), "未啟用 AI 分析", "not configured");
    await failure(
      () => ok({ ...aiResult, goals: [{ type: "投資相連保障", priority: 1, confidence: 0.9, reason: "" }] }),
      "不在選項內",
      "non-canonical goal",
    );
    await failure(() => ok({ goals: "家庭保障" }), "格式不符合要求", "malformed result");
    await failure(() => replies.push((route) => route.abort()), "暫時未能完成", "network error");

    // No recognisable need: shown as such, nothing to confirm.
    const nulls = (obj) => Object.fromEntries(Object.keys(obj).map((k) => [k, null]));
    ok({ goals: [], extracted_context: nulls(context), needs: nulls(needs), unknowns: ["保障需要"] });
    check(await runAnalysis(), `${viewport}/ai: no-need result not shown`);
    check((await review.innerText()).includes("未能從描述中識別保險需要"), `${viewport}/ai: no-need message missing`);
    check(await confirm.isDisabled(), `${viewport}/ai: confirm enabled with no need`);
    check(same(await goals(), settled), `${viewport}/ai: no-need result changed goals`);

    // #54: a temporary auth outage keeps the session; a disabled account ends it and blocks the app.
    await failure(() => reply(503, { status: "error", error: "auth_unavailable" }), "暫時未能完成", "auth unavailable");
    check(await page.locator(".topbar").isVisible(), `${viewport}/ai: auth_unavailable left the app`);
    reply(403, { status: "error", error: "account_disabled" });
    await analyze.click();
    check(await eventually(async () => (await textOf(page.locator(".auth-message"))).includes("帳戶已停用"), 3000), `${viewport}/ai: disabled account not blocked`);
    check((await page.locator(".topbar").count()) === 0, `${viewport}/ai: app still shown after account_disabled`);
    check((await authKeys(page)).length === 0, `${viewport}/ai: session kept after account_disabled`);
    await page.close();
  }

  // 5. Presentation shows only the client's own entries and fixed wording: the unreviewed mark, no adviser-only
  //    observation text and no product.
  for (const profile of Object.keys(PROFILES)) {
    const page = await open(browser, "desktop", profile, url, { catalog: () => ({ status: 200, json: { status: "ok", result: CATALOG.usable } }) });
    await tab(page, "候選比較");
    await eventually(() => page.locator(".match-card, .flag-warn").first().isVisible(), 3000);
    await page.getByRole("button", { name: "客戶展示" }).click();
    check((await page.locator(".presentation-gate").innerText()).includes("內容尚未經理覆核"), `${profile}: presentation opened without the review gate`);
    await page.getByRole("button", { name: /明白/ }).click();
    const text = await page.locator(".presentation").innerText();
    check(text.includes("內容未經經理覆核"), `${profile}: presentation lacks the unreviewed mark`);
    const internal = ["客戶已確認", "不能視為", "不能推斷", "保費預算高於每月盈餘", "合成測試產品", "合成證據", "初步條件符合", "資金流動性"];
    const leaked = internal.filter((line) => text.includes(line));
    check(leaked.length === 0, `${profile}: presentation shows adviser-only text: ${leaked.join(" / ")}`);
    await page.close();
  }

  // 8. Product matching (#64, #81): the real catalogue state, never a demo result. The profile goes to the server, which
  //    matches it on its own catalogue; the request carries the Bearer token and the profile only.
  {
    const page = await open(browser, "ipad-portrait", "family");
    await tab(page, "候選比較");
    const compare = page.locator(".content > div:not([hidden])");
    check(await eventually(async () => (await compare.innerText()).includes("目前沒有可用於配對的產品"), 3000), "match/none: no-product state not shown");
    check((await page.locator(".match-card").count()) === 0, "match/none: a product card was shown");
    check((await page.locator(".coverage-table tbody tr").count()) === CATALOG.none.products.length, "match/none: coverage rows do not follow the catalogue");
    check((await compare.innerText()).includes("目錄共 2 款產品，可用於配對 0 款"), "match/none: coverage counts not from the reply");
    const request = page.catalogRequests[0];
    const sent = request ? JSON.parse(request.postData() ?? "null") : null;
    check(request?.method() === "POST" && Object.keys(sent ?? {}).join() === "client", "match: request is not a POST of the profile alone");
    check(sent?.client?.age === 38 && sent.client.age_basis === "age_nearest_birthday" && sent.client.goals.join() === "人壽保障,家庭保障", "match: request does not carry the profile on screen");
    check(request?.headers().authorization === `Bearer ${ACCESS_TOKEN}`, "match: request without the Bearer token");
    check(new URL(request.url()).search === "", "match: request carries a query string");
    await page.screenshot({ path: `${outDir}ipad-portrait-compare-none.png`, fullPage: true });

    for (const [reply, message, label] of [
      [{ status: 503, json: { status: "error", error: "not_configured" } }, "未設定產品目錄連線", "not configured"],
      [{ status: 503, json: { status: "error", error: "unavailable" } }, "暫時未能讀取產品目錄", "unavailable"],
      ["abort", "暫時未能讀取產品目錄", "network error"],
      [{ status: 200, json: { status: "ok", result: { products: [{ slug: "x" }] } } }, "格式不符合要求", "malformed"],
    ]) {
      page.catalog = () => reply;
      await page.getByRole("button", { name: "重新產生推薦" }).click();
      check(await eventually(async () => (await compare.innerText()).includes(message), 3000), `match/${label}: message not shown`);
      check((await page.locator(".match-card, .coverage-table, .confirm-card").count()) === 0, `match/${label}: stale or demo content shown`);
    }

    page.catalog = () => ({ status: 200, json: { status: "ok", result: CATALOG.usable } });
    await page.getByRole("button", { name: "重新產生推薦" }).click();
    const card = page.locator(".match-card").first();
    check(await eventually(() => card.isVisible(), 3000), "match/usable: no product card");
    await card.locator("summary", { hasText: "配對核對詳情" }).click(); // the full check list, with every source
    const cardText = await card.innerText();
    for (const text of ["合成測試產品 1", "SYN-TERM (01/2026)", "合成證據：投保年齡 18 至 60 歲", "第 3 頁", "需確認", "未經正式報價，保費及負擔能力尚未評估", "居住要求", "待核驗", "尚未經人工覆核或機器核驗",
      "依機器核驗政策發佈", "機器核驗（政策 mv-1", "人工覆核", "並非適合購買、核保通過"]) {
      check(cardText.includes(text), `match/usable: card lacks "${text}"`);
    }
    check(!/HKD \d|USD \d|[%％]/.test(cardText), "match/usable: a premium, amount or percentage shown");
    // #5: the verification wording follows the real gate (human review or machine verification, never "manager approved").
    const note = await compare.innerText();
    check(note.includes("機器核驗不是經理批准") && !note.includes("只使用已人工核准"), "match/usable: verification wording does not follow the gate");
    check(note.includes("與已記錄目標無關：合成測試產品 2"), "match/usable: savings product not listed apart for life goals");
    // #5: the typed age is the age nearest birthday, the same basis as product 1: compared, citing the age-basis fact in
    // its own block with its machine verification.
    let requests = page.catalogRequests.length;
    const entryCheck = card.locator("li.check", { has: page.locator("strong", { hasText: /^投保年齡$/ }) });
    check((await entryCheck.innerText()).includes("雙方均按最接近生日年齡"), "match/basis: same basis not compared");
    const basisBlock = entryCheck.getByRole("list", { name: "年齡計算方式 的來源", exact: true }).locator("xpath=..");
    const basisText = await basisBlock.innerText();
    for (const text of ["年齡計算方式", "按最接近生日年齡計算", "合成證據：年齡指最接近生日之年齡", "機器核驗（政策 mv-1"]) {
      check(basisText.includes(text), `match/basis: age-basis block lacks "${text}"`);
    }
    check(!basisText.includes("合成證據：投保年齡"), "match/basis: age-basis block includes the entry-age fact");
    check(cardText.includes("年齡按本次面談記錄；投保年齡仍須由保險公司確認。"), "match/basis: age limitation missing");
    check((await compare.innerText()).includes("候選產品（初步配對）"), "match: candidates not called a preliminary match");
    // Products that still need confirmation are grouped apart from ones meeting every checked condition.
    check((await compare.innerText()).includes("需確認：先補資料或確認後再討論，不可視為符合（2）"), "match/groups: needs-confirmation group missing");
    check(!(await compare.innerText()).includes("可優先討論：已檢查的配對條件全部符合"), "match/groups: an eligible group without an eligible product");
    // Both life products serve the first goal and nothing tells them apart: one tied group, said so.
    check((await compare.innerText()).includes("沒有證據區分優劣，並列"), "match/groups: tied products not stated as tied");
    // A product counted on another basis: not compared, both bases named, kept as 需確認.
    const other = page.locator(".match-card", { hasText: "合成測試產品 3" });
    await other.locator("summary", { hasText: "配對核對詳情" }).click();
    const otherEntry = other.locator("li.check", { has: page.locator("strong", { hasText: /^投保年齡$/ }) });
    const otherText = await otherEntry.innerText();
    check(otherText.includes("計算方式不同") && otherText.includes("實際年齡（已滿周歲）") && otherText.includes("最接近生日年齡"), "match/basis: a different basis was compared");
    check((await other.locator(".badge").innerText()).trim() === "需確認", "match/basis: a different basis is not 需確認");
    await checkLayout(page, "ipad-portrait/match");
    await page.screenshot({ path: `${outDir}ipad-portrait-compare-results.png`, fullPage: true });

    // An age outside product 1's range on the same basis: 不符合; product 3 cannot be compared, so it stays 需確認.
    await tab(page, "客戶資料");
    await field(page, AGE).locator("input").fill("70");
    await tab(page, "候選比較");
    check(await eventually(async () => (await compare.innerText()).includes("不符合已覆核條件（1）"), 3000), "match/ineligible: product 1 not excluded at 70");
    check(await eventually(async () => (await other.isVisible()) && (await textOf(otherEntry)).includes("計算方式不同"), 3000),
      `match/ineligible: a product on another basis was excluded (cards ${await other.count()}, visible ${await other.isVisible()}, entry "${(await textOf(otherEntry)).slice(0, 120)}")`);
    // One new request for the edited profile, sent when the tab is shown again (none while typing on the form).
    check(page.catalogRequests.length === requests + 1, `match: ${page.catalogRequests.length - requests} requests after one edit`);

    // Clearing the age removes the results at once and leads back to the age field.
    await tab(page, "客戶資料");
    await field(page, AGE).locator("input").fill("");
    await tab(page, "候選比較");
    check(await eventually(async () => (await compare.innerText()).includes("未填寫受保人投保年齡（最接近生日）"), 3000), "match/gate: missing age not stated");
    check((await page.locator(".match-card").count()) === 0, "match/gate: results kept after the age was cleared");
    await page.getByRole("button", { name: "前往填寫投保年齡" }).click();
    check(await eventually(() => page.evaluate(() => document.activeElement?.closest("#age-field") != null), 3000), "match/gate: the age field is not focused");
    // 0 is an age, not a blank.
    await field(page, AGE).locator("input").fill("0");
    await tab(page, "候選比較");
    check(await eventually(async () => (await page.locator(".match-card").count()) > 0, 3000), "match/gate: age 0 treated as blank");
    // A rejected entry on a blank field records nothing, so there is still nothing to match.
    await tab(page, "客戶資料");
    await field(page, AGE).locator("input").fill("");
    await field(page, AGE).locator("input").fill("-5");
    check((await field(page, AGE).innerText()).includes("不可輸入負數"), "match/gate: invalid age not rejected");
    await tab(page, "候選比較");
    check(await eventually(async () => (await compare.innerText()).includes("未填寫受保人投保年齡（最接近生日）"), 3000), "match/gate: matched on a rejected age");
    check((await page.locator(".match-card").count()) === 0, "match/gate: candidates shown for a rejected age");

    // No candidate at all: product 1 alone and an age outside its range. Stated as such; nothing is relaxed.
    await tab(page, "客戶資料");
    await field(page, AGE).locator("input").fill("70");
    page.catalog = () => ({ status: 200, json: { status: "ok", result: CATALOG.single } });
    await tab(page, "候選比較");
    await page.getByRole("button", { name: "重新產生推薦" }).click();
    check(await eventually(async () => (await compare.innerText()).includes("沒有符合已記錄目標及已覆核條件的候選產品"), 3000), "match/ineligible: empty result not stated");
    requests = page.catalogRequests.length;

    // Logout (#64): back to the login page, and nothing of the catalogue or the interview stays on screen or is read
    // again; a reload stays on the login page.
    await page.getByRole("button", { name: "登出", exact: true }).click();
    check(await eventually(() => page.locator(".auth-card form").isVisible(), 3000), "match/logout: login page not shown");
    const afterLogout = await page.locator("body").innerText();
    for (const text of ["合成測試產品", "合成證據", "目錄覆蓋", "候選產品"]) check(!afterLogout.includes(text), `match/logout: "${text}" still on screen`);
    check((await page.locator(".match-card, .coverage-table, .content").count()) === 0, "match/logout: app content still rendered");
    await page.reload({ waitUntil: "networkidle" });
    check(await page.locator(".auth-card form").isVisible(), "match/logout: reload left the login page");
    check(page.catalogRequests.length === requests, "match/logout: catalogue read after logout");
    await page.close();
  }

  // 9. Long-term product, time frame unknown (#5): an unknown liquidity check with the cited product fact, never 初步條件符合.
  {
    const page = await open(browser, "desktop", null, url, { catalog: () => ({ status: 200, json: { status: "ok", result: CATALOG.usable } }) });
    await fillProfile(page, { numbers: { [AGE]: "45" }, goals: ["儲蓄增值"] });
    await tab(page, "候選比較");
    const card = page.locator(".match-card", { hasText: "合成測試產品 2" });
    check(await eventually(() => card.isVisible(), 3000), "match/liquidity: no savings card");
    const text = await card.innerText();
    for (const expected of ["資金流動性", "客戶幾年後需要動用資金未知", "只供說明，不作篩選", "需確認", "未經正式報價，保費及負擔能力尚未評估"]) {
      check(text.includes(expected), `match/liquidity: card lacks "${expected}"`);
    }
    // The liquidity_risk fact's own block (its source list, labelled by the fact, and the wrapper with its name), inside
    // the 資金流動性 check: name, evidence, page and basis must all be there, so the entry-age fact cannot satisfy it.
    const sources = card.getByRole("list", { name: "流動性風險 的來源", exact: true });
    check((await sources.count()) === 1, "match/liquidity: no source list of its own for the liquidity_risk fact");
    const block = sources.locator("xpath=..");
    const blockText = await block.innerText();
    for (const expected of ["流動性風險", "核驗：人工覆核", "合成證據：提早退保可能取回少於已繳保費", "第 7 頁"]) {
      check(blockText.includes(expected), `match/liquidity: liquidity_risk block lacks "${expected}"`);
    }
    check(!blockText.includes("投保年齡"), "match/liquidity: liquidity_risk block includes the entry-age fact");
    check((await sources.locator("xpath=ancestor::li[contains(@class, 'reason')][1]").innerText()).includes("資金流動性"), "match/liquidity: liquidity_risk fact not on the 資金流動性 item");
    check(!text.includes("一般需求分析提示"), "match/liquidity: a sourced check shown as a general prompt");
    check((await card.locator(".badge").innerText()).trim() === "需確認", "match/liquidity: badge is not 需確認");
    // #5: product 2 records no age basis, so its entry age is not compared either.
    check(text.includes("沒有已核驗的產品年齡計算方式"), "match/liquidity: a product without an age basis was compared");
    // The full check list names the unknown time frame as 資料不足.
    await card.locator("summary", { hasText: "配對核對詳情" }).click();
    check((await card.locator("li.check", { hasText: "資金流動性" }).innerText()).includes("資料不足"), "match/liquidity: check not 資料不足");
    await page.close();
  }
  // 10. Needs-based recommendation (#81), on desktop and both iPad orientations: the needs, the order and why, and
  //     every reason in the adviser preview; products reach the client screen only after the adviser confirms that exact
  //     result, by keyboard; the client screen shows plain reasons and no internal detail. On desktop also: any change
  //     of profile or catalogue drops the confirmation, and a reply that does not follow from its catalogue is refused.
  for (const viewport of ["desktop", "ipad-landscape", "ipad-portrait"]) {
    const page = await open(browser, viewport, "rec", url, { catalog: () => ({ status: 200, json: { status: "ok", result: CATALOG.rich } }) });
    const label = `${viewport}/recommend`;
    const compare = page.locator(".content > div:not([hidden])");
    const confirmButton = page.getByRole("button", { name: "我已檢查以上內容，確認可展示給客戶" });
    const confirmedBadge = page.locator(".confirm-card .badge", { hasText: "顧問已確認展示" });
    const openPresentation = async () => {
      await page.getByRole("button", { name: "客戶展示", exact: true }).focus();
      await page.keyboard.press("Enter");
      await page.locator(".presentation-gate").waitFor();
      const gate = await page.locator(".presentation-gate").innerText();
      await page.keyboard.press("Tab"); // from 返回工作台 (focused on open) to the gate's first action
      await page.keyboard.press("Enter");
      await page.locator(".presentation-body").waitFor();
      return { gate, body: await page.locator(".presentation").innerText() };
    };
    const closePresentation = async () => {
      await page.keyboard.press("Escape");
      check(await eventually(async () => (await page.locator(".presentation").count()) === 0), `${label}: Escape did not close the presentation`);
    };

    await tab(page, "候選比較");
    check(await eventually(() => page.locator(".confirm-card").isVisible(), 3000), `${label}: no confirmation card`);
    const text = await compare.innerText();
    for (const expected of [
      "需求重點", "客戶目標（按記錄次序）", "家庭責任", "財務安排", "現有保障未確認：不能視為沒有保障", "每月結餘 HKD 18,000／月", "不是購買門檻",
      "可優先討論：已檢查的配對條件全部符合（1）", "對應客戶排第 1 位的目標「危疾保障」", "需確認：先補資料或確認後再討論，不可視為符合（3）",
      "對應客戶排第 2 位的目標「人壽保障」", "沒有證據區分優劣，並列", "類別層面的相關", "規則：", "依據：受養人數目＝2 人", "未經正式報價",
      "這是顧問確認展示，不是經理覆核", "SYN-CI (01/2026)",
    ]) check(text.includes(expected), `${label}: preview lacks "${expected}"`);
    check((await page.locator(".match-card").first().getAttribute("aria-label")) === "合成測試產品 4", `${label}: the product meeting every check is not first`);
    check(!/保費為|回報率|保證回報|保本|保障缺口為|應買保額為/.test(text), `${label}: preview states a premium, return, guarantee or gap`);
    await checkLayout(page, `${label}/preview`);
    await page.screenshot({ path: `${outDir}${viewport}-compare-recommendation.png`, fullPage: true });

    // Not confirmed yet: the client screen shows no product.
    let shown = await openPresentation();
    check(!shown.gate.includes("顧問已確認展示的產品方向"), `${label}: gate mentions products before confirmation`);
    check((await page.locator(".client-candidate").count()) === 0 && shown.body.includes("現階段不會展示產品"), `${label}: products shown before confirmation`);
    await closePresentation();

    // Confirm by keyboard, then present.
    await confirmButton.focus();
    await page.keyboard.press("Enter");
    check(await eventually(() => confirmedBadge.isVisible()), `${label}: confirmation not shown`);
    shown = await openPresentation();
    check(shown.gate.includes("顧問已確認展示的產品方向") && shown.gate.includes("未經經理覆核"), `${label}: gate does not say what is shown`);
    for (const expected of [
      "團隊試用原型・內容未經經理覆核・產品方向經顧問確認展示", "我們對您需要的理解", "您最希望先處理的是「危疾保障」，其次是「人壽保障」，然後是「儲蓄增值」",
      "您有 2 位需要照顧或供養的家人", "現階段未能判斷任何產品是否在預算之內", "查看您提供的資料",
      "產品介紹", "資料來自產品冊子（SYN-CI (01/2026)）", "產品類型：危疾保障產品", "保障至受保人 100 歲", "小冊子載明的主要特色",
      "涵蓋多達 123 種危疾及疾病", "獲支付嚴重危疾或級別二深切治療保障賠償後，豁免基本計劃所有未來保費",
      "只適用於簽發時受保人 50 歲以下的標準保單", "值得與您討論的理由", "您把危疾保障列為第 1 位目標；小冊子載明此產品涵蓋的疾病範圍",
      "這只是類別上的相關", "取捨與待確認", "查看小冊子原文",
      "建議先討論的方向", "第 1 位：危疾保障", "第 2 位：人壽保障", "可以一起了解的產品", "合成測試產品 4", "與您排第 1 位的目標「危疾保障」相關",
      "已核對的基本投保條件（例如投保年齡）沒有發現不符；這不代表已適合購買", "排列不分先後", "仍有事項需要確認，現階段不代表適合您",
      "我們會先了解您現有的保障，避免重複投保", "資料來源：合成測試產品 4（產品版本 SYN-CI (01/2026)）・產品冊子第 2、4、10、14、18、19、22 頁",
      "還有哪些事項需確認", "並非最終建議", "保費要以保險公司的正式報價為準",
    ]) check(shown.body.includes(expected), `${label}: client screen lacks "${expected}"`);
    const leaked = [SYN_SHA.slice(0, 12), "SHA", "機器核驗", "人工覆核", "mv-1", "合成證據", "初步條件符合", "needs_confirmation", "規則", "類別層面",
      "goal_category", "check_open", "經理已批准", "經理批准", "不當作 0", "依據："].filter((word) => shown.body.includes(word));
    check(leaked.length === 0, `${label}: client screen shows internal content: ${leaked.join(" / ")}`);
    check(!shown.body.includes("您每月大約有") && (await page.locator(".pfacts").isVisible()) === false, `${label}: the questionnaire is repeated outside the expandable section`);
    for (const id of ["0403", "0405", "0407"]) check(!shown.body.includes(id), `${label}: a fact id reached the client screen`);
    // The brochure's own words and the entries open from the keyboard; still no SHA-256 or verification detail.
    const quotes = page.locator(".client-candidate", { hasText: "合成測試產品 4" }).locator(".client-quotes > summary");
    await quotes.focus();
    await page.keyboard.press("Enter");
    const quoteText = await page.locator(".client-candidate", { hasText: "合成測試產品 4" }).locator(".client-quotes").innerText();
    check(quoteText.includes("第 2 頁") && quoteText.includes("合成證據：涵蓋多達123種危疾及疾病") && quoteText.includes("第 19 頁"), `${label}: brochure quotes not shown on expanding`);
    check(!quoteText.includes(SYN_SHA.slice(0, 12)) && !/SHA|核驗/.test(quoteText), `${label}: quotes show verification detail`);
    await page.locator(".client-data > summary").focus();
    await page.keyboard.press("Enter");
    check(await eventually(() => page.locator(".pfacts").isVisible()), `${label}: entries do not expand from the keyboard`);
    check(!/保費為|回報率|保證回報|保本|核保通過|最適合/.test(shown.body), `${label}: client screen states a premium, return, guarantee or suitability`);
    // Risk wording stays within the sources: product 2 cites a liquidity fact, so the documents are named, nothing more.
    check(shown.body.includes("產品文件載有提早退保或流動性相關的說明") && !/少於已繳保費|有損失|實際可取回/.test(shown.body), `${label}: client liquidity wording goes beyond the source`);
    const order = await page.locator(".client-candidate h3").allInnerTexts();
    check(order[0] === "合成測試產品 4" && order.length === 4, `${label}: client order ${order.join(", ")}`);
    await checkLayout(page, `${label}/presentation`);
    // The presentation is a fixed overlay with its own scroll: viewport shots, at the top and at the products.
    await page.locator(".client-data > summary").click(); // close the entries again for the top shot
    await page.locator(".presentation").evaluate((el) => el.scrollTo(0, 0));
    await page.screenshot({ path: `${outDir}${viewport}-presentation-recommendation.png` });
    await page.locator(".client-candidate").first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${outDir}${viewport}-presentation-recommendation-products.png` });
    await closePresentation();

    if (viewport === "desktop") {
      // A profile edit drops the confirmation at once: the client screen loses the products before any new request.
      const requests = page.catalogRequests.length;
      await tab(page, "客戶資料");
      await field(page, "每月開支").locator("input").fill("43,000");
      shown = await openPresentation();
      check((await page.locator(".client-candidate").count()) === 0, "recommend/edit: products still shown after a profile edit");
      await closePresentation();
      check(page.catalogRequests.length === requests, "recommend/edit: a request was sent while editing");
      await tab(page, "候選比較");
      check(await eventually(async () => page.catalogRequests.length === requests + 1 && (await confirmButton.isVisible()), 3000), "recommend/edit: not regenerated, or still confirmed");
      check((await confirmedBadge.count()) === 0, "recommend/edit: confirmation survived a profile edit");

      // A new catalogue version drops it too.
      await confirmButton.click();
      check(await eventually(() => confirmedBadge.isVisible()), "recommend/version: could not confirm");
      page.catalog = () => ({ status: 200, json: { status: "ok", result: CATALOG.richNewVersion } });
      await page.getByRole("button", { name: "重新產生推薦" }).click();
      check(await eventually(async () => (await compare.innerText()).includes("SYN-CI (02/2026)"), 3000), "recommend/version: new version not shown");
      check((await confirmedBadge.count()) === 0 && (await confirmButton.isVisible()), "recommend/version: confirmation survived a catalogue change");
      shown = await openPresentation();
      check((await page.locator(".client-candidate").count()) === 0, "recommend/version: products shown for an unconfirmed result");
      await closePresentation();

      // A reply that does not follow from its own catalogue (a candidate moved up) is refused as a whole.
      page.tamper = (result) => {
        const moved = result.outcome?.recommendation?.candidates.find((c) => c.group === "confirm_first");
        if (moved) moved.group = "discuss";
      };
      await page.getByRole("button", { name: "重新產生推薦" }).click();
      check(await eventually(async () => (await compare.innerText()).includes("推薦結果與伺服器提供的目錄不一致"), 3000), "recommend/tamper: inconsistent reply accepted");
      check((await page.locator(".match-card, .confirm-card").count()) === 0, "recommend/tamper: content shown from a refused reply");
      page.tamper = null;

      // The server refusing the profile is stated, with nothing shown.
      page.catalog = () => ({ status: 400, json: { status: "error", error: "bad_request" } });
      await page.getByRole("button", { name: "重新產生推薦" }).click();
      check(await eventually(async () => (await compare.innerText()).includes("伺服器未接受本次客戶資料格式"), 3000), "recommend/bad_request: message not shown");
    }
    await page.close();
    console.log(`checked ${label}`);
  }

  // 11. Re-checks before confirming and before presenting (#81 review). The catalogue is read again through
  //     POST /api/recommendation at both moments, and only then: the same result stands, a changed one (version or
  //     source SHA-256) revokes the confirmation and must be checked and confirmed again, a failure revokes it, and an
  //     edit, a slow reply or repeated clicks never bring an old confirmation or old products back.
  for (const viewport of ["desktop", "ipad-portrait"]) {
    const label = `${viewport}/recheck`;
    const richReply = () => ({ status: 200, json: { status: "ok", result: CATALOG.rich } });
    const page = await open(browser, viewport, "rec", url, { catalog: richReply });
    const compare = page.locator(".content > div:not([hidden])");
    const confirmButton = page.getByRole("button", { name: "我已檢查以上內容，確認可展示給客戶" });
    const confirmedBadge = page.locator(".confirm-card .badge", { hasText: "顧問已確認展示" });
    const presentButton = page.getByRole("button", { name: "客戶展示", exact: true });
    const notice = page.locator("#recommendation-notice");
    const presentationOpen = () => page.locator(".presentation").count().then((n) => n > 0);
    const productsShown = () => page.locator(".client-candidate").count().then((n) => n > 0);
    const requests = () => page.catalogRequests.length;
    const confirm = async () => {
      await confirmButton.click();
      check(await eventually(() => confirmedBadge.isVisible(), 3000), `${label}: could not confirm`);
    };
    const exit = async () => {
      await page.getByRole("button", { name: "返回工作台" }).click();
      check(await eventually(async () => !(await presentationOpen())), `${label}: presentation did not close`);
    };

    await tab(page, "候選比較");
    check(await eventually(() => confirmButton.isVisible(), 3000), `${label}: no confirm button`);

    // Confirm: one re-check; the same result is confirmed.
    let before = requests();
    await confirm();
    check(requests() === before + 1, `${label}/confirm-same: ${requests() - before} requests for one confirmation`);

    // Present: one re-check; the same result opens with products (the read time differs, the fingerprint does not).
    page.catalog = () => ({ status: 200, json: { status: "ok", result: { ...CATALOG.rich, generated_at: "2026-10-08T10:30:00Z" } } });
    before = requests();
    await presentButton.click();
    await page.getByRole("button", { name: /明白/ }).click();
    check(await eventually(productsShown, 3000), `${label}/present-same: products not shown`);
    check(requests() === before + 1, `${label}/present-same: ${requests() - before} requests for one opening`);
    await exit();
    check(await confirmedBadge.isVisible(), `${label}/present-same: confirmation lost on an unchanged result`);

    // Present after the catalogue changed (a new version): nothing opens, the confirmation is revoked, the new result
    // is on screen and needs a new check; it is not confirmed for the adviser.
    page.catalog = () => ({ status: 200, json: { status: "ok", result: CATALOG.richNewVersion } });
    await presentButton.click();
    check(await eventually(() => notice.isVisible(), 3000), `${label}/present-changed: no notice`);
    check((await notice.innerText()).includes("之前的確認已撤銷"), `${label}/present-changed: notice does not say the confirmation was revoked`);
    check(!(await presentationOpen()), `${label}/present-changed: presentation opened`);
    check(await eventually(async () => (await compare.innerText()).includes("SYN-CI (02/2026)"), 3000), `${label}/present-changed: new result not shown`);
    check((await confirmedBadge.count()) === 0 && (await confirmButton.isVisible()), `${label}/present-changed: new result confirmed automatically`);
    if (viewport === "ipad-portrait") await page.screenshot({ path: `${outDir}${viewport}-recheck-changed.png` });
    await checkLayout(page, `${label}/changed`);
    // Presenting now shows no product: the new result is not confirmed.
    await presentButton.click();
    await page.getByRole("button", { name: /明白/ }).click();
    check(!(await productsShown()), `${label}/present-changed: products shown for the unconfirmed new result`);
    await exit();

    // Confirm after the catalogue changed again (a source document's SHA-256): not confirmed, new result shown.
    await confirm(); // the 02/2026 result, unchanged since
    const resourced = structuredClone(CATALOG.richNewVersion);
    resourced.products[3].facts[0].citations[0].sha256 = "f".repeat(64);
    page.catalog = () => ({ status: 200, json: { status: "ok", result: resourced } });
    await page.getByRole("button", { name: "撤回確認" }).click();
    await confirmButton.click();
    check(await eventually(() => notice.isVisible(), 3000), `${label}/confirm-changed: no notice after a source change`);
    check((await confirmedBadge.count()) === 0, `${label}/confirm-changed: a changed result was confirmed`);
    await confirm(); // checking the new result and confirming again works

    // A brochure feature's source changes (#83): the introduction is part of the fingerprint, so presenting needs a new
    // confirmation.
    const featureResourced = structuredClone(resourced);
    featureResourced.products[3].facts.find((f) => f.fact_type === "covered_condition_count").citations[0].sha256 = "b".repeat(64);
    page.catalog = () => ({ status: 200, json: { status: "ok", result: featureResourced } });
    await presentButton.click();
    check(await eventually(async () => (await notice.isVisible()) && (await notice.innerText()).includes("之前的確認已撤銷"), 3000), `${label}/feature-source: confirmation kept after a feature source changed`);
    check(!(await presentationOpen()) && (await confirmedBadge.count()) === 0, `${label}/feature-source: opened or still confirmed`);
    await confirm();

    // Present when the re-check fails: nothing opens, the confirmation is revoked; the next opening has no products.
    page.catalog = () => ({ status: 503, json: { status: "error", error: "unavailable" } });
    await presentButton.click();
    check(await eventually(async () => (await notice.isVisible()) && (await notice.innerText()).includes("未能重新核對"), 3000), `${label}/present-failed: no failure notice`);
    check(!(await presentationOpen()) && (await confirmedBadge.count()) === 0, `${label}/present-failed: opened or still confirmed`);
    await presentButton.click();
    await page.getByRole("button", { name: /明白/ }).click();
    check(!(await productsShown()), `${label}/present-failed: old products shown after a failed check`);
    await exit();

    // Confirm when the re-check fails: not confirmed.
    page.catalog = () => ({ status: 200, json: { status: "ok", result: resourced } });
    await page.getByRole("button", { name: "重新產生推薦" }).click();
    check(await eventually(() => confirmButton.isVisible(), 3000), `${label}: no result after regenerating`);
    page.catalog = () => "abort";
    await confirmButton.click();
    check(await eventually(() => notice.isVisible(), 3000), `${label}/confirm-failed: no failure notice`);
    check((await confirmedBadge.count()) === 0, `${label}/confirm-failed: confirmed without a re-check`);

    if (viewport === "desktop") {
      // A slow confirm re-check overtaken by an edit: never confirmed, the old result never returns.
      page.catalog = () => ({ status: 200, json: { status: "ok", result: resourced } });
      await confirm();
      await page.getByRole("button", { name: "撤回確認" }).click();
      page.delay = 1500;
      before = requests();
      await confirmButton.click();
      check(await eventually(() => page.getByRole("button", { name: "正在重新核對…" }).isDisabled(), 1000), "recheck/slow: confirm button not disabled while checking");
      await page.getByRole("button", { name: "正在重新核對…" }).evaluate((b) => { b.click(); b.click(); }); // repeated clicks
      check(await presentButton.isDisabled(), "recheck/slow: 客戶展示 enabled during a re-check");
      await tab(page, "客戶資料");
      await field(page, "每月開支").locator("input").fill("44,000");
      await new Promise((r) => setTimeout(r, 1800)); // the slow reply arrives (or was cancelled) for the old profile
      check(requests() === before + 1, `recheck/slow: ${requests() - before} requests for one confirmation`);
      page.delay = 0;
      await tab(page, "候選比較");
      check(await eventually(async () => (await confirmButton.isVisible()) && !(await compare.innerText()).includes("客戶資料已更改"), 3000), "recheck/slow: no new result for the edited profile");
      check((await confirmedBadge.count()) === 0, "recheck/slow: an edit during the re-check left a confirmation");
      await presentButton.click();
      await page.getByRole("button", { name: /明白/ }).click();
      check(!(await productsShown()), "recheck/slow: products shown after an edit during the re-check");
      await exit();

      // A slow present re-check and repeated clicks: one request, one presentation.
      await confirm();
      page.delay = 800;
      before = requests();
      await presentButton.click();
      check(await presentButton.isDisabled(), "recheck/double: 客戶展示 not disabled while checking");
      await presentButton.evaluate((b) => { b.click(); b.click(); });
      check(!(await presentationOpen()), "recheck/double: presentation opened before the re-check finished");
      await page.getByRole("button", { name: /明白/ }).click({ timeout: 4000 });
      check(await eventually(productsShown, 3000), "recheck/double: products not shown after a passed re-check");
      check(requests() === before + 1 && (await page.locator(".presentation").count()) === 1, `recheck/double: ${requests() - before} requests, ${await page.locator(".presentation").count()} presentations`);
      page.delay = 0;
      await exit();

      // Regenerating while a present re-check is pending cancels it: nothing opens.
      page.delay = 1200;
      await presentButton.click();
      await tab(page, "候選比較");
      await page.getByRole("button", { name: "重新產生推薦" }).click();
      await new Promise((r) => setTimeout(r, 1600));
      page.delay = 0;
      check(!(await presentationOpen()), "recheck/regenerate: presentation opened from a cancelled re-check");
      check((await confirmedBadge.count()) === 0, "recheck/regenerate: confirmation survived a regeneration");

      // The session expiring during a present re-check: back to login, nothing of the client screen.
      await confirm();
      page.catalog = () => ({ status: 401, json: { status: "error", error: "unauthenticated" } });
      await presentButton.click();
      check(await eventually(() => page.locator(".auth-card form").isVisible(), 3000), "recheck/session: login not shown after a 401");
      check(!(await presentationOpen()) && !(await productsShown()), "recheck/session: client screen shown after a 401");
    }
    await page.close();
    console.log(`checked ${label}`);
  }
}

const usableCatalog = () => ({ status: 200, json: { status: "ok", result: CATALOG.usable } });
const shots = [
  { viewport: "desktop", name: "form", tab: "客戶資料" },
  { viewport: "desktop", name: "form-filled", profile: "family", tab: "客戶資料" },
  { viewport: "desktop", name: "summary", profile: "family", tab: "需求摘要" },
  { viewport: "desktop", name: "summary-edited", profile: "family", tab: "需求摘要", edit: ["每月開支", "60,000"] },
  { viewport: "desktop", name: "compare", profile: "family", tab: "候選比較" },
  { viewport: "desktop", name: "compare-results", profile: "family", tab: "候選比較", catalog: usableCatalog },
  { viewport: "desktop", name: "presentation", profile: "family", present: true },
  { viewport: "ipad-landscape", name: "summary", profile: "short", tab: "需求摘要" },
  { viewport: "ipad-landscape", name: "presentation", profile: "family", present: true },
  { viewport: "ipad-portrait", name: "form", profile: "basic", tab: "客戶資料" },
  { viewport: "ipad-portrait", name: "form-invalid", profile: "basic", tab: "客戶資料", edit: ["每月收入", "-90000"], present: "blocked" },
  { viewport: "ipad-portrait", name: "compare", profile: "short", tab: "候選比較", catalog: usableCatalog },
  { viewport: "ipad-portrait", name: "presentation-gate", profile: "basic", present: "gate" },
  { viewport: "ipad-portrait", name: "presentation", profile: "short", present: true },
];

// 7. Agent login (#54). Nothing of the app before /api/me confirms the agent; sessionStorage only; generic errors.
async function authFlows(browser) {
  const appShown = (page) => page.locator(".topbar").count().then((n) => n > 0);
  const messageOf = (page) => textOf(page.locator(".auth-message, .auth-error, .auth-notice"));

  // Signed out: the login page only, with proper fields and no sign-up or reset link.
  for (const viewport of ["desktop", "ipad-portrait", "phone"]) {
    const page = await open(browser, viewport, null, url, { signedIn: false });
    check(await page.locator(".auth-card").isVisible(), `${viewport}/login: login page not shown`);
    check(!(await appShown(page)), `${viewport}/login: app rendered without a session`);
    const email = page.getByLabel("電郵地址");
    const password = page.getByLabel("密碼");
    check((await email.getAttribute("autocomplete")) === "username", `${viewport}/login: email autocomplete`);
    check((await password.getAttribute("autocomplete")) === "current-password", `${viewport}/login: password autocomplete`);
    check((await email.getAttribute("type")) === "email" && (await password.getAttribute("type")) === "password", `${viewport}/login: field types`);
    check((await page.getByText(/註冊|忘記密碼|sign up|reset/i).count()) === 0, `${viewport}/login: sign-up or reset link shown`);
    check(page.auth.meCalls.length === 0, `${viewport}/login: /api/me called without a session`);
    await checkLayout(page, `${viewport}/login`);
    await mkdir(outDir, { recursive: true });
    await page.screenshot({ path: `${outDir}${viewport}-login.png` });
    await page.close();
    console.log(`checked ${viewport}/login`);
  }

  // Wrong credentials, a service outage, then a keyboard-only sign-in; reload keeps the session; logout ends it.
  {
    const page = await open(browser, "ipad-portrait", null, url, {
      signedIn: false,
      auth: { token: () => ({ status: 400, json: { code: 400, error_code: "invalid_credentials", msg: "Invalid login credentials" } }) },
    });
    const email = page.getByLabel("電郵地址");
    const password = page.getByLabel("密碼");
    const submit = page.getByRole("button", { name: "登入", exact: true });
    await email.fill("agent-test@example.com");
    await password.fill("wrong-password");
    await submit.click();
    check(await eventually(async () => (await messageOf(page)).includes("登入失敗，請檢查電郵地址及密碼。"), 3000), `login: bad credentials message: ${await messageOf(page)}`);
    check(!(await page.content()).includes("Invalid login credentials"), "login: raw Supabase error shown");
    check((await password.inputValue()) === "", "login: password kept after a failed attempt");
    page.auth.token = () => ({ status: 503, json: { msg: "upstream unavailable" } });
    await password.fill("any-password");
    await submit.click();
    check(await eventually(async () => (await messageOf(page)).includes("服務暫時無法使用"), 3000), `login: outage message: ${await messageOf(page)}`);
    check(page.auth.meCalls.length === 0, "login: /api/me called after a failed sign-in");

    page.auth.token = () => ({ status: 200, json: SESSION });
    await password.fill("correct-password");
    await password.press("Enter"); // keyboard only
    check(await eventually(() => appShown(page), 3000), "login: app not shown after sign-in");
    check((await textOf(page.locator(".account-name"))) === AGENT.display_name, "login: agent name not from /api/me");
    check(page.auth.meCalls.at(-1) === `Bearer ${ACCESS_TOKEN}`, "login: /api/me without the Bearer token");
    const stored = await page.evaluate((key) => ({ session: sessionStorage.getItem(key) !== null, local: Object.keys(localStorage) }), AUTH_KEY);
    check(stored.session, "login: session not in sessionStorage");
    check(stored.local.length === 0, `login: localStorage holds ${stored.local.join(", ")}`);
    check(!(await page.content()).includes(ACCESS_TOKEN), "login: access token in the DOM");
    check(!page.url().includes(ACCESS_TOKEN), "login: access token in the URL");

    const signIns = page.auth.tokenCalls;
    const checks = page.auth.meCalls.length;
    await page.reload({ waitUntil: "networkidle" });
    check(await eventually(() => appShown(page), 3000), "reload: session not restored in the same tab");
    check(page.auth.tokenCalls === signIns && page.auth.meCalls.length === checks + 1, "reload: signed in again instead of restoring");

    await page.getByRole("button", { name: "登出", exact: true }).click();
    check(await eventually(async () => (await messageOf(page)).includes("已登出"), 3000), "logout: login page not shown");
    check(!(await appShown(page)), "logout: app still shown");
    check(page.auth.logoutScopes.includes("local"), `logout: not this session only: ${page.auth.logoutScopes}`);
    check((await authKeys(page)).length === 0, "logout: auth keys left in sessionStorage");
    check((await page.evaluate(() => Object.keys(localStorage))).length === 0, "logout: localStorage not empty");
    await page.reload({ waitUntil: "networkidle" });
    check(await page.locator(".auth-card").isVisible(), "logout: reload restored a signed-out session");
    await page.close();
  }

  // An expired session is refreshed by supabase-js (refresh_token grant); the new session stays in sessionStorage,
  // localStorage stays empty, and the app opens after /api/me.
  {
    const expired = { ...SESSION, access_token: "expired.access.token", expires_at: 1_000_000_000, refresh_token: "ui-check-old-refresh" };
    const page = await open(browser, "ipad-portrait", null, url, { session: expired, waitUntil: "load" });
    check(await eventually(() => appShown(page), 4000), "refresh: app not shown after refreshing an expired session");
    check(page.auth.grants.includes("refresh_token"), `refresh: no refresh_token grant (${page.auth.grants})`);
    check(page.auth.meCalls.at(-1) === `Bearer ${ACCESS_TOKEN}`, "refresh: /api/me not called with the refreshed token");
    const stored = await page.evaluate((key) => ({ token: JSON.parse(sessionStorage.getItem(key) ?? "{}").access_token, local: Object.keys(localStorage) }), AUTH_KEY);
    check(stored.token === ACCESS_TOKEN, "refresh: refreshed session not kept in sessionStorage");
    check(stored.local.length === 0, `refresh: localStorage holds ${stored.local.join(", ")}`);
    await page.close();
  }

  // While /api/me is pending, only the neutral loading screen exists.
  {
    const page = await open(browser, "ipad-portrait", null, url, { auth: { me: () => ({ status: 200, json: AGENT, delay: 1500 }) }, waitUntil: "domcontentloaded" });
    check(await eventually(() => page.locator(".auth-loading").isVisible(), 1000), "loading: no loading screen");
    check(!(await appShown(page)), "loading: app rendered before /api/me answered");
    check(await eventually(() => appShown(page), 4000), "loading: app not shown after /api/me");
    await page.close();
  }

  // Refused accounts: blocked, signed out, nothing of the app.
  for (const [code, message] of [["no_profile", "帳戶尚未啟用"], ["account_disabled", "帳戶已停用"], ["forbidden", "帳戶目前無法使用"]]) {
    const page = await open(browser, "ipad-portrait", null, url, { auth: { me: () => ({ status: 403, json: { error: code } }) }, waitUntil: "load" });
    check(await eventually(async () => (await messageOf(page)).includes(message), 3000), `${code}: message: ${await messageOf(page)}`);
    check(!(await appShown(page)), `${code}: app shown`);
    check((await authKeys(page)).length === 0, `${code}: session kept`);
    if (code === "account_disabled") {
      await checkLayout(page, "ipad-portrait/blocked");
      await page.screenshot({ path: `${outDir}ipad-portrait-account-disabled.png` });
    }
    await page.getByRole("button", { name: "返回登入" }).click();
    check(await page.locator(".auth-card form").isVisible(), `${code}: no way back to login`);
    await page.close();
  }

  // A temporary outage keeps the session and offers a retry.
  {
    const page = await open(browser, "ipad-portrait", null, url, { auth: { me: () => ({ status: 503, json: { error: "auth_unavailable" } }) }, waitUntil: "load" });
    check(await eventually(async () => (await messageOf(page)).includes("服務暫時無法使用"), 3000), "503: message");
    check(!(await appShown(page)), "503: app shown");
    check((await authKeys(page)).length > 0, "503: session discarded on a temporary outage");
    page.auth.me = () => ({ status: 200, json: AGENT });
    await page.getByRole("button", { name: "重試" }).click();
    check(await eventually(() => appShown(page), 3000), "503: retry did not reach the app");
    await page.close();
  }

  // 401 from /api/me, and from a protected API call, returns to login.
  {
    const page = await open(browser, "ipad-portrait", null, url, { auth: { me: () => ({ status: 401, json: { error: "unauthenticated" } }) }, waitUntil: "load" });
    check(await eventually(async () => (await messageOf(page)).includes("登入已過期"), 3000), "401: not back at login");
    check((await authKeys(page)).length === 0, "401: session kept");
    await page.close();

    const signedIn = await open(browser, "ipad-portrait", null);
    await signedIn.route(`**${AI_PATH}`, (route) => route.fulfill({ status: 401, json: { status: "error", error: "unauthenticated" } }));
    const panel = signedIn.locator(".needs-analysis");
    await panel.locator("textarea").fill("想補足醫療保障");
    await panel.locator(".analysis-actions button").click();
    check(await eventually(async () => (await messageOf(signedIn)).includes("登入已過期"), 3000), "ai 401: not back at login");
    check(!(await appShown(signedIn)), "ai 401: app still shown");
    await signedIn.close();
  }

  // #57: the sign-out request is held open (never answered while we look). In the DOM mutation that first shows the
  // message, sessionStorage already holds no auth key; an immediate reload shows the login page and calls no /api/me.
  const aiRefusal = (status, error) => async (page) => {
    await page.route(`**${AI_PATH}`, (route) => route.fulfill({ status, json: { status: "error", error } }));
    const panel = page.locator(".needs-analysis");
    await panel.locator("textarea").fill("想補足醫療保障");
    await panel.locator(".analysis-actions button").click();
  };
  const heldLogoutCases = [
    { name: "account_disabled at start-up", message: "帳戶已停用", me: () => ({ status: 403, json: { error: "account_disabled" } }) },
    { name: "account_disabled from an API call", message: "帳戶已停用", act: aiRefusal(403, "account_disabled") },
    { name: "401 at start-up", message: "登入已過期", me: () => ({ status: 401, json: { error: "unauthenticated" } }) },
    { name: "401 from an API call", message: "登入已過期", act: aiRefusal(401, "unauthenticated") },
    { name: "logout", message: "已登出", act: (page) => page.getByRole("button", { name: "登出", exact: true }).click() },
  ];
  for (const test of heldLogoutCases) {
    const label = `held logout/${test.name}`;
    const page = await open(browser, "ipad-portrait", null, url, {
      auth: { holdLogout: true, ...(test.me ? { me: test.me } : {}) },
      waitUntil: test.act ? "networkidle" : "load",
      beforeLoad: watchAuthMessage(test.message),
    });
    if (test.act) await test.act(page);
    check(await eventually(async () => (await messageOf(page)).includes(test.message), 3000), `${label}: message not shown: ${await messageOf(page)}`);
    const atMessage = await page.evaluate(() => window.__authAtMessage);
    check(atMessage !== null, `${label}: message never observed`);
    check(atMessage?.keys.length === 0, `${label}: auth keys in sessionStorage when the message appeared: ${atMessage?.keys}`);
    check(atMessage?.local === 0, `${label}: localStorage not empty when the message appeared`);
    check(page.auth.logoutScopes.includes("local") && page.auth.logoutsAnswered === 0, `${label}: sign-out request not sent and held (${page.auth.logoutScopes}, ${page.auth.logoutsAnswered})`);
    check(!(await appShown(page)), `${label}: app still shown`);

    // A copy of the tab opened now gets a copy of this tab's sessionStorage (window.open) while this page keeps running:
    // what a reload at this instant would find. A real reload alone is weaker: it aborts the held /logout, and the
    // aborted request lets an old client clear storage while the page unloads.
    const copyCalls = { me: 0, supabase: 0 };
    await page.context().route("**/api/me", (route) => { copyCalls.me += 1; return route.fulfill({ status: 200, json: AGENT }); });
    await page.context().route(`${AUTH_ORIGIN}/**`, (route) => { copyCalls.supabase += 1; return route.fulfill({ status: 204, headers: CORS }); });
    const [copy] = await Promise.all([page.waitForEvent("popup"), page.evaluate(() => void window.open(location.href))]);
    await copy.waitForLoadState("load");
    check(await eventually(() => copy.locator(".auth-card form").isVisible(), 3000), `${label}: a copy of the tab did not show the login page`);
    check(!(await appShown(copy)), `${label}: a copy of the tab restored the app`);
    check(copyCalls.me === 0 && copyCalls.supabase === 0, `${label}: a copy of the tab called /api/me ${copyCalls.me}x, Supabase ${copyCalls.supabase}x`);
    await copy.close();

    const meCalls = page.auth.meCalls.length;
    const tokenCalls = page.auth.tokenCalls;
    await page.reload({ waitUntil: "networkidle" }); // immediately, while /logout is still unanswered
    check(await page.locator(".auth-card form").isVisible(), `${label}: reload did not show the login page`);
    check(!(await appShown(page)), `${label}: reload restored the app`);
    check(page.auth.meCalls.length === meCalls, `${label}: reload called /api/me`);
    check(page.auth.tokenCalls === tokenCalls, `${label}: reload asked Supabase for a token`);
    check((await authKeys(page)).length === 0, `${label}: auth keys after reload`);
    page.auth.releaseLogouts();
    await page.close();
    console.log(`checked ${label}`);
  }
}

// Dev mode: the page must render the workspace with no console/page errors or failed requests.
// A separate, forced dependency cache reproduces a first `npm run dev` without touching node_modules/.vite.
async function devSmoke(browser) {
  const dir = await mkdtemp(join(tmpdir(), "team-ui-"));
  const { teamPlugin } = await loader.ssrLoadModule("/server/teamPlugin.ts");
  const dev = await createServer({
    mode: "development",
    plugins: [teamPlugin({ async requireAgent(request) {
      if (request.headers.get("authorization") !== "Bearer " + ACCESS_TOKEN) throw new Error("invalid synthetic session");
      return AGENT;
    } }, dir)],
    cacheDir: join(tmpdir(), "insurance-ai-ui-check-vite"),
    optimizeDeps: { force: true },
    server: { port: 5199, strictPort: true },
    logLevel: "warn",
  });
  await dev.listen();
  try {
    const page = await open(browser, "desktop", null, dev.resolvedUrls.local[0]);
    check(await page.locator(".topbar").isVisible(), "dev: workspace did not render");
    const team = page.frameLocator('iframe[title="團隊管理示範"]');
    const useTeam = async () => {
      await page.getByRole("button", {name:"團隊示範"}).click();
      const enabled = await page.locator('iframe[title="團隊管理示範"]').evaluate(el => el.srcdoc.includes('const localTeam=true'));
      if (!enabled) throw new Error("dev CRM flag missing from iframe");
      await team.locator("#restore").click({ timeout: 5000 });
    };
    await useTeam();
    await team.locator("#syncState").filter({hasText:"已載入 · 版本 0"}).waitFor({timeout:20000});
    await team.locator('[data-done="1"]').click();
    await team.locator('nav [data-tab="1"]').click();
    await team.locator('[data-edit="2"]').click();
    await team.locator("#stage").selectOption("3");
    await team.locator("[data-save]").click();
    await team.locator("#persist").click();
    await team.locator("#syncState").filter({hasText:"已儲存 · 版本 1"}).waitFor({timeout:10000});
    await page.reload({ waitUntil: "networkidle" });
    await useTeam();
    await team.locator("#syncState").filter({hasText:"已載入 · 版本 1"}).waitFor({timeout:10000});
    check((await team.locator("#panel").innerText()).includes("343,000"),"team: issued premium missing after reload");
    check((await team.locator("#brief").innerText()).includes("共 2 項"),"team: completion missing after reload");
    await team.locator('nav [data-tab="5"]').click();
    check(!(await team.locator("#draft").inputValue()).includes("HK-002"),"team: completed task returned to brief");
    await page.getByRole("button", {name:"返回面談"}).click();
    console.log("checked authenticated local CRM save and reload");
    check((await page.locator("select").count()) === 0 && (await field(page, AGE).locator("input").inputValue()) === "", "dev: the app did not start blank");
    await page.getByRole("button", { name: "客戶展示" }).click();
    await page.getByRole("button", { name: /明白/ }).click();
    check(await page.locator(".presentation-body").isVisible(), "dev: presentation did not render");
    await page.close();
  } finally {
    await dev.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

// A production build of its own, with the synthetic browser auth settings (the real dist/ has none in CI).
const builtDir = join(tmpdir(), "insurance-ai-ui-check-dist");
await build({ build: { outDir: builtDir, emptyOutDir: true }, logLevel: "warn" });
const server = await preview({ build: { outDir: builtDir }, preview: { port: 4173, strictPort: true } });
const url = server.resolvedUrls.local[0];
const browser = await chromium.launch();
// The app's own recommendation rules (#81) for the stubbed server, loaded through Vite like the app itself.
const loader = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom", logLevel: "warn" });
const domain = await loader.ssrLoadModule("/src/domain/recommendation.ts");

try {
  await devSmoke(browser);
  console.log("checked dev mode");
  await authFlows(browser);
  console.log("checked agent login");
  await regressions(browser);
  await mkdir(outDir, { recursive: true });
  for (const shot of shots) {
    const page = await open(browser, shot.viewport, shot.profile ?? null, url, shot.catalog ? { catalog: shot.catalog } : {});
    if (shot.edit) await field(page, shot.edit[0]).locator("input").fill(shot.edit[1]);
    if (shot.tab) await tab(page, shot.tab);
    if (shot.tab === "候選比較") await eventually(async () => (await page.locator(".coverage-table, .field-error").count()) > 0, 3000);
    if (shot.present) {
      await page.getByRole("button", { name: "客戶展示" }).click();
      if (shot.present === true) await page.getByRole("button", { name: /明白/ }).click();
    }
    const label = `${shot.viewport}/${shot.name}`;
    await checkLayout(page, label);
    await page.screenshot({ path: `${outDir}${shot.viewport}-${shot.name}.png` });
    await page.close();
    console.log(`checked ${label}`);
  }
} catch (error) {
  failures.push(`aborted: ${error.message.split("\n").slice(0,4).join(" ")}`);
} finally {
  await browser.close();
  await loader.close();
  await new Promise((resolve) => server.httpServer.close(resolve));
}

if (failures.length) {
  console.error(`\n${failures.length} failure(s):\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
await import("./workspace-check.cjs");
console.log("Adviser UI check passed. Running workspace checks.");

