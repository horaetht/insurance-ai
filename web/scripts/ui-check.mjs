// Run `npm run build` first. Starts the dev server (fresh dependency cache) and checks the app
// renders without console or page errors, then serves dist/ in Chromium and checks, on desktop
// and iPad sizes: no horizontal overflow, a real 44×44px hit area for every visible control,
// regression flows for stale drafts, number input, blocked presentation and client wording;
// then saves screenshots for PR review.
// Only synthetic fixtures are rendered. Exits non-zero on any failure.
import { readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer, preview } from "vite";

const outDir = fileURLToPath(new URL("../../docs/screenshots/interview-prototype/", import.meta.url));
const examplesDir = fileURLToPath(new URL("../../data/examples/", import.meta.url));
const cases = readdirSync(examplesDir)
  .filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(readFileSync(examplesDir + f, "utf-8")));

const DRAFT = "草稿，待經理覆核";
const STALE = "基於原始案例，未隨修改更新";
const MIN_HIT = 44;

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

async function open(browser, viewport, caseId, base = url) {
  const { width, height, hasTouch } = viewports[viewport];
  const page = await browser.newPage({ viewport: { width, height }, hasTouch, locale: "zh-HK" });
  page.on("pageerror", (e) => failures.push(`${viewport}: page error ${e.message}`));
  page.on("console", (m) => ["error", "warning"].includes(m.type()) && failures.push(`${viewport}: console ${m.type()} ${m.text()}`));
  page.on("response", (r) => r.status() >= 400 && failures.push(`${viewport}: HTTP ${r.status()} ${r.url()}`));
  await page.goto(base, { waitUntil: "networkidle" });
  if (caseId) await page.selectOption(".case-select select", caseId);
  return page;
}

const tab = (page, name) => page.locator(".tabs").getByRole("button", { name }).click();
const field = (page, label) => page.locator(".field", { has: page.locator(`label:text-is("${label}")`) });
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

