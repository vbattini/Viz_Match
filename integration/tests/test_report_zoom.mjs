import assert from "node:assert/strict";
import { chromium } from "playwright";
import test from "node:test";
import { fitReportZoomWithoutVerticalScroll } from "../report_zoom.mjs";

test("zooms out, then finds the largest zoom that fits without a page scrollbar", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="reportCanvas" style="height: 100px; overflow-y: auto">
        <div id="reportContent" style="height: 250px"></div>
      </div>
      <button aria-label="Zoom out">−</button>
      <button aria-label="Zoom in">+</button>
      <script>
        const heights = [80, 95, 120, 250];
        let level = 3;
        const content = document.querySelector("#reportContent");
        document.querySelector("[aria-label='Zoom out']").addEventListener("click", () => {
          level = Math.max(0, level - 1);
          content.style.height = heights[level] + "px";
        });
        document.querySelector("[aria-label='Zoom in']").addEventListener("click", () => {
          level = Math.min(heights.length - 1, level + 1);
          content.style.height = heights[level] + "px";
        });
      </script>
    `);

    const result = await fitReportZoomWithoutVerticalScroll(page, { settleMs: 0 });

    assert.equal(result.status, "adjusted");
    assert.equal(result.zoomOutSteps, 2);
    assert.equal(result.zoomInSteps, 1);
    assert.equal(result.restoreZoomOutSteps, 1);
    assert.equal(
      await page.locator(".reportCanvas").evaluate(
        (element) => element.scrollHeight <= element.clientHeight + 2,
      ),
      true,
    );
    assert.equal(
      await page.locator("#reportContent").evaluate((element) => element.clientHeight),
      95,
    );
  } finally {
    await browser.close();
  }
});

test("zooms in when starting too small and restores the last no-scroll level", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="reportCanvas" style="height: 100px; overflow-y: auto">
        <div id="reportContent" style="height: 80px"></div>
      </div>
      <button aria-label="Zoom out">−</button>
      <button aria-label="Zoom in">+</button>
      <script>
        const heights = [80, 90, 100, 120];
        let level = 0;
        const content = document.querySelector("#reportContent");
        document.querySelector("[aria-label='Zoom in']").addEventListener("click", () => {
          level = Math.min(heights.length - 1, level + 1);
          content.style.height = heights[level] + "px";
        });
        document.querySelector("[aria-label='Zoom out']").addEventListener("click", () => {
          level = Math.max(0, level - 1);
          content.style.height = heights[level] + "px";
        });
      </script>
    `);

    const result = await fitReportZoomWithoutVerticalScroll(page, { settleMs: 0 });

    assert.equal(result.status, "adjusted");
    assert.equal(result.zoomOutSteps, 0);
    assert.equal(result.zoomInSteps, 3);
    assert.equal(result.restoreZoomOutSteps, 1);
    assert.equal(
      await page.locator("#reportContent").evaluate((element) => element.clientHeight),
      100,
    );
  } finally {
    await browser.close();
  }
});

test("keeps zoom unchanged for a scrollbar inside an individual visual", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="reportCanvas" style="height: 100px">
        <div class="visualContainer" style="height: 100px; overflow-y: auto">
          <div style="height: 250px"></div>
        </div>
      </div>
      <button aria-label="Zoom out">−</button>
    `);

    const result = await fitReportZoomWithoutVerticalScroll(page, {
      maxZoomInSteps: 2,
      settleMs: 0,
    });

    assert.equal(result.status, "already_fitted");
    assert.equal(result.zoomInSteps, 0);
  } finally {
    await browser.close();
  }
});

test("ignores overflow-visible controls that contain report visuals", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="bringToFront" style="height: 31px; overflow-y: visible">
        <div class="visualContainer" style="height: 35px"></div>
      </div>
      <button aria-label="Zoom out">−</button>
    `);

    const result = await fitReportZoomWithoutVerticalScroll(page, { settleMs: 0 });

    assert.equal(result.status, "already_fitted");
    assert.equal(result.zoomOutSteps, 0);
  } finally {
    await browser.close();
  }
});

test("reports when a report scrollbar remains but Zoom out is unavailable", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="reportCanvas" style="height: 100px; overflow-y: auto">
        <div style="height: 250px"></div>
      </div>
    `);

    const result = await fitReportZoomWithoutVerticalScroll(page, { settleMs: 0 });

    assert.equal(result.status, "unable_to_fit");
    assert.match(result.detail, /no enabled Power BI Zoom out control/i);
  } finally {
    await browser.close();
  }
});
