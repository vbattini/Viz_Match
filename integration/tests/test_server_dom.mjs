import assert from "node:assert/strict";
import { createServer } from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import {
  collectAccessibilityScrolls,
  DRILL_DOWN_CONTROL_SELECTOR,
  DRILL_UP_CONTROL_SELECTOR,
  extractDom,
  launchAutomationBrowser,
  createAutomationContext,
  createAutomationPageContext,
  getBrowserExtensionEndpoint,
  getBrowserProfileDirectory,
  getBrowserUserDataDir,
  getBrowserEngine,
  getBrowserContextOptions,
  getBrowserLaunchOptions,
  isBrowserHeadless,
  isFilterPlanWorkflowEnabled,
  isFilterPlanWorkflowRequested,
  navigateToReportPage,
} from "../server.mjs";
import { validateDomSnapshot } from "../scenario_watchdog.mjs";

test("defaults to headless mode unless explicitly disabled", () => {
  assert.equal(isBrowserHeadless(undefined), true);
  assert.equal(isBrowserHeadless("true"), true);
  assert.equal(isBrowserHeadless("false"), false);
  assert.equal(isBrowserHeadless(" FALSE "), false);
});

test("defaults to Microsoft Edge for headed runs", () => {
  assert.equal(getBrowserEngine(undefined), "chromium");
  assert.deepEqual(getBrowserLaunchOptions(undefined), { headless: true });
  assert.deepEqual(getBrowserLaunchOptions("true"), { headless: true });
  assert.deepEqual(getBrowserLaunchOptions("false"), {
    headless: false,
    channel: "msedge",
    args: ["--start-maximized"],
  });
});

test("supports Playwright Firefox with headed and headless launch options", () => {
  assert.equal(getBrowserEngine(" firefox "), "firefox");
  assert.deepEqual(getBrowserLaunchOptions("false", "", "firefox"), {
    headless: false,
  });
  assert.deepEqual(getBrowserLaunchOptions("true", "", "firefox"), {
    headless: true,
  });
  assert.throws(
    () => getBrowserLaunchOptions("false", "Island.exe", "firefox"),
    /PBI_BROWSER_EXECUTABLE_PATH is supported only with the Chromium engine/,
  );
  assert.throws(
    () => getBrowserLaunchOptions("false", "", "webkit"),
    /Unsupported PBI_BROWSER_ENGINE/,
  );
});

test("uses a configured Chromium-compatible executable for headed runs", () => {
  const chromeExecutable = String.raw`C:\Program Files\Google\Chrome\Application\chrome.exe`;
  assert.deepEqual(getBrowserLaunchOptions("false", chromeExecutable), {
    headless: false,
    executablePath: chromeExecutable,
    args: ["--start-maximized"],
  });
  assert.deepEqual(getBrowserLaunchOptions("false", ` ${chromeExecutable} `), {
    headless: false,
    executablePath: chromeExecutable,
    args: ["--start-maximized"],
  });
});

test("adds Island's start-menu launch switch for headed runs", () => {
  const islandExecutable = String.raw`C:\Program Files\Island\Island\Application\Island.exe`;
  assert.deepEqual(getBrowserLaunchOptions("false", islandExecutable), {
    headless: false,
    executablePath: islandExecutable,
    args: ["--start-maximized", "--source-shortcut-location=start-menu"],
  });
  assert.deepEqual(getBrowserLaunchOptions("false", ` ${islandExecutable} `), {
    headless: false,
    executablePath: islandExecutable,
    args: ["--start-maximized", "--source-shortcut-location=start-menu"],
  });
  assert.deepEqual(getBrowserLaunchOptions("true", islandExecutable), {
    headless: true,
  });
});