async function regressions(browser) {
  // 1. Editing marks the draft as stale everywhere; restoring the value clears it.
  {
    const page = await open(browser, "ipad-portrait", "synthetic-001");
    const income = field(page, "每月收入").locator("input");
    check((await page.getByText(STALE).count()) === 0, "stale label shown before any edit");
    await income.fill("36,000");
    check(await page.locator(".case-panel").getByText(STALE).isVisible(), "case panel lacks stale label after edit");
    await tab(page, "需求摘要");
    check(await page.locator(".stale-notice").first().isVisible(), "summary lacks stale notice after edit");
    await tab(page, "候選比較");
    check(await page.locator(".stale-notice").last().isVisible(), "comparison lacks stale notice after edit");
    await tab(page, "客戶資料");
    await income.fill("35000");
    check((await page.getByText(STALE).count()) === 0, "stale label remains after value restored");
    await page.close();
  }

  // 2. Number input rejects bad text without changing the stored amount; 0 and unknown stay distinct.
  {
    const page = await open(browser, "ipad-portrait", "synthetic-001");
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

  // 3. Presentation cannot open while any number field holds rejected input; fixing, 未知 or 還原 re-enables it.
  {
    const page = await open(browser, "ipad-portrait", "synthetic-001");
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
    await page.getByRole("button", { name: "還原" }).click();
    check(await eventually(async () => (await notice.count()) === 0), "notice remains after 還原");
    await present();
    check(await isPresenting(), "presentation still blocked after 還原");
    await exit();

    await field(page, "流動資產").locator("input").fill("1e5");
    await present();
    await field(page, "流動資產").locator("input").fill("180000");
    check(await eventually(async () => (await notice.count()) === 0), "notice remains after typing a valid value");
    await present();
    check(await isPresenting(), "presentation still blocked after typing a valid value");
    await page.close();
  }

  // 4. Goals come only from predefined options; order is priority, no duplicates, removal renumbers,
  //    and older non-canonical goals stay listed. Also checked at phone width.
  for (const viewport of ["ipad-portrait", "phone"]) {
    const page = await open(browser, viewport, "synthetic-005");
    const goals = page.locator(".field", { has: page.locator('label:text-is("目標（按優先次序）")') });
    const chips = () => goals.locator(".chips li").allInnerTexts();
    const option = (name) => goals.locator(".goal-options").getByRole("button", { name: `加入目標 ${name}` });
    const remove = (name) => goals.getByRole("button", { name: `移除目標 ${name}` }).click();
    const norm = async () => (await chips()).map((t) => t.replace(/\s+/g, "").replace("×", ""));
    check((await goals.locator("input").count()) === 0, `${viewport}: free-text goal input still present`);
    check((await option("醫療保障").count()) === 0, `${viewport}: already-selected goal still offered`);
    check(JSON.stringify(await norm()) === JSON.stringify(["1置業首期", "2醫療保障"]), `${viewport}: initial goals ${await norm()}`);
    await option("危疾保障").focus();
    await page.keyboard.press("Enter");
    const focused = await page.evaluate(() => document.activeElement?.closest(".goal-options") !== null);
    check(focused, `${viewport}: keyboard focus left the goal picker after adding`);
    await option("子女教育").click();
    check((await option("危疾保障").count()) === 0, `${viewport}: selected goal still offered (duplicate possible)`);
    check(JSON.stringify(await norm()) === JSON.stringify(["1置業首期", "2醫療保障", "3危疾保障", "4子女教育"]), `${viewport}: after add ${await norm()}`);
    await remove("醫療保障");
    check(JSON.stringify(await norm()) === JSON.stringify(["1置業首期", "2危疾保障", "3子女教育"]), `${viewport}: after remove ${await norm()}`);
    check((await option("醫療保障").count()) === 1, `${viewport}: removed goal not offered again`);
    await remove("置業首期");
    check((await option("置業首期").count()) === 0, `${viewport}: non-canonical goal offered as an option`);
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
    check(shown.includes("危疾保障") && shown.includes("子女教育") && !shown.includes("置業首期"), `${viewport}: presentation goals not updated`);
    await page.close();
  }

  // 5. Presentation never shows internal draft text and always keeps the synthetic/draft marks.
  for (const client of cases) {
    const page = await open(browser, "desktop", client.case_id);
    await page.getByRole("button", { name: "客戶展示" }).click();
    await page.getByRole("button", { name: /明白/ }).click();
    const text = await page.locator(".presentation").innerText();
    check(text.includes("虛構案例") && text.includes(DRAFT), `${client.case_id}: presentation lacks synthetic/draft mark`);
    const a = client.draft_analysis;
    const internal = [...a.follow_up_questions, ...a.needs_priority, ...a.open_items, ...a.candidate_directions.map((d) => d.direction)];
    const leaked = internal.filter((line) => text.includes(line));
    check(leaked.length === 0, `${client.case_id}: presentation shows internal draft text: ${leaked.join(" / ")}`);
    await page.close();
  }
}

const shots = [
  { viewport: "desktop", name: "form", caseId: "synthetic-001", tab: "客戶資料" },
  { viewport: "desktop", name: "summary", caseId: "synthetic-006", tab: "需求摘要" },
  { viewport: "desktop", name: "summary-edited", caseId: "synthetic-006", tab: "需求摘要", edit: ["每月開支", "60,000"] },
  { viewport: "desktop", name: "compare", caseId: "synthetic-008", tab: "候選比較" },
  { viewport: "desktop", name: "presentation", caseId: "synthetic-007", present: true },
  { viewport: "ipad-landscape", name: "summary", caseId: "synthetic-004", tab: "需求摘要" },
  { viewport: "ipad-landscape", name: "presentation", caseId: "synthetic-006", present: true },
  { viewport: "ipad-portrait", name: "form", caseId: "synthetic-003", tab: "客戶資料" },
  { viewport: "ipad-portrait", name: "form-invalid", caseId: "synthetic-003", tab: "客戶資料", edit: ["每月收入", "-90000"], present: "blocked" },
  { viewport: "ipad-portrait", name: "compare", caseId: "synthetic-010", tab: "候選比較" },
  { viewport: "ipad-portrait", name: "presentation-gate", caseId: "synthetic-002", present: "gate" },
  { viewport: "ipad-portrait", name: "presentation", caseId: "synthetic-009", present: true },
];

// Dev mode: the page must render the workspace with no console/page errors or failed requests.
// A separate, forced dependency cache reproduces a first `npm run dev` without touching node_modules/.vite.
async function devSmoke(browser) {
  const dev = await createServer({
    cacheDir: join(tmpdir(), "insurance-ai-ui-check-vite"),
    optimizeDeps: { force: true },
    server: { port: 5199, strictPort: true },
    logLevel: "warn",
  });
  await dev.listen();
  try {
    const page = await open(browser, "desktop", null, dev.resolvedUrls.local[0]);
    check(await page.locator(".topbar").isVisible(), "dev: workspace did not render");
    check((await page.locator(".case-select option").count()) === cases.length, "dev: synthetic cases not loaded");
    await page.getByRole("button", { name: "客戶展示" }).click();
    await page.getByRole("button", { name: /明白/ }).click();
    check(await page.locator(".presentation-body").isVisible(), "dev: presentation did not render");
    await page.close();
  } finally {
    await dev.close();
  }
}

const server = await preview({ preview: { port: 4173, strictPort: true } });
const url = server.resolvedUrls.local[0];
const browser = await chromium.launch();

try {
  await devSmoke(browser);
  console.log("checked dev mode");
  await regressions(browser);
  await mkdir(outDir, { recursive: true });
  for (const shot of shots) {
    const page = await open(browser, shot.viewport, shot.caseId);
    if (shot.edit) await field(page, shot.edit[0]).locator("input").fill(shot.edit[1]);
    if (shot.tab) await tab(page, shot.tab);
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
  failures.push(`aborted: ${error.message.split("\n")[0]}`);
} finally {
  await browser.close();
  await new Promise((resolve) => server.httpServer.close(resolve));
}

if (failures.length) {
  console.error(`\n${failures.length} failure(s):\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log("UI check passed.");
