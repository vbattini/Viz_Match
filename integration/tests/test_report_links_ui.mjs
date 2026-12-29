import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const publicRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const contentTypes = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
};

async function startUiServer(reportLinkResult, scenarioDiscoveryResponse = null) {
  let requestBody = null;
  const extractionBodies = [];
  const scenarioGenerationBodies = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/api/runs" && request.method === "GET") {
      const completedRun = extractionBodies.some((body) => !body.scenarioDiscovery);
      const runs = completedRun
        ? [{
          runId: "test-run",
          status: "Pass",
          scenarioStatus: "validated",
          basePageCount: 1,
          comparePageCount: 1,
          artifacts: ["scenario_generation.yml"],
        }]
        : [];
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ runs, totalCount: runs.length }));
      return;
    }
    if (url.pathname === "/api/report-links/catch" && request.method === "POST") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      requestBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(reportLinkResult));
      return;
    }
    if (url.pathname === "/api/extract" && request.method === "POST") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      extractionBodies.push(body);
      const result = body.scenarioDiscovery
        ? scenarioDiscoveryResponse || {
          reports: [
            { tabs: [{ tabName: "Report", domValidation: { valid: true } }] },
            { tabs: [{ tabName: "Report", domValidation: { valid: true } }] },
          ],
        }
        : {
          comparison: { status: "Pass", tab_count_a: 1, tab_count_b: 1, tabs: [] },
          savedRun: { runId: "test-run", files: [] },
          scenarioWatchdog: { status: "completed" },
        };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(result));
      return;
    }
    if (url.pathname === "/api/scenario/generate" && request.method === "POST") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      scenarioGenerationBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        scenarioPlans: [{ id: "test-plan" }],
        scenarioYaml: "scenario: test",
        provider: "test",
        model: "test",
        inventorySummary: [{}],
        requirements: ["dom"],
        skippedRequirements: {},
        scenarioWatchdog: { status: "validated", repairAttempts: 0 },
      }));
      return;
    }

    const requestedPath = url.pathname === "/"
      ? "index.html"
      : decodeURIComponent(url.pathname.slice(1));
    const filePath = path.resolve(publicRoot, requestedPath);
    if (!filePath.startsWith(`${publicRoot}${path.sep}`)) {
      response.writeHead(404);
      response.end("Not found");
      return;
    }
    try {
      const content = await readFile(filePath);
      response.writeHead(200, {
        "content-type": `${contentTypes[path.extname(filePath)] || "application/octet-stream"}; charset=utf-8`,
      });
      response.end(content);
    } catch {
      response.writeHead(404);
      response.end("Not found");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
    getRequestBody: () => requestBody,
    getExtractionBodies: () => extractionBodies,
    getScenarioGenerationBodies: () => scenarioGenerationBodies,
  };
}

async function enterDashboardDetails(page) {
  await page.locator("#dashboard-config-details > summary").click();
  await page.getByRole("textbox", { name: "Workspace Name, row 1" })
    .fill("Supply Chain Dashboards");
  await page.getByRole("textbox", { name: "Semantic Model, row 1" })
    .fill("Inventory Insights");
  await page.getByRole("textbox", { name: "Report Name, row 1" })
    .fill("LTMO");
}

async function pasteWorksheetRange(page, selector, text) {
  await page.evaluate(({ targetSelector, clipboardText }) => {
    const target = document.querySelector(targetSelector);
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        getData: (type) => type === "text/plain" ? clipboardText : "",
      },
    });
    target.dispatchEvent(event);
  }, { targetSelector: selector, clipboardText: text });
}