test("selects a persistent Chromium profile when configured", () => {
  const chromeUserDataDir = String.raw`C:\Users\VijayBattini\AppData\Local\Google\Chrome\User Data`;
  const chromeExecutable = String.raw`C:\Program Files\Google\Chrome\Application\chrome.exe`;

  assert.equal(getBrowserUserDataDir(""), null);
  assert.equal(getBrowserUserDataDir(chromeUserDataDir), path.resolve(chromeUserDataDir));
  assert.equal(getBrowserUserDataDir(`"${chromeUserDataDir}"`), path.resolve(chromeUserDataDir));
  assert.equal(getBrowserProfileDirectory(undefined), "Default");
  assert.equal(getBrowserProfileDirectory(" Profile 2 "), "Profile 2");
  assert.deepEqual(
    getBrowserLaunchOptions("false", chromeExecutable, "chromium", "Profile 2"),
    {
      headless: false,
      args: ["--start-maximized", "--profile-directory=Profile 2"],
      executablePath: chromeExecutable,
    },
  );
  assert.throws(
    () => getBrowserProfileDirectory("..\\Other"),
    /single profile folder name/,
  );
});

test("rejects an executable path used as a persistent browser profile", () => {
  assert.throws(
    () => getBrowserUserDataDir(
      String.raw`"C:\Program Files\Island\Island\Application\Island.exe"`,
    ),
    /user-data directory, not its executable/,
  );
  assert.throws(
    () => getBrowserUserDataDir(
      String.raw`C:\Users\VijayBattini\Pictures\test3\integration\"C:\Program Files\Island\Island\Application`,
    ),
    /unquoted directory path/,
  );
  assert.throws(
    () => getBrowserProfileDirectory("Island.exe"),
    /Island\.exe belongs in PBI_BROWSER_EXECUTABLE_PATH/,
  );
});

test("rejects a Program Files installation directory as a persistent profile", () => {
  assert.throws(
    () => getBrowserUserDataDir(String.raw`C:\Program Files\Island\Island`),
    /points under Program Files/,
  );
});

test("rejects a Start Menu shortcut as a persistent browser profile", () => {
  assert.throws(
    () => getBrowserUserDataDir(
      String.raw`C:\ProgramData\Microsoft\Windows\Start Menu\Programs`,
    ),
    /points to the Windows Start Menu/,
  );
  assert.throws(
    () => getBrowserProfileDirectory("Island.lnk"),
    /Windows shortcut, not a profile folder/,
  );
});

test("validates Playwright Extension endpoints for Chrome and Edge profiles", () => {
  assert.equal(getBrowserExtensionEndpoint(""), null);
  assert.equal(
    getBrowserExtensionEndpoint(" extension://chrome/Profile%201 "),
    "extension://chrome/Profile%201",
  );
  assert.equal(
    getBrowserExtensionEndpoint("extension://msedge/Default"),
    "extension://msedge/Default",
  );
  const customChromiumEndpoint =
    "extension://chromium?executablePath=C%3A%5CIsland%5CIsland.exe&userDataDir=C%3A%5CProfiles%5CIsland";
  assert.equal(
    getBrowserExtensionEndpoint(customChromiumEndpoint),
    customChromiumEndpoint,
  );
  assert.throws(
    () => getBrowserExtensionEndpoint("https://chrome/Default"),
    /PBI_BROWSER_EXTENSION_ENDPOINT must be a Playwright Extension URL/,
  );
  assert.throws(
    () => getBrowserExtensionEndpoint("extension://firefox/Default"),
    /must target a supported Chromium profile/,
  );
  assert.throws(
    () => getBrowserExtensionEndpoint("extension://chrome/Profile%2F2"),
    /must target a supported Chromium profile/,
  );
});

test("uses the attached profile context and closes only automation-owned pages", async () => {
  const grantedPermissions = [];
  const existingPage = {
    closed: false,
    isClosed() {
      return this.closed;
    },
    async close() {
      this.closed = true;
    },
  };
  const automationPage = {
    closed: false,
    isClosed() {
      return this.closed;
    },
    async close() {
      this.closed = true;
    },
  };
  let contextClosed = false;
  const context = {
    pages: () => [existingPage, automationPage],
    async newPage() {
      return automationPage;
    },
    async grantPermissions(permissions, options) {
      grantedPermissions.push([permissions, options]);
    },
    async close() {
      contextClosed = true;
    },
  };
  const browser = { contexts: () => [context] };
  const pageContext = await createAutomationPageContext(browser, undefined, true);
  const page = await pageContext.context.newPage();
  await pageContext.close(page);

  assert.equal(pageContext.context, context);
  assert.equal(automationPage.closed, true);
  assert.equal(existingPage.closed, false);
  assert.equal(contextClosed, false);
  assert.deepEqual(
    grantedPermissions,
    getBrowserEngine(process.env.PBI_BROWSER_ENGINE) === "chromium"
      ? [[["local-network-access"], { origin: "https://app.powerbi.com" }]]
      : [],
  );
});

