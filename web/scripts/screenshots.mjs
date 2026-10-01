// Builds nothing: run `npm run build` first. Serves dist/, checks layout on each viewport
// and saves screenshots for PR review. Only synthetic fixtures are rendered.
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { preview } from "vite";

const outDir = fileURLToPath(new URL("../../docs/screenshots/interview-prototype/", import.meta.url));

const viewports = {
  desktop: { width: 1440, height: 900, hasTouch: false },
  "ipad-landscape": { width: 1180, height: 820, hasTouch: true },
  "ipad-portrait": { width: 820, height: 1180, hasTouch: true },
};

const shots = [
  { viewport: "desktop", name: "form", caseId: "synthetic-001", tab: "客戶資料" },
  { viewport: "desktop", name: "summary", caseId: "synthetic-006", tab: "需求摘要" },
  { viewport: "desktop", name: "compare", caseId: "synthetic-008", tab: "候選比較" },
  { viewport: "desktop", name: "presentation", caseId: "synthetic-007", present: true },
  { viewport: "ipad-landscape", name: "summary", caseId: "synthetic-004", tab: "需求摘要" },
  { viewport: "ipad-landscape", name: "presentation", caseId: "synthetic-006", present: true },
  { viewport: "ipad-portrait", name: "form", caseId: "synthetic-003", tab: "客戶資料" },
  { viewport: "ipad-portrait", name: "compare", caseId: "synthetic-010", tab: "候選比較" },
  { viewport: "ipad-portrait", name: "presentation-gate", caseId: "synthetic-002", present: "gate" },
];

const server = await preview({ preview: { port: 4173, strictPort: true } });
const url = server.resolvedUrls.local[0];
const browser = await chromium.launch();
const failures = [];

try {
  await mkdir(outDir, { recursive: true });
  for (const shot of shots) {
    const { width, height, hasTouch } = viewports[shot.viewport];
    const page = await browser.newPage({ viewport: { width, height }, hasTouch, locale: "zh-HK" });
    await page.goto(url);
    await page.selectOption(".case-select select", shot.caseId);
    if (shot.tab) await page.getByRole("button", { name: shot.tab }).click();
    if (shot.present) {
      await page.getByRole("button", { name: "客戶展示" }).click();
      if (shot.present !== "gate") await page.getByRole("button", { name: /明白/ }).click();
    }
    const label = `${shot.viewport}/${shot.name}`;
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (overflow > 0) failures.push(`${label}: horizontal overflow ${overflow}px`);
    if (hasTouch) {
      const small = await page.$$eval("button:not(.unknown-toggle), select", (els) =>
        els
          .filter((el) => el.offsetParent !== null || el.closest(".presentation"))
          .map((el) => ({ text: el.textContent?.trim(), h: el.getBoundingClientRect().height }))
          .filter((el) => el.h > 0 && el.h < 36),
      );
      if (small.length) failures.push(`${label}: small tap targets ${JSON.stringify(small)}`);
    }
    await page.screenshot({ path: `${outDir}${shot.viewport}-${shot.name}.png` });
    await page.close();
    console.log(`saved ${label}`);
  }
} finally {
  await browser.close();
  await new Promise((resolve) => server.httpServer.close(resolve));
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
