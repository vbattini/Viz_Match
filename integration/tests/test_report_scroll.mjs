import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { captureReportVerticalScroll } from "../report_scroll.mjs";

test("captures every vertical report position and restores the original position", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(`
      <div class="reportCanvas" style="height: 200px; overflow-y: auto">
        <div style="height: 650px">
          <div class="visualContainer">Report visual</div>
        </div>
      </div>
    `);
    await page.locator(".reportCanvas").evaluate((element) => {
      element.scrollTop = 40;
    });
    const capturedScrollTops = [];

    const result = await captureReportVerticalScroll(
      page,
      async ({ scrollTop }) => capturedScrollTops.push(scrollTop),
      { settleMs: 0 },
    );

    assert.equal(result.status, "captured");
    assert.deepEqual(capturedScrollTops, [0, 160, 320, 450]);
    assert.equal(
      await page.locator(".reportCanvas").evaluate((element) => element.scrollTop),
      40,
    );
    assert.equal(
      await page.locator(".reportCanvas").getAttribute("data-pbi-report-scroll-target"),
      null,
    );
  } finally {
    await browser.close();
  }
});

test("does not scroll a vertical scrollbar inside an individual visual", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" style="height: 100px; overflow-y: auto">
        <div style="height: 300px">Visual content</div>
      </div>
    `);

    const result = await captureReportVerticalScroll(page, async () => {});

    assert.equal(result.status, "not_found");
    assert.deepEqual(result.positions, []);
  } finally {
    await browser.close();
  }
});

test("continues scrolling when report content grows during capture", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(`
      <div class="reportCanvas" style="height: 200px; overflow-y: auto">
        <div id="reportContent" style="height: 300px">
          <div class="visualContainer">Report visual</div>
        </div>
      </div>
    `);
    const capturedScrollTops = [];

    const result = await captureReportVerticalScroll(
      page,
      async ({ scrollTop }) => {
        capturedScrollTops.push(scrollTop);
        if (scrollTop === 0) {
          await page.locator("#reportContent").evaluate((element) => {
            element.style.height = "700px";
          });
        }
      },
      { settleMs: 0 },
    );

    assert.equal(result.status, "captured");
    assert.deepEqual(capturedScrollTops, [0, 160, 320, 480, 500]);
  } finally {
    await browser.close();
  }
});