test("grants local-network access only to Power BI in owned Chromium contexts", async () => {
  const grantedPermissions = [];
  const context = {
    async grantPermissions(permissions, options) {
      grantedPermissions.push([permissions, options]);
    },
    async close() {},
  };
  const browser = {
    async newContext() {
      return context;
    },
  };
  const pageContext = await createAutomationPageContext(browser, undefined, false);
  await pageContext.close();

  assert.deepEqual(
    grantedPermissions,
    getBrowserEngine(process.env.PBI_BROWSER_ENGINE) === "chromium"
      ? [[["local-network-access"], { origin: "https://app.powerbi.com" }]]
      : [],
  );
});

test("retains browser authentication state in a persistent profile directory", async () => {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "viz-match-browser-profile-"));
  let context;
  try {
    context = await launchAutomationBrowser(
      undefined,
      userDataDir,
      { headless: true },
    );
    await context.addCookies([{
      name: "profile-session-check",
      value: "persisted",
      url: "https://powerbi.test",
      expires: Math.floor(Date.now() / 1000) + 3600,
    }]);
    await context.close();
    context = await launchAutomationBrowser(
      undefined,
      userDataDir,
      { headless: true },
    );

    assert.equal(
      (await context.cookies("https://powerbi.test"))
        .find(({ name }) => name === "profile-session-check")?.value,
      "persisted",
    );
  } finally {
    if (context) await context.close();
    await fs.rm(userDataDir, { recursive: true, force: true });
  }
});

test("captures auth state before closing a fresh browser context", async () => {
  const calls = [];
  const context = {
    async storageState() {
      calls.push("capture");
      return { cookies: [], origins: [] };
    },
    async close() {
      calls.push("close");
    },
  };
  const browser = {
    async newContext() {
      return context;
    },
  };
  const authStateRecorder = {
    async capture(capturedContext) {
      assert.equal(capturedContext, context);
      await capturedContext.storageState();
    },
  };
  const pageContext = await createAutomationPageContext(
    browser,
    undefined,
    false,
    authStateRecorder,
  );

  await pageContext.close();

  assert.deepEqual(calls, ["capture", "close"]);
});

test("does not save a local auth file before Power BI authentication is verified", async () => {
  let storageStateCalls = 0;
  let savedPath = null;
  const context = {
    async storageState() {
      storageStateCalls += 1;
    },
    async close() {},
  };
  const automationContext = await createAutomationContext(
    { async newContext() { return context; } },
    undefined,
    null,
    path.join(os.tmpdir(), "viz-match-auth-state-test.json"),
    (filePath) => { savedPath = filePath; },
    false,
  );

  await automationContext.close();

  assert.equal(storageStateCalls, 0);
  assert.equal(savedPath, null);
});

test("saves local auth state after Power BI authentication is verified", async () => {
  const authStatePath = path.join(os.tmpdir(), "viz-match-auth-state-test.json");
  const calls = [];
  const context = {
    async storageState(options) {
      calls.push(["save", options.path]);
    },
    async close() {
      calls.push(["close"]);
    },
  };
  let savedPath = null;
  const automationContext = await createAutomationContext(
    { async newContext() { return context; } },
    undefined,
    null,
    authStatePath,
    (filePath) => { savedPath = filePath; },
    false,
  );

  automationContext.markAuthenticated();
  await automationContext.close();

  assert.deepEqual(calls, [["save", authStatePath], ["close"]]);
  assert.equal(savedPath, authStatePath);
});

