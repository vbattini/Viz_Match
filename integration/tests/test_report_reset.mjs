import assert from "node:assert/strict";
import { chromium } from "playwright";
import test from "node:test";
import { resetReportViewToDefault } from "../report_reset.mjs";

test("confirms the Power BI reset dialog and waits for visuals to settle", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <button aria-label="Reset filters, slicers, and other data view changes you've made.">Reset options</button>
      <div role="dialog" aria-label="Reset to default" hidden>
        <h2>Reset to default</h2>
        <p>Do you want to reset filters, slicers, and other data view changes you've made?</p>
        <button>Reset</button>
        <button>Cancel</button>
      </div>
      <div class="visualContainer">Filtered view</div>
      <script>
        const [toolbarButton, resetButton] = document.querySelectorAll("button");
        const dialog = document.querySelector("[role='dialog']");
        toolbarButton.addEventListener("click", () => {
          dialog.hidden = false;
        });
        resetButton.addEventListener("click", () => {
          document.querySelector(".visualContainer").textContent = "Default view";
          dialog.hidden = true;
        });
      </script>
    `);

    const result = await resetReportViewToDefault(page, 100, 5_000);

    assert.equal(result.status, "reset");
    assert.equal(await page.locator(".visualContainer").innerText(), "Default view");
    assert.ok(result.stableForMs >= 100);
  } finally {
    await browser.close();
  }
});

test("supports a reset control that does not require confirmation", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <button aria-label="Reset filters, slicers, and other data view changes you've made.">
        Reset
      </button>
      <div class="visualContainer">Filtered view</div>
      <script>
        document.querySelector("button").addEventListener("click", () => {
          document.querySelector(".visualContainer").textContent = "Default view";
        });
      </script>
    `);

    const result = await resetReportViewToDefault(page, 100, 5_000);

    assert.equal(result.status, "reset");
    assert.equal(await page.locator(".visualContainer").innerText(), "Default view");
  } finally {
    await browser.close();
  }
});

test("uses the supplied Midscene agent to reset and confirm", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <button aria-label="Reset filters, slicers, and other data view changes you've made.">Reset options</button>
      <div role="dialog" aria-label="Reset to default" hidden>
        <h2>Reset to default</h2>
        <p>Do you want to reset filters, slicers, and other data view changes you've made?</p>
        <button>Reset</button>
        <button>Cancel</button>
      </div>
      <div class="visualContainer">Filtered view</div>
      <script>
        const [toolbarButton, resetButton] = document.querySelectorAll("button");
        const dialog = document.querySelector("[role='dialog']");
        toolbarButton.addEventListener("click", () => {
          dialog.hidden = false;
        });
        resetButton.addEventListener("click", () => {
          document.querySelector(".visualContainer").textContent = "Default view";
          dialog.hidden = true;
        });
      </script>
    `);
    let prompt = "";
    const agent = {
      async ai(value) {
        prompt = value;
        await page.getByRole("button", {
          name: "Reset filters, slicers, and other data view changes you've made.",
        }).click();
        await page.getByRole("dialog").getByRole("button", { name: "Reset" }).click();
      },
    };

    const result = await resetReportViewToDefault(page, 100, 5_000, agent);

    assert.equal(result.status, "reset");
    assert.match(prompt, /click its Reset button/i);
    assert.equal(await page.locator(".visualContainer").innerText(), "Default view");
  } finally {
    await browser.close();
  }
});

test("treats a disabled reset control as an already-default page", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <button disabled aria-label="Reset filters, slicers, and other data view changes you've made.">
        Reset
      </button>
    `);

    const result = await resetReportViewToDefault(page, 100, 5_000);

    assert.equal(result.status, "already_default");
  } finally {
    await browser.close();
  }
});

test("reports when the Power BI reset control is unavailable", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent("<div class='visualContainer'>Report</div>");

    const result = await resetReportViewToDefault(page, 100, 5_000);

    assert.equal(result.status, "unavailable");
    assert.match(result.detail, /control was not found/i);
  } finally {
    await browser.close();
  }
});

test("treats a missing reset control as default only for an untouched report", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent("<div class='visualContainer'>Default report</div>");

    const result = await resetReportViewToDefault(page, 100, 5_000, null, true);

    assert.equal(result.status, "already_default");
    assert.match(result.detail, /untouched report page/i);
  } finally {
    await browser.close();
  }
});

test("waits for a visible aria-labeled reset control outside the accessibility tree", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div aria-hidden="true">
        <button style="display:none"
          aria-label="Reset filters, slicers, and other data view changes you've made."
          onclick="document.body.dataset.reset = 'clicked'">Reset</button>
      </div>
      <div class="visualContainer">Filtered view</div>
      <script>
        setTimeout(() => document.querySelector("button").style.display = "block", 100);
      </script>
    `);

    const result = await resetReportViewToDefault(page, 100, 5_000);

    assert.equal(result.status, "reset");
    assert.equal(await page.locator("body").getAttribute("data-reset"), "clicked");
  } finally {
    await browser.close();
  }
});

test("finds the reset control inside a report frame", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">Filtered view</div>
      <iframe title="Power BI report"></iframe>
    `);
    const reportFrame = page.frames()[1];
    await reportFrame.setContent(`
      <button aria-label="Reset filters, slicers, and other data view changes you've made."
        onclick="parent.document.body.dataset.reset = 'clicked'">Reset</button>
    `);

    const result = await resetReportViewToDefault(page, 100, 5_000);

    assert.equal(result.status, "reset");
    assert.equal(await page.locator("body").getAttribute("data-reset"), "clicked");
  } finally {
    await browser.close();
  }
});

test("uses a visible DOM handle when reset locators cannot expose the control", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <button aria-label="Reset filters, slicers, and other data view changes you've made."
        onclick="document.body.dataset.reset = 'clicked'">Reset</button>
      <div class="visualContainer">Filtered view</div>
    `);
    const frame = page.mainFrame();
    const getByRole = frame.getByRole.bind(frame);
    const locator = frame.locator.bind(frame);
    frame.getByRole = (role, options) => {
      if (role === "button" && options?.name?.toString() ===
        "/^Reset filters, slicers, and other data view changes/i") {
        return { count: async () => 0 };
      }
      return getByRole(role, options);
    };
    frame.locator = (selector, options) => {
      if (selector ===
        "button[aria-label^='Reset filters, slicers, and other data view changes']") {
        return {
          count: async () => 0,
          first: () => ({
            waitFor: async () => {
              const error = new Error("Reset control did not become visible.");
              error.name = "TimeoutError";
              throw error;
            },
          }),
        };
      }
      return locator(selector, options);
    };

    const result = await resetReportViewToDefault(page, 100, 5_000);

    assert.equal(result.status, "reset");
    assert.equal(await page.locator("body").getAttribute("data-reset"), "clicked");
  } finally {
    await browser.close();
  }
});

test("does not click a visually hidden aria-labeled reset control", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div style="display:none">
        <button aria-label="Reset filters, slicers, and other data view changes you've made."
          onclick="document.body.dataset.reset = 'clicked'">Reset</button>
      </div>
    `);

    const result = await resetReportViewToDefault(page, 100, 5_000);

    assert.equal(result.status, "unavailable");
    assert.equal(await page.locator("body").getAttribute("data-reset"), null);
  } finally {
    await browser.close();
  }
});