test("main tabs, Run subtabs, and run routing work", async () => {
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const [html, css, appScript, customRequirements] = await Promise.all([
      readFile(path.join(publicRoot, "index.html"), "utf8"),
      readFile(path.join(publicRoot, "styles.css"), "utf8"),
      readFile(path.join(publicRoot, "app.js"), "utf8"),
      readFile(path.join(publicRoot, "custom_requirements.js"), "utf8"),
    ]);
    const inlineAppScript = appScript.replace(
      /^import \{ includeCustomRequirements \} from "\.\/custom_requirements\.js";/m,
      customRequirements.replace(/^export\s+/m, ""),
    );
    const fetchStub = `<script>
      let hasCompletedRun = false;
      window.fetch = async (input, options = {}) => {
        const url = String(input);
        const body = JSON.parse(options.body || "{}");
        if (url === "/api/runs") {
          const runs = hasCompletedRun
            ? [{
              runId: "test-run",
              status: "Pass",
              scenarioStatus: "validated",
              basePageCount: 1,
              comparePageCount: 1,
              artifacts: ["scenario_generation.yml"],
            }]
            : [];
          return { ok: true, json: async () => ({ runs, totalCount: runs.length }) };
        }
        if (url === "/api/extract" && !body.scenarioDiscovery) hasCompletedRun = true;
        const payload = url === "/api/scenario/generate"
          ? {
            scenarioPlans: [{ id: "test-plan" }],
            scenarioYaml: "scenario: test",
            provider: "test",
            model: "test",
            inventorySummary: [{}],
            requirements: ["dom"],
            skippedRequirements: {},
            scenarioWatchdog: { status: "validated", repairAttempts: 0 },
          }
          : url === "/api/extract" && body.scenarioDiscovery
            ? {
              reports: [
                { tabs: [{ tabName: "Report", domValidation: { valid: true } }] },
                { tabs: [{ tabName: "Report", domValidation: { valid: true } }] },
              ],
            }
            : {
              comparison: { status: "Pass", tab_count_a: 1, tab_count_b: 1, tabs: [] },
              savedRun: { runId: "test-run", files: [] },
              scenarioWatchdog: { status: "completed" },
            };
        return { ok: true, json: async () => payload };
      };
    </script>`;
    const pageHtml = html
      .replace(
        /<link rel="stylesheet" href="\/styles\.css\?v=\d+">/,
        `<style>${css}</style>`,
      )
      .replace(
        /<script type="module" src="\/app\.js\?v=\d+"><\/script>/,
        `${fetchStub}<script type="module">${inlineAppScript}</script>`,
      );
    await page.setContent(pageHtml);
      const background = await page.locator("body").evaluate((element) => (
        getComputedStyle(element).backgroundImage
      ));
      assert.match(background, /radial-gradient/, "the CSS color backdrop should remain");
      assert.match(background, /linear-gradient/, "the CSS color backdrop should remain");
      assert.doesNotMatch(background, /url\(/, "the background image should be removed");

      const contrastRatios = await page.evaluate(() => {
        const luminance = (color) => {
          const channels = color.match(/[\d.]+/g).slice(0, 3).map(Number)
            .map((channel) => {
              const normalized = channel / 255;
              return normalized <= 0.04045
                ? normalized / 12.92
                : ((normalized + 0.055) / 1.055) ** 2.4;
            });
          return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
        };
        const contrast = (foreground, background) => {
          const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
          return (values[0] + 0.05) / (values[1] + 0.05);
        };
        const urlField = document.querySelector(
          "#dashboard-config-rows input.dashboard-config-url-input",
        );
        const urlStyle = getComputedStyle(urlField);
        const textarea = document.querySelector("#filter-plan");
        const textareaStyle = getComputedStyle(textarea);
        const checkbox = document.querySelector('input[type="checkbox"][name="requirements"]');
        const disabledButton = document.querySelector("#read-filter-screenshot");
        const disabledButtonStyle = getComputedStyle(disabledButton);
        return {
          urlText: contrast(urlStyle.color, urlStyle.backgroundColor),
          urlPlaceholder: contrast(
            getComputedStyle(urlField, "::placeholder").color,
            urlStyle.backgroundColor,
          ),
          urlBoundary: contrast(urlStyle.borderTopColor, urlStyle.backgroundColor),
          textareaText: contrast(textareaStyle.color, textareaStyle.backgroundColor),
          textareaPlaceholder: contrast(
            getComputedStyle(textarea, "::placeholder").color,
            textareaStyle.backgroundColor,
          ),
          textareaBoundary: contrast(
            textareaStyle.borderTopColor,
            textareaStyle.backgroundColor,
          ),
          checkboxAccent: contrast(getComputedStyle(checkbox).accentColor, "rgb(255, 255, 255)"),
          disabledButtonText: contrast(
            disabledButtonStyle.color,
            disabledButtonStyle.backgroundColor,
          ),
        };
      });
      assert.ok(contrastRatios.urlText >= 4.5, "worksheet URL text should meet WCAG AA contrast");
      assert.ok(
        contrastRatios.urlPlaceholder >= 4.5,
        "worksheet URL placeholder should meet WCAG AA contrast",
      );
      assert.ok(contrastRatios.urlBoundary >= 3, "worksheet URL field boundary should be visible");
      assert.ok(contrastRatios.textareaText >= 4.5, "textarea text should meet WCAG AA contrast");
      assert.ok(
        contrastRatios.textareaPlaceholder >= 4.5,
        "textarea placeholder should meet WCAG AA contrast",
      );
      assert.ok(contrastRatios.textareaBoundary >= 3, "textarea boundary should be visible");
      assert.ok(contrastRatios.checkboxAccent >= 3, "checkbox accent should be distinguishable");
      assert.ok(
        contrastRatios.disabledButtonText >= 4.5,
        "disabled button text should remain readable",
      );

      const headerBounds = await page.locator("header").boundingBox();
      assert.ok(headerBounds && headerBounds.height < 120, "the page header should stay compact");
      assert.equal(
        await page.locator("h1").innerText(),
        "Intelligent Power BI Dashboard Validation",
      );
      await page.setViewportSize({ width: 360, height: 720 });
      for (const selector of [".primary-tabs", ".setup-tabs"]) {
        const layout = await page.locator(selector).evaluate((element) => ({
          clientWidth: element.clientWidth,
          scrollWidth: element.scrollWidth,
          overflowX: getComputedStyle(element).overflowX,
        }));
        assert.equal(layout.overflowX, "visible", `${selector} should not create a scroll area`);
        assert.ok(
          layout.scrollWidth <= layout.clientWidth,
          `${selector} should wrap to fit a narrow viewport`,
        );
      }
      await page.setViewportSize({ width: 1280, height: 720 });

      const runTab = page.locator("#run-tab");
      const overviewTab = page.locator("#overview-tab");
      const scenarioTab = page.locator("#scenario-tab");
      const resultsTab = page.locator("#results-tab");
      const historyTab = page.locator("#history-tab");
      assert.equal(await runTab.getAttribute("aria-selected"), "true");
      assert.equal(await page.locator("[data-main-tab]").count(), 5);
      assert.equal(await page.locator("[data-setup-tab]").count(), 2);

      await scenarioTab.click();
      assert.equal(await page.locator("#scenario-panel").isVisible(), true);
      assert.equal(
        await page.getByRole("heading", { name: "What each validation option does" }).count(),
        1,
      );
      assert.equal(await page.getByRole("heading", { name: "Full DOM feature inventory" }).count(), 1);
      assert.equal(await page.getByRole("heading", { name: "Ordered cumulative filter plan" }).count(), 1);
      await page.getByRole("button", { name: "Review validation options" }).click();
      assert.equal(await page.locator("#run-panel").isVisible(), true);
      assert.equal(await page.locator("#validation-settings-panel").isVisible(), true);
      await page.locator("#dashboard-links-tab").click();

      await overviewTab.click();
      assert.equal(await page.locator("#overview-panel").isVisible(), true);
      assert.equal(await page.locator("#run-panel").isVisible(), false);
      assert.equal(await page.locator("#overview-start-run").isVisible(), true);
      await historyTab.click();
      await page.waitForFunction(() =>
        document.querySelector("#history-status")?.textContent?.includes("No saved validation runs"),
      );
      assert.equal(await page.locator("#history-panel").isVisible(), true);
      assert.equal(await page.locator("#history-empty").isVisible(), true);
      await historyTab.press("ArrowRight");
      assert.equal(await overviewTab.getAttribute("aria-selected"), "true");
      assert.equal(await page.locator("#overview-panel").isVisible(), true);

      await resultsTab.click();
      assert.equal(await page.locator("#run-panel").isVisible(), false);
      assert.equal(await page.locator("#results-panel").isVisible(), true);
      assert.equal(await page.locator("#results-empty").isVisible(), true);
      await resultsTab.press("ArrowLeft");
      assert.equal(await scenarioTab.getAttribute("aria-selected"), "true");
      await scenarioTab.press("ArrowLeft");
      assert.equal(await runTab.getAttribute("aria-selected"), "true");
      assert.equal(
        await page.evaluate(() => document.activeElement.id),
        "run-tab",
      );

    const dashboardLinksTab = page.locator("#dashboard-links-tab");
    const validationOptionsTab = page.locator("#validation-settings-tab");
    assert.equal(await dashboardLinksTab.getAttribute("aria-selected"), "true");
    await validationOptionsTab.click();
    assert.equal(await validationOptionsTab.getAttribute("aria-selected"), "true");
    assert.equal(await page.locator("#dashboard-links-panel").isVisible(), false);
    assert.equal(await page.locator("#validation-settings-panel").isVisible(), true);
    await validationOptionsTab.press("ArrowLeft");
    assert.equal(await dashboardLinksTab.getAttribute("aria-selected"), "true");
    assert.equal(
      await page.evaluate(() => document.activeElement.id),
      "dashboard-links-tab",
    );
    await validationOptionsTab.click();

    await page.locator("#validation-settings-panel .requirements-dropdown > summary").click();
    await page.locator(".workflow-guide > summary").click();
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));

    const scrollY = await page.evaluate(() => window.scrollY);
    const actionBounds = await page.locator(".form-actions").boundingBox();
    assert.ok(scrollY > 0, "the setup page should be scrollable");
    assert.ok(actionBounds, "the run action bar should remain rendered");
    assert.ok(actionBounds.y >= 0 && actionBounds.y + actionBounds.height <= 720);
    assert.equal(await page.getByRole("button", { name: "Start" }).isVisible(), true);
    assert.match(
      await page.locator("#start-action-note").innerText(),
      /discovery, scenario generation, and dashboard comparison/i,
    );
    await page.evaluate(([sourceUrl, targetUrl]) => {
      document.querySelector('input[name="urlA"]').value = sourceUrl;
      document.querySelector('input[name="urlB"]').value = targetUrl;
    }, [
      "https://app.powerbi.com/groups/source/reports/source-report",
      "https://app.powerbi.com/groups/target/reports/target-report",
    ]);
    await page.getByRole("button", { name: "Start" }).click();
    await page.waitForFunction(
      () => {
        const status = document.querySelector("#status");
        return status?.textContent?.includes("Run test-run") || status?.classList.contains("error");
      },
      null,
      { timeout: 5000 },
    );
    const runStatus = await page.locator("#status").innerText();
    assert.match(runStatus, /Run test-run/, `unexpected run result: ${runStatus}`);
    assert.equal(await page.locator("#results-tab").getAttribute("aria-selected"), "true");
    assert.equal(await page.locator("#run-panel").isVisible(), false);
    assert.equal(await page.locator("#results-panel").isVisible(), true);
    assert.equal(await page.locator("#results-empty").isVisible(), false);
    await page.waitForFunction(() =>
      document.querySelector("#overview-run-count")?.textContent === "1",
    );
    await historyTab.click();
    await page.waitForFunction(() => document.querySelector("#history-rows tr"));
    assert.match(await page.locator("#history-rows").innerText(), /test-run/);
    assert.match(await page.locator("#history-rows").innerText(), /Scenario YAML/);
  } finally {
    await browser.close();
  }
});