test("captures Secret Manager auth state only after Power BI authentication is verified", async () => {
  const captures = [];
  const contexts = [];
  const authStateRecorder = {
    async capture(context) {
      captures.push(context);
      await context.storageState();
    },
  };
  const browser = {
    async newContext() {
      const context = {
        async storageState() {},
        async close() {},
      };
      contexts.push(context);
      return context;
    },
  };

  const unverifiedContext = await createAutomationContext(
    browser,
    undefined,
    authStateRecorder,
    null,
    null,
    false,
  );
  await unverifiedContext.close();
  assert.deepEqual(captures, []);

  const verifiedContext = await createAutomationContext(
    browser,
    undefined,
    authStateRecorder,
    null,
    null,
    false,
  );
  verifiedContext.markAuthenticated();
  await verifiedContext.close();

  assert.deepEqual(captures, [contexts[1]]);
});

test("uses the display viewport in headed mode and fixed capture size headlessly", () => {
  assert.deepEqual(getBrowserContextOptions(undefined, false), {
    acceptDownloads: true,
    viewport: null,
  });
  assert.deepEqual(getBrowserContextOptions(undefined, true), {
    acceptDownloads: true,
    viewport: { width: 1920, height: 1080 },
  });
});

test("keeps explicit filter execution out of discovery requests", () => {
  const plan = [{ name: "Facility", value: "01 - Grand Rapids" }];
  const phases = ["filterScenarios"];
  assert.equal(isFilterPlanWorkflowEnabled({
    scenarioDiscovery: true,
    useMidscene: false,
    workflowPhases: phases,
  }), false);
  assert.equal(isFilterPlanWorkflowRequested({
    scenarioDiscovery: true,
    workflowPhases: phases,
  }), false);
  assert.equal(isFilterPlanWorkflowEnabled({
    scenarioDiscovery: false,
    useMidscene: false,
    workflowPhases: phases,
  }), true);
  assert.equal(isFilterPlanWorkflowRequested({
    scenarioDiscovery: false,
    workflowPhases: phases,
  }), true);
  assert.equal(isFilterPlanWorkflowEnabled({
    scenarioDiscovery: false,
    useMidscene: false,
    workflowPhases: phases,
  }), true);
  assert.equal(isFilterPlanWorkflowRequested({
    scenarioDiscovery: false,
    workflowPhases: phases,
  }), true);
});

test("associates table headers with a stable visual id instead of container text", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <style>
        .visualContainer { display: block; width: 500px; height: 300px; }
        button, [role="columnheader"], [role="heading"] {
          display: block; width: 200px; height: 24px;
        }
      </style>
      <div class="visualContainer" id="sales-table">
        <button>Scroll up</button>
        <button>Scroll down</button>
        <button>Scroll left</button>
        <button>Scroll right</button>
        <h2 role="heading">Fiscal Period</h2>
        <div role="columnheader">201805</div>
      </div>
      <div class="visualContainer" id="other-visual">
        <h2 role="heading">Sales Summary</h2>
      </div>
    `);

    const dom = await extractDom(page, ["columnHeaders", "visuals"]);
    assert.equal(dom.columnHeaders[0].associatedVisual, "sales-table");
    assert.equal(
      validateDomSnapshot(dom, ["columnHeaders"]).valid,
      true,
    );
  } finally {
    await browser.close();
  }
});

test("captures data-visual-type slicers during full DOM discovery", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" data-visual-type="slicer">
        <h2 role="heading">Facility Nbr Desc</h2>
        <div role="combobox">All</div>
      </div>
    `);

    const dom = await extractDom(page, ["dom"]);

    assert.deepEqual(
      dom.filters.map(({ filterName, selection, filterType }) => ({
        filterName,
        selection,
        filterType,
      })),
      [{ filterName: "Facility Nbr Desc", selection: "All", filterType: "slicer" }],
    );
  } finally {
    await browser.close();
  }
});

test("detects Power BI drill labels with or without the article", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <style>
        .visualContainer { display: block; width: 500px; height: 120px; }
        button { display: block; width: 220px; height: 24px; }
      </style>
      <div class="visualContainer" aria-label="Matrix with article">
        <button aria-label="Go to the next level in the hierarchy">
          Go to the next level in the hierarchy
        </button>
        <button aria-label="Go to the previous level in the hierarchy">
          Go to the previous level in the hierarchy
        </button>
      </div>
      <div class="visualContainer" aria-label="Matrix without article">
        <button aria-label="Go to next level">Go to next level</button>
        <button aria-label="Go to previous level">Go to previous level</button>
      </div>
    `);

    const dom = await extractDom(page, ["visuals"]);
    assert.equal(await page.locator(DRILL_DOWN_CONTROL_SELECTOR).count(), 2);
    assert.equal(await page.locator(DRILL_UP_CONTROL_SELECTOR).count(), 2);
    assert.deepEqual(
      dom.visuals.map((visual) => visual.containsDrillDownControls),
      [true, true],
    );
    assert.deepEqual(
      dom.visuals.map((visual) => visual.containsDrillUpControls),
      [true, true],
    );
  } finally {
    await browser.close();
  }
});

test("assigns scoped visual ids when headers and visuals lack accessible identities", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <style>
        .visualContainer { display: block; width: 500px; height: 300px; }
        [role="columnheader"] { display: block; width: 200px; height: 24px; }
      </style>
      <div class="visualContainer">
        <div role="columnheader">201805</div>
      </div>
      <div class="visualContainer"></div>
    `);

    const dom = await extractDom(page, ["columnHeaders", "visuals"]);
    assert.deepEqual(
      dom.visuals.map((visual) => visual.associatedVisual),
      ["dom-visual-1", "dom-visual-2"],
    );
    assert.deepEqual(
      dom.visuals.map((visual) => visual.associatedVisualStable),
      [false, false],
    );
    assert.equal(dom.columnHeaders[0].associatedVisual, "dom-visual-1");
    assert.equal(validateDomSnapshot(dom, ["columnHeaders"]).valid, true);
  } finally {
    await browser.close();
  }
});

test("uses a visible title to identify an expandable grid without dataVisualId", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <style>
        .visualContainer { display: block; width: 500px; height: 300px; }
        [role="columnheader"], [role="rowheader"], [role="gridcell"], button {
          display: block; width: 220px; height: 24px;
        }
      </style>
      <div class="visualContainer" aria-label="Activity by Period">
        <div role="grid">
          <div role="columnheader">Fiscal Year</div>
          <div role="columnheader">Fiscal Period</div>
          <div role="rowheader" class="expandableCell">2022</div>
          <div role="gridcell">202201</div>
          <button role="button" aria-label="Expanded">Expanded</button>
        </div>
      </div>
      <div class="visualContainer" aria-label="Flat report table">
        <div role="grid">
          <div role="columnheader">Customer</div>
          <div role="rowheader">Customer 1</div>
          <div role="gridcell">Value</div>
        </div>
      </div>
    `);

    const dom = await extractDom(page, ["visuals"]);
    assert.equal(dom.visuals[0].dataVisualId, "");
    assert.equal(dom.visuals[0].visualIdentity, "Activity by Period");
    assert.equal(dom.visuals[0].visualIdentityStable, true);
    assert.equal(dom.visuals[0].containsExpandableRows, true);
    assert.equal(dom.visuals[0].visualType, "Matrix");
    assert.equal(dom.visuals[1].visualType, "Table");
  } finally {
    await browser.close();
  }
});

test("uses a unique corroborated header signature for an unlabeled matrix only", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <style>
        .visualContainer { display: block; width: 500px; height: 300px; }
        [role="columnheader"], [role="rowheader"], [role="gridcell"], button {
          display: block; width: 220px; height: 24px;
        }
      </style>
      <div class="visualContainer">
        <div role="grid">
          <div role="columnheader">Fiscal Year</div>
          <div role="columnheader">Fiscal Period</div>
          <div role="rowheader" class="expandableCell" aria-expanded="false">2022</div>
          <div role="gridcell">202201</div>
        </div>
        <button aria-label="Expand row">Expand row</button>
      </div>
      <div class="visualContainer">
        <div role="grid">
          <div role="columnheader">Customer</div>
          <div role="columnheader">City</div>
          <div role="rowheader">Customer 1</div>
          <div role="gridcell">Chicago</div>
        </div>
      </div>
    `);

    const dom = await extractDom(page, ["columnHeaders", "visuals"]);
    assert.equal(dom.visuals[0].visualIdentity, "Fiscal Year|Fiscal Period");
    assert.equal(dom.visuals[0].visualIdentitySource, "hierarchy column headers");
    assert.equal(dom.visuals[0].visualIdentityStable, true);
    assert.equal(dom.visuals[0].visualType, "Matrix");
    assert.notEqual(dom.visuals[1].visualType, "Matrix");
    assert.equal(dom.visuals[1].visualIdentityStable, false);
    assert.equal(dom.columnHeaders[0].associatedVisual, "Fiscal Year|Fiscal Period");
    assert.equal(dom.columnHeaders[0].associatedVisualStable, true);
  } finally {
    await browser.close();
  }
});