test("Catch links works without semantic-model metadata", async () => {
  const sourceUrl = "https://app.powerbi.com/groups/source/reports/source-report";
  const targetUrl = "https://app.powerbi.com/groups/target/reports/target-report";
  const { server, url, getRequestBody, getExtractionBodies } = await startUiServer({
    status: "PASS",
    source: {
      environment: "Snowflake",
      verified: true,
      workspace_name: "Supply Chain Dashboards",
      report_name: "LTMO",
      report_url: sourceUrl,
    },
    target: {
      environment: "GCP",
      verified: true,
      workspace_name: "Tredence Supply Chain Dashboards",
      report_name: "LTMO GCP",
      report_url: targetUrl,
    },
    source_report_url: sourceUrl,
    target_report_url: targetUrl,
    errors: [],
  });
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage();
    await page.goto(url);
    await page.locator("#dashboard-config-details > summary").click();
    await page.getByRole("textbox", { name: "Workspace Name, row 1" })
      .fill("Supply Chain Dashboards");
    await page.getByRole("textbox", { name: "Report Name, row 1" }).fill("LTMO");
    await page.getByRole("button", { name: "Catch links" }).click();
    await page.waitForFunction(() =>
      document.querySelector("#dashboard-config-link-status")?.dataset.status === "PASS",
    );

    assert.deepEqual(getRequestBody(), {
      workspace_name: "Supply Chain Dashboards",
      semantic_model_name: "",
      report_name: "LTMO",
    });
    await page.getByRole("button", { name: "Start" }).click();
    const deadline = Date.now() + 10_000;
    let finalRequest;
    while (Date.now() < deadline) {
      finalRequest = getExtractionBodies().find((body) => !body.scenarioDiscovery);
      if (finalRequest) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    assert.ok(finalRequest, "verified links should reach the comparison request");
    assert.deepEqual(finalRequest.reportMetadata, {
      dashboard_report_name: "LTMO / LTMO GCP",
      semantic_model_name: "",
      snowflake_workspace_name: "Supply Chain Dashboards",
      gcp_workspace_name: "Tredence Supply Chain Dashboards",
    });
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("initial DOM discovery shows the page capture error when validation is missing", async () => {
  const sourceUrl = "https://app.powerbi.com/groups/source/reports/source-report";
  const targetUrl = "https://app.powerbi.com/groups/target/reports/target-report";
  const captureError = "Cannot capture report before rendering completes: visible visuals: 0.";
  const { server, url, getExtractionBodies } = await startUiServer({}, {
    reports: [
      { tabs: [{ tabName: "Report", domValidation: { valid: true } }] },
      {
        tabs: [{
          tabName: "Weekly Trending",
          status: "error",
          error: captureError,
        }],
      },
    ],
  });
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage();
    await page.goto(url);
    await page.locator("#dashboard-config-details > summary").click();
    await page.getByRole("textbox", { name: "Snowflake report URL, row 1" }).fill(sourceUrl);
    await page.getByRole("textbox", { name: "GCP report URL, row 1" }).fill(targetUrl);
    await page.getByRole("button", { name: "Start" }).click();
    await page.waitForFunction(() =>
      document.querySelector("#status")?.textContent?.includes("Weekly Trending"),
    );

    assert.match(
      await page.locator("#status").innerText(),
      /Dashboard B \/ Weekly Trending: Page capture failed before DOM validation: Cannot capture report before rendering completes/,
    );
    assert.equal(getExtractionBodies().length, 1);
    assert.equal(getExtractionBodies()[0].scenarioDiscovery, true);
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("filter phases run without Midscene unless the slower option is selected", async () => {
  const sourceUrl = "https://app.powerbi.com/groups/source/reports/source-report";
  const targetUrl = "https://app.powerbi.com/groups/target/reports/target-report";
  const filterPlan = [
    { name: "Facility", value: "01 - Grand Rapids" },
    { name: "Supply Planner Hierarchy", value: "Alona Florenz" },
    { name: "Department", value: "MEAT" },
  ];
  const { server, url, getExtractionBodies, getScenarioGenerationBodies } =
    await startUiServer({});
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage();
    await page.goto(url);
    await page.locator("#dashboard-config-details > summary").click();
    await page.getByRole("textbox", { name: "Snowflake report URL, row 1" }).fill(sourceUrl);
    await page.getByRole("textbox", { name: "GCP report URL, row 1" }).fill(targetUrl);
    await page.locator("form .requirements-dropdown summary").click();
    await page.getByRole("checkbox", { name: /Run filter scenarios/ }).check();
    await page.getByRole("textbox", { name: "Ordered cumulative filter plan" })
      .fill(filterPlan.map(({ name, value }) => `${name} = ${value}`).join("\n"));
    assert.equal(await page.getByRole("checkbox", { name: /Use Midscene for slicer clearing/ }).isChecked(), false);
    await page.getByRole("button", { name: "Start" }).click();
    await page.waitForFunction(() =>
      document.querySelector("#status")?.textContent?.includes("Run test-run"),
    );

    const extractionBodies = getExtractionBodies();
    assert.equal(extractionBodies.length, 2);
    assert.equal(extractionBodies[0].scenarioDiscovery, true);
    assert.equal(extractionBodies[0].fullScenarioWorkflow, true);
    assert.deepEqual(extractionBodies[0].workflowPhases, ["filterScenarios"]);
    assert.equal(extractionBodies[0].useMidscene, false);
    assert.equal(extractionBodies[1].fullScenarioWorkflow, true);
    assert.equal(extractionBodies[1].useMidscene, false);
    assert.deepEqual(extractionBodies[1].workflowPhases, ["filterScenarios"]);
    assert.deepEqual(extractionBodies[1].filterPlan, filterPlan);
    assert.equal(getScenarioGenerationBodies()[0].useMidscene, false);
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Catch links fills the table and comparison inputs only after both sides verify", async () => {
  const sourceUrl = "https://app.powerbi.com/groups/source/reports/source-report";
  const targetUrl = "https://app.powerbi.com/groups/target/reports/target-report";
  const { server, url, getRequestBody } = await startUiServer({
    status: "PASS",
    source: {
      environment: "Snowflake",
      verified: true,
      workspace_name: "Supply Chain Dashboards",
      report_name: "LTMO",
      report_url: sourceUrl,
    },
    target: {
      environment: "GCP",
      verified: true,
      workspace_name: "Tredence Supply Chain Dashboards",
      report_name: "LTMO GCP",
      report_url: targetUrl,
    },
    source_report_url: sourceUrl,
    target_report_url: targetUrl,
    errors: [],
  });
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage();
    await page.goto(url);
    await enterDashboardDetails(page);
    await page.getByRole("button", { name: "Catch links" }).click();
    await page.locator("#dashboard-config-link-status").waitFor({
      state: "visible",
    });
    await page.waitForFunction(() =>
      document.querySelector("#dashboard-config-link-status")?.dataset.status === "PASS",
    );

    assert.deepEqual(getRequestBody(), {
      workspace_name: "Supply Chain Dashboards",
      semantic_model_name: "Inventory Insights",
      report_name: "LTMO",
    });
    assert.equal(await page.locator('input[name="urlA"]').inputValue(), sourceUrl);
    assert.equal(await page.locator('input[name="urlB"]').inputValue(), targetUrl);
    assert.equal(
      await page.locator('#dashboard-config-rows .dashboard-config-url-input[data-field="snowflakeLink"] + a')
        .getAttribute("href"),
      sourceUrl,
    );
    assert.equal(
      await page.locator('#dashboard-config-rows .dashboard-config-url-input[data-field="gcpLink"] + a')
        .getAttribute("href"),
      targetUrl,
    );
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("keeps semantic model as DOCX metadata rather than a link-lookup criterion", async () => {
  const sourceUrl = "https://app.powerbi.com/groups/source/reports/source-report";
  const targetUrl = "https://app.powerbi.com/groups/target/reports/target-report";
  const { server, url, getExtractionBodies } = await startUiServer({
    status: "PASS",
    source: {
      environment: "Snowflake",
      verified: true,
      workspace_name: "Supply Chain Dashboards",
      report_name: "LTMO",
      report_url: sourceUrl,
    },
    target: {
      environment: "GCP",
      verified: true,
      workspace_name: "Tredence Supply Chain Dashboards",
      report_name: "LTMO GCP",
      report_url: targetUrl,
    },
    source_report_url: sourceUrl,
    target_report_url: targetUrl,
    errors: [],
  });
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage();
    await page.goto(url);
    await enterDashboardDetails(page);
    await page.getByRole("button", { name: "Catch links" }).click();
    await page.waitForFunction(() =>
      document.querySelector("#dashboard-config-link-status")?.dataset.status === "PASS",
    );
    await page.getByRole("button", { name: "Start" }).click();

    const deadline = Date.now() + 10_000;
    let finalRequest;
    while (Date.now() < deadline) {
      finalRequest = getExtractionBodies().find((body) => !body.scenarioDiscovery);
      if (finalRequest) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(finalRequest, "the final comparison request should be sent");
    assert.deepEqual(finalRequest.reportMetadata, {
      dashboard_report_name: "LTMO / LTMO GCP",
      semantic_model_name: "Inventory Insights",
      snowflake_workspace_name: "Supply Chain Dashboards",
      gcp_workspace_name: "Tredence Supply Chain Dashboards",
    });
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Catch links does not populate either comparison input from a partial result", async () => {
  const sourceUrl = "https://app.powerbi.com/groups/source/reports/source-report";
  const { server, url } = await startUiServer({
    status: "FAIL",
    source: {
      environment: "Snowflake",
      verified: true,
      report_url: sourceUrl,
    },
    target: {
      environment: "GCP",
      verified: false,
      status: "FAIL",
      error: "Target report was not found.",
    },
    source_report_url: null,
    target_report_url: null,
    errors: ["GCP: Target report was not found."],
  });
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage();
    await page.goto(url);
    await enterDashboardDetails(page);
    await page.getByRole("button", { name: "Catch links" }).click();
    await page.waitForFunction(() =>
      document.querySelector("#dashboard-config-link-status")?.dataset.status === "FAIL",
    );

    assert.equal(await page.locator('input[name="urlA"]').inputValue(), "");
    assert.equal(await page.locator('input[name="urlB"]').inputValue(), "");
    assert.equal(
      await page.locator('#dashboard-config-rows .dashboard-config-url-input[data-field="snowflakeLink"]')
        .inputValue(),
      "",
    );
    assert.match(
      await page.locator("#dashboard-config-link-status").innerText(),
      /Target report was not found/,
    );
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("manual worksheet URLs can run a comparison without workspace metadata", async () => {
  const sourceUrl = "https://app.powerbi.com/groups/source/reports/source-report";
  const targetUrl = "https://app.powerbi.com/groups/target/reports/target-report";
  const { server, url, getExtractionBodies } = await startUiServer({});
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage();
    await page.goto(url);
    await page.locator("#dashboard-config-details > summary").click();
    assert.equal(await page.locator('input[name="tabParallelism"]').count(), 0);
    assert.equal(
      await page.getByText("Maximum tabs per dashboard in parallel", { exact: true }).count(),
      0,
    );
    assert.equal(await page.locator("#load-scenario").count(), 0);
    assert.equal(await page.getByRole("heading", { name: "Run settings", exact: true }).count(), 0);
    assert.equal(
      await page.getByText("Power BI | Playwright | Vertex AI", { exact: true }).count(),
      0,
    );
    await page.getByRole("textbox", { name: "Snowflake report URL, row 1" }).fill(sourceUrl);
    await page.getByRole("textbox", { name: "GCP report URL, row 1" }).fill(targetUrl);
    await page.getByRole("button", { name: "Start" }).click();

    const deadline = Date.now() + 10_000;
    let finalRequest;
    while (Date.now() < deadline) {
      finalRequest = getExtractionBodies().find((body) => !body.scenarioDiscovery);
      if (finalRequest) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    assert.ok(finalRequest, "the manual URLs should reach the comparison request");
    assert.equal(finalRequest.urlA, sourceUrl);
    assert.equal(finalRequest.urlB, targetUrl);
    assert.equal(finalRequest.tabParallelism, 4);
    assert.equal(getExtractionBodies()[0].tabParallelism, 4);
    assert.equal(finalRequest.reportMetadata, null);
    assert.equal(
      await page.locator("#dashboard-config-link-status").getAttribute("data-status"),
      "MANUAL",
    );
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Start blocks missing or non-report Power BI URLs", async () => {
  const sourceUrl = "https://app.powerbi.com/groups/source/reports/source-report";
  const { server, url, getExtractionBodies } = await startUiServer({});
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage();
    await page.goto(url);
    await page.locator("#dashboard-config-details > summary").click();
    await page.getByRole("textbox", { name: "Snowflake report URL, row 1" }).fill(sourceUrl);
    await page.getByRole("textbox", { name: "GCP report URL, row 1" }).fill("https://example.com/report");
    await page.getByRole("button", { name: "Start" }).click();

    assert.deepEqual(getExtractionBodies(), []);
    assert.match(
      await page.locator("#status").innerText(),
      /two valid Power BI report URLs/i,
    );
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Excel-style paste fills five worksheet columns across multiple rows", async () => {
  const sourceUrl1 = "https://app.powerbi.com/groups/source/reports/report-one";
  const targetUrl1 = "https://app.powerbi.com/groups/target/reports/report-one";
  const sourceUrl2 = "https://app.powerbi.com/groups/source/reports/report-two";
  const targetUrl2 = "https://app.powerbi.com/groups/target/reports/report-two";
  const { server, url } = await startUiServer({});
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage();
    await page.goto(url);
    await page.locator("#dashboard-config-details > summary").click();
    await pasteWorksheetRange(
      page,
      '#dashboard-config-rows [data-field="workspaceName"]',
      [
        `Workspace One\tModel One\tReport One\t${sourceUrl1}\t${targetUrl1}`,
        `Workspace Two\tModel Two\tReport Two\t${sourceUrl2}\t${targetUrl2}`,
      ].join("\n"),
    );

    const rows = page.locator("#dashboard-config-rows tr");
    assert.equal(await rows.count(), 2);
    const headerHeight = await page.locator(".dashboard-config-table thead tr:last-child")
      .evaluate((row) => row.getBoundingClientRect().height);
    const rowHeight = await rows.nth(0).evaluate((row) => row.getBoundingClientRect().height);
    const urlInputHeight = await rows.nth(0).locator(".dashboard-config-url-input").first()
      .evaluate((input) => input.getBoundingClientRect().height);
    assert.ok(headerHeight <= 34, `worksheet column header should be compact; got ${headerHeight}px`);
    assert.ok(
      rowHeight <= 40,
      `worksheet data row should be compact; got ${rowHeight}px with ${urlInputHeight}px URL inputs`,
    );
    assert.ok(urlInputHeight <= 30, `worksheet URL input should be compact; got ${urlInputHeight}px`);
    assert.equal(await rows.nth(0).locator('[data-field="workspaceName"]').innerText(), "Workspace One");
    assert.equal(await rows.nth(0).locator('[data-field="semanticModel"]').innerText(), "Model One");
    assert.equal(await rows.nth(0).locator('[data-field="reportName"]').innerText(), "Report One");
    assert.equal(
      await rows.nth(0).locator('[data-field="snowflakeLink"]').inputValue(),
      sourceUrl1,
    );
    assert.equal(await rows.nth(0).locator('[data-field="gcpLink"]').inputValue(), targetUrl1);
    assert.equal(
      await rows.nth(1).locator('[data-field="snowflakeLink"]').inputValue(),
      sourceUrl2,
    );
    assert.equal(await rows.nth(1).locator('[data-field="gcpLink"]').inputValue(), targetUrl2);
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