test("associates portal-rendered headers with the smallest visual containing them", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <style>
        body { margin: 0; }
        .visualContainer {
          position: absolute; width: 400px; height: 200px;
        }
        #first { left: 0; top: 0; }
        #second { left: 500px; top: 0; }
        #portalHeader {
          position: absolute; left: 20px; top: 40px;
          width: 200px; height: 24px;
        }
      </style>
      <div id="first" class="visualContainer"></div>
      <div id="second" class="visualContainer"></div>
      <div id="portalHeader" role="columnheader">201805</div>
    `);

    const dom = await extractDom(page, ["columnHeaders", "visuals"]);
    assert.equal(dom.columnHeaders[0].associatedVisual, "first");
    assert.equal(validateDomSnapshot(dom, ["columnHeaders"]).valid, true);
  } finally {
    await browser.close();
  }
});

test("captures horizontally overflowing headers without visible scroll controls", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(`
      <style>
        .visualContainer { width: 300px; height: 160px; }
        #headerViewport { width: 260px; overflow-x: auto; }
        #wideHeaders { display: flex; width: 700px; }
        [role="columnheader"] { flex: 0 0 140px; height: 24px; }
      </style>
      <div class="visualContainer" id="table">
        <div id="headerViewport">
          <div id="wideHeaders">
            <div role="columnheader" aria-colindex="1">Customer</div>
            <div role="columnheader" aria-colindex="2">City</div>
            <div role="columnheader" aria-colindex="3">Department</div>
            <div role="columnheader" aria-colindex="4">Credit Reason</div>
            <div role="columnheader" aria-colindex="5">Amount</div>
          </div>
        </div>
      </div>
    `);
    await page.locator("#headerViewport").evaluate((element) => {
      element.scrollLeft = 35;
    });

    const result = await collectAccessibilityScrolls(page, ["columnHeaders"], true);

    assert.equal(result.directScrollFallback, true);
    assert.equal(result.horizontalOverflow, true);
    assert.equal(result.reachedEnd, true);
    assert.equal(result.returnedToStart, true);
    assert.equal(result.complete, true);
    assert.ok(result.rightSteps > 0);
    assert.deepEqual(
      result.mergedHeaders.map((header) => header.text),
      ["Customer", "City", "Department", "Credit Reason", "Amount"],
    );
    assert.equal(
      await page.locator("#headerViewport").evaluate((element) => element.scrollLeft),
      35,
    );
    assert.equal(
      await page.locator("#headerViewport").getAttribute("data-pbi-header-scroll-target"),
      null,
    );
  } finally {
    await browser.close();
  }
});

test("fails immediately when report navigation returns an HTTP error", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(503, { "content-type": "text/html" });
    response.write("<!doctype html><html><body>Service unavailable");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage();
    const startedAt = Date.now();
    await assert.rejects(
      navigateToReportPage(
        page,
        `http://127.0.0.1:${address.port}/report`,
        { waitUntil: "domcontentloaded", timeout: 60_000 },
      ),
      /Report navigation returned HTTP 503/,
    );
    assert.ok(Date.now() - startedAt < 5_000);
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
