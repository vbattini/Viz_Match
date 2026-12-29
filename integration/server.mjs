import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { chromium, firefox } from "playwright";
import {
  createAuthStateRecorder,
  createAuthStateSecretStore,
  normalizeAuthSecretName,
} from "./powerbi_auth_secret.mjs";
import { collectFilterDescriptors } from "./filter_capture.mjs";
import {
  cleanReportPageName,
  openPagesPaneIfNeeded,
  resolveScenarioPlanForPage,
  withReportPageFallback,
} from "./page_tabs.mjs";
import { collectSlicerOptionScrolls } from "./slicer_scroll.mjs";
import { runDashboardsConcurrently } from "./dashboard_concurrency.mjs";
import { createFilterScenarioCoordinator } from "./filter_scenario_coordinator.mjs";
import {
  catchReportLinks,
  DEFAULT_POWER_BI_HOME_URL,
  REPORT_LINK_STATUS,
} from "./report_links_agent.mjs";
import { readJson } from "./request_json.mjs";
import { captureReportVerticalScroll } from "./report_scroll.mjs";
import { resetReportViewToDefault } from "./report_reset.mjs";
import { fitReportZoomWithoutVerticalScroll } from "./report_zoom.mjs";
import { inferVisualRowHeaders } from "./row_header_inference.mjs";
import {
  createScenarioWatchdog,
  validateDomSnapshot,
  validateScenarioPlans,
  validateScenarioSteps,
} from "./scenario_watchdog.mjs";
import { activateReportTab } from "./tab_navigation.mjs";
import { PlaywrightAgent } from "@midscene/web";
import {
  clearAvailableSlicerSelections,
  executeInteractiveWorkflow,
  waitForReportRender,
} from "./scenario_workflow.mjs";
import {
  applySkippedRequirements,
  resolveRequirements,
} from "./scenario_requirements.mjs";
import { classifyVisualType } from "./visual_type.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(root, "..", ".env") });
const scenarioContract = JSON.parse(
  fs.readFileSync(new URL("./scenario_contract.json", import.meta.url), "utf8"),
);
const publicRoot = path.join(root, "public");
const captureViewport = { width: 1920, height: 1080 };
const runsRoot = path.resolve(root, "..", "output", "runs");
const host = process.env.PBI_UI_HOST || "127.0.0.1";
const port = Number.parseInt(process.env.PBI_UI_PORT || "8090", 10);
const maxBodyBytes = 16 * 1024 * 1024;
const defaultTimeoutMs = Number.parseInt(process.env.PBI_DEFAULT_TIMEOUT_MS || "300000", 10);
const reportSettleMs = Number.parseInt(process.env.PBI_REPORT_SETTLE_MS || "5000", 10);
const scenarioControlClickTimeoutMs = 10_000;

function isBrowserHeadless(value) {
  return String(value ?? "").trim().toLowerCase() !== "false";
}

function getBrowserEngine(value) {
  const engine = String(value ?? "chromium").trim().toLowerCase();
  if (engine === "chromium" || engine === "firefox") return engine;
  throw new Error(
    `Unsupported PBI_BROWSER_ENGINE "${value}". Expected "chromium" or "firefox".`,
  );
}

function getBrowserUserDataDir(value) {
  const rawDirectory = typeof value === "string" ? value.trim() : "";
  const configuredDirectory = rawDirectory.startsWith('"') &&
    rawDirectory.endsWith('"')
    ? rawDirectory.slice(1, -1).trim()
    : rawDirectory;
  if (!configuredDirectory) return null;
  if (configuredDirectory.includes('"')) {
    throw new Error(
      "PBI_BROWSER_USER_DATA_DIR must be an unquoted directory path. Check that the Island Profile Path, not the Island executable, was entered.",
    );
  }
  if (/\.exe$/i.test(configuredDirectory)) {
    throw new Error(
      "PBI_BROWSER_USER_DATA_DIR must be the browser's user-data directory, not its executable. Set Island.exe in PBI_BROWSER_EXECUTABLE_PATH and use the directory from Island's chrome://version Profile Path.",
    );
  }
  if (
    process.platform === "win32" &&
    /(?:^|[\\/])Program Files(?: \(x86\))?[\\/]/i.test(configuredDirectory)
  ) {
    throw new Error(
      "PBI_BROWSER_USER_DATA_DIR points under Program Files, which is the browser installation location, not the signed-in profile. Copy the Profile Path field from Island's chrome://version page; keep Island.exe in PBI_BROWSER_EXECUTABLE_PATH.",
    );
  }
  if (/[\\/]Start Menu[\\/]Programs(?:[\\/]|$)/i.test(configuredDirectory)) {
    throw new Error(
      "PBI_BROWSER_USER_DATA_DIR points to the Windows Start Menu, not a browser profile. Island.lnk is only a shortcut; use the Profile Path field from Island's chrome://version page.",
    );
  }
  return path.isAbsolute(configuredDirectory)
    ? path.resolve(configuredDirectory)
    : path.resolve(root, configuredDirectory);
}

function getBrowserProfileDirectory(value) {
  const profileDirectory = typeof value === "string" && value.trim()
    ? value.trim()
    : "Default";
  if (
    profileDirectory === "." ||
    profileDirectory === ".." ||
    /[\\/]/.test(profileDirectory)
  ) {
    throw new Error(
      "PBI_BROWSER_PROFILE_DIRECTORY must be a single profile folder name, such as Default or Profile 1.",
    );
  }
  if (/\.exe$/i.test(profileDirectory)) {
    throw new Error(
      "PBI_BROWSER_PROFILE_DIRECTORY must be a profile folder name such as Default or Profile 1; Island.exe belongs in PBI_BROWSER_EXECUTABLE_PATH.",
    );
  }
  if (/\.lnk$/i.test(profileDirectory)) {
    throw new Error(
      "PBI_BROWSER_PROFILE_DIRECTORY is a Windows shortcut, not a profile folder. Copy Island's Profile Path field from chrome://version.",
    );
  }
  return profileDirectory;
}

function getBrowserExtensionEndpoint(value) {
  const endpoint = typeof value === "string" ? value.trim() : "";
  if (!endpoint) return null;

  let parsedEndpoint;
  try {
    parsedEndpoint = new URL(endpoint);
  } catch {
    throw new Error(
      'PBI_BROWSER_EXTENSION_ENDPOINT must be a Playwright Extension URL, such as "extension://chrome/Default".',
    );
  }
  if (parsedEndpoint.protocol !== "extension:") {
    throw new Error(
      'PBI_BROWSER_EXTENSION_ENDPOINT must be a Playwright Extension URL, such as "extension://chrome/Default".',
    );
  }
  const supportedChannels = new Set([
    "chrome",
    "chrome-beta",
    "chrome-canary",
    "chrome-dev",
    "chromium",
    "msedge",
    "msedge-beta",
    "msedge-canary",
    "msedge-dev",
  ]);
  const profileDirectory = parsedEndpoint.pathname.replace(/^\//, "");
  const supportedQueryParameters = new Set(["executablePath", "userDataDir"]);
  const unsupportedQueryParameter = [...parsedEndpoint.searchParams.keys()]
    .find((key) => !supportedQueryParameters.has(key));
  if (
    !supportedChannels.has(parsedEndpoint.hostname.toLowerCase()) ||
    parsedEndpoint.port ||
    parsedEndpoint.username ||
    parsedEndpoint.password ||
    parsedEndpoint.hash ||
    profileDirectory.includes("/") ||
    /%2f/i.test(profileDirectory) ||
    unsupportedQueryParameter
  ) {
    throw new Error(
      'PBI_BROWSER_EXTENSION_ENDPOINT must target a supported Chromium profile, such as "extension://chrome/Default" or "extension://msedge/Default".',
    );
  }
  return endpoint;
}

function getBrowserLaunchOptions(
  value,
  executablePath,
  engineValue = "chromium",
  profileDirectory = null,
) {
  const headless = isBrowserHeadless(value);
  const engine = getBrowserEngine(engineValue);
  const configuredExecutablePath = typeof executablePath === "string"
    ? executablePath.trim()
    : "";
  const configuredProfileDirectory = typeof profileDirectory === "string"
    ? profileDirectory.trim()
    : "";
  const isIslandExecutable = /(?:^|[\\/])island\.exe$/i.test(
    configuredExecutablePath,
  );
  if (engine === "firefox") {
    if (configuredProfileDirectory) {
      throw new Error(
        "PBI_BROWSER_PROFILE_DIRECTORY is supported only with the Chromium engine.",
      );
    }
    if (!headless && configuredExecutablePath) {
      throw new Error(
        "PBI_BROWSER_EXECUTABLE_PATH is supported only with the Chromium engine. " +
        "Firefox mode requires Playwright's bundled browser and cannot attach to a system Firefox profile.",
      );
    }
    return { headless };
  }
  const args = [
    ...(headless ? [] : ["--start-maximized"]),
    ...(!headless && isIslandExecutable
      ? ["--source-shortcut-location=start-menu"]
      : []),
    ...(configuredProfileDirectory
      ? [`--profile-directory=${configuredProfileDirectory}`]
      : []),
  ];
  const launchOptions = {
    headless,
    ...(args.length ? { args } : {}),
  };
  if (headless) return launchOptions;
  return configuredExecutablePath
    ? { ...launchOptions, executablePath: configuredExecutablePath }
    : { ...launchOptions, channel: "msedge" };
}

const browserEngine = getBrowserEngine(process.env.PBI_BROWSER_ENGINE);
const powerBiOrigin = new URL(DEFAULT_POWER_BI_HOME_URL).origin;
const browserUserDataDir = getBrowserUserDataDir(process.env.PBI_BROWSER_USER_DATA_DIR);
if (browserUserDataDir && browserEngine !== "chromium") {
  throw new Error("PBI_BROWSER_USER_DATA_DIR is supported only with the Chromium engine.");
}
const browserExtensionEndpoint = getBrowserExtensionEndpoint(
  process.env.PBI_BROWSER_EXTENSION_ENDPOINT,
);
if (browserExtensionEndpoint && browserEngine !== "chromium") {
  throw new Error(
    "PBI_BROWSER_EXTENSION_ENDPOINT is supported only with the Chromium engine.",
  );
}
if (browserExtensionEndpoint && browserUserDataDir) {
  throw new Error(
    "Set either PBI_BROWSER_EXTENSION_ENDPOINT or PBI_BROWSER_USER_DATA_DIR, not both.",
  );
}
if (
  browserExtensionEndpoint &&
  process.env.PBI_BROWSER_EXECUTABLE_PATH?.trim()
) {
  throw new Error(
    "PBI_BROWSER_EXECUTABLE_PATH is not used with PBI_BROWSER_EXTENSION_ENDPOINT; remove it from the environment.",
  );
}
if (
  browserExtensionEndpoint &&
  process.env.POWERBI_STORAGE_STATE?.trim()
) {
  throw new Error(
    "Clear POWERBI_STORAGE_STATE when using PBI_BROWSER_EXTENSION_ENDPOINT; authentication comes from the attached browser profile.",
  );
}
const browserUsesSharedProfile = Boolean(
  browserUserDataDir || browserExtensionEndpoint,
);
const powerBiAuthSecretName = normalizeAuthSecretName(
  process.env.PBI_AUTH_SECRET_NAME,
);
if (powerBiAuthSecretName && browserUsesSharedProfile) {
  throw new Error(
    "PBI_AUTH_SECRET_NAME cannot be used with a shared browser profile. " +
    "Use a fresh Playwright context; shared-profile cookies are not exported.",
  );
}
if (
  powerBiAuthSecretName &&
  process.env.POWERBI_STORAGE_STATE?.trim()
) {
  console.warn(
    "PBI_AUTH_SECRET_NAME is configured and takes precedence over POWERBI_STORAGE_STATE.",
  );
}
const powerBiAuthStateStore = powerBiAuthSecretName
  ? createAuthStateSecretStore(powerBiAuthSecretName)
  : null;
const browserProfileDirectory = browserUserDataDir
  ? getBrowserProfileDirectory(process.env.PBI_BROWSER_PROFILE_DIRECTORY)
  : null;
const browserType = browserEngine === "firefox" ? firefox : chromium;
const browserLaunchOptions = getBrowserLaunchOptions(
  process.env.PBI_HEADLESS,
  process.env.PBI_BROWSER_EXECUTABLE_PATH,
  browserEngine,
  browserProfileDirectory,
);

const DRILL_DOWN_CONTROL_SELECTOR = [
  "[aria-label*='Drill down' i]",
  "[title*='Drill down' i]",
  "[aria-label*='Go to the next level' i]",
  "[title*='Go to the next level' i]",
  "[aria-label*='Go to next level' i]",
  "[title*='Go to next level' i]",
  "button:has-text('Drill down')",
  "[role='button']:has-text('Drill down')",
  "[role='menuitem']:has-text('Drill down')",
  "button:has-text('Go to the next level')",
  "[role='button']:has-text('Go to the next level')",
  "[role='menuitem']:has-text('Go to the next level')",
  "button:has-text('Go to next level')",
  "[role='button']:has-text('Go to next level')",
  "[role='menuitem']:has-text('Go to next level')",
].join(", ");
const DRILL_UP_CONTROL_SELECTOR = [
  "[aria-label*='Drill up' i]",
  "[title*='Drill up' i]",
  "[aria-label*='Go to the previous level' i]",
  "[title*='Go to the previous level' i]",
  "[aria-label*='Go to previous level' i]",
  "[title*='Go to previous level' i]",
  "button:has-text('Drill up')",
  "[role='button']:has-text('Drill up')",
  "[role='menuitem']:has-text('Drill up')",
  "button:has-text('Go to the previous level')",
  "[role='button']:has-text('Go to the previous level')",
  "[role='menuitem']:has-text('Go to the previous level')",
  "button:has-text('Go to previous level')",
  "[role='button']:has-text('Go to previous level')",
  "[role='menuitem']:has-text('Go to previous level')",
].join(", ");
const maxScenarioSteps = Math.min(
  Number.parseInt(
    process.env.PBI_SCENARIO_MAX_STEPS || String(scenarioContract.limits.maxSteps),
    10,
  ),
  scenarioContract.limits.maxSteps,
);

const requirementLabels = {
  allReportFeatures: "All report features",
  drillDown: "Drill down",
  drillThrough: "Drill-through",
  drillExpand: "Drill expand to the lowest level",
  columnHeaders: "Column headers",
  rowHeaders: "Row-level headers",
  values: "Values",
  visuals: "Visual types and titles",
  filters: "Filters and slicers",
  filterOptions: "All slicer dropdown options (scroll up & down)",
  dom: "Full DOM feature inventory",
};

function sendJson(response, status, body) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function validateUrl(value) {
  const parsed = new URL(String(value || ""));
  if (parsed.protocol !== "https:" || parsed.hostname !== "app.powerbi.com") {
    throw new Error("Each URL must be an HTTPS app.powerbi.com URL.");
  }
  return parsed.toString();
}

function createRunArtifacts() {
  const runId = new Date().toISOString().replace(/[:.]/g, "-");
  const runDirectory = path.join(runsRoot, runId);
  fs.mkdirSync(runDirectory, { recursive: true });
  fs.mkdirSync(path.join(runDirectory, "screenshots"), { recursive: true });
  return { runId, runDirectory };
}

function saveRun(requestPayload, result, artifacts) {
  const { runId, runDirectory } = artifacts;
  fs.writeFileSync(
    path.join(runDirectory, "request.json"),
    JSON.stringify(requestPayload, null, 2),
    "utf8",
  );
  const scenarioFile = path.join(root, "scenario_generation.yml");
  if (requestPayload.scenarioYaml) {
    fs.writeFileSync(
      path.join(runDirectory, "scenario_generation.yml"),
      requestPayload.scenarioYaml,
      "utf8",
    );
  } else if (fs.existsSync(scenarioFile)) {
    fs.copyFileSync(scenarioFile, path.join(runDirectory, "scenario_generation.yml"));
  }
  fs.writeFileSync(
    path.join(runDirectory, "extraction_result.json"),
    JSON.stringify(result, null, 2),
    "utf8",
  );
  return {
    runId,
    directory: runDirectory,
    files: ["request.json", "scenario_generation.yml", "extraction_result.json", "screenshots/"],
  };
}

async function discoverPageState(page) {
  return page.evaluate(() => ({
    title: document.title,
    url: location.href,
    readyState: document.readyState,
    visibleTextLength: (document.body?.innerText || "").trim().length,
    elementCount: document.querySelectorAll("body *").length,
    tabs: [...document.querySelectorAll('[role="tab"], [data-page-name]')]
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      })
      .map((element) => (
        element.getAttribute("aria-label") ||
        element.getAttribute("data-page-name") ||
        element.innerText ||
        ""
      ).replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .slice(0, 100),
  }));
}

async function captureScenarioState(page, state, requirements, action, stepIndex, screenshot) {
  let screenshotResult = null;
  if (screenshot?.enabled) {
    try {
      await page.screenshot({ path: screenshot.path, fullPage: false });
      screenshotResult = { path: screenshot.relativePath };
    } catch (error) {
      screenshotResult = {
        path: screenshot.relativePath,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return {
    state,
    action,
    stepIndex,
    capturedAt: new Date().toISOString(),
    dom: await extractDom(page, requirements),
    screenshot: screenshotResult,
  };
}

function assertActionGuidance(guidance, action, target, targetId = null, requiredEvidence = []) {
  if (
    !guidance ||
    guidance.action !== action ||
    guidance.target !== target ||
    guidance.targetId !== targetId ||
    !Array.isArray(guidance.requiredEvidence) ||
    !requiredEvidence.every((field) => guidance.requiredEvidence.includes(field)) ||
    !guidance.instruction ||
    !Array.isArray(guidance.guardrails) ||
    !guidance.safeFallback
  ) {
    throw new Error(`Watchdog guidance is missing or mismatched for '${action}'.`);
  }
}

async function clickScenarioControl(
  page,
  selectors,
  visualIndex,
  guidance,
  action,
  target,
  targetId = null,
) {
  assertActionGuidance(
    guidance,
    action,
    target,
    targetId,
    ["visual_state_changed"],
  );
  for (const selector of selectors) {
    const scope = visualIndex === null
      ? page
      : page.locator(".visualContainer,[data-visual-id],[data-visual-type]")
        .filter({ visible: true })
        .nth(visualIndex);
    const control = scope.locator(selector).first();
    if (
      await control.count() &&
      await control.isVisible().catch(() => false) &&
      await control.isEnabled().catch(() => false)
    ) {
      await control.click({ timeout: scenarioControlClickTimeoutMs });
      return true;
    }
  }
  return false;
}

function contextOptions(storageState) {
  return getBrowserContextOptions(storageState, browserLaunchOptions.headless);
}

async function grantPowerBiLocalNetworkAccess(context) {
  if (browserEngine !== "chromium") return;
  await context.grantPermissions(
    ["local-network-access"],
    { origin: powerBiOrigin },
  );
}

async function launchAutomationBrowser(
  storageState,
  userDataDir = browserUserDataDir,
  launchOptions = browserLaunchOptions,
) {
  if (browserExtensionEndpoint) {
    try {
      return await browserType.connectOverCDP(browserExtensionEndpoint, {
        timeout: Math.max(defaultTimeoutMs, 30_000),
        headers: {
          "x-playwright-extension-client-name": "Viz Match Power BI Validator",
          "x-playwright-extension-tab-group": "false",
        },
      });
    } catch (error) {
      throw new Error(
        `Could not connect to the browser profile at "${browserExtensionEndpoint}". ` +
        "Install the Playwright Extension in that Chrome or Edge profile and approve " +
        "the connection in the browser. " +
        (error instanceof Error ? error.message : String(error)),
      );
    }
  }
  if (userDataDir) {
    try {
      return await browserType.launchPersistentContext(userDataDir, {
        ...launchOptions,
        ...getBrowserContextOptions(storageState, launchOptions.headless),
      });
    } catch (error) {
      throw new Error(
        `Could not launch the persistent browser profile at "${userDataDir}". ` +
        "Close all browser windows using that profile and verify the configured " +
        "browser executable and profile folder. " +
        (error instanceof Error ? error.message : String(error)),
      );
    }
  }
  return browserType.launch(launchOptions);
}

function getSharedProfileContext(browser) {
  if (browserUserDataDir) return browser;
  const context = browser.contexts?.()[0];
  if (!context) {
    throw new Error(
      "The browser extension connection did not expose a profile context. " +
      "Approve the Playwright connection in the browser and retry.",
    );
  }
  return context;
}

async function createAutomationPageContext(
  browser,
  storageState,
  useSharedProfile = browserUsesSharedProfile,
  authStateRecorder = null,
) {
  if (useSharedProfile) {
    const context = getSharedProfileContext(browser);
    await grantPowerBiLocalNetworkAccess(context);
    return {
      context,
      close: closeOwnedPage,
    };
  }
  const context = await browser.newContext(contextOptions(storageState));
  try {
    await grantPowerBiLocalNetworkAccess(context);
  } catch (error) {
    await context.close();
    throw error;
  }
  return {
    context,
    close: async () => {
      try {
        if (authStateRecorder) await authStateRecorder.capture(context);
      } finally {
        await context.close();
      }
    },
  };
}

async function closeOwnedPage(page) {
  if (page && !page.isClosed()) await page.close();
}

async function createAutomationContext(
  browser,
  storageState,
  authStateRecorder = null,
  localAuthStatePath = null,
  onAuthStateSaved = null,
  useSharedProfile = browserUsesSharedProfile,
) {
  const pageContext = await createAutomationPageContext(
    browser,
    storageState,
    useSharedProfile,
    null,
  );
  let page;
  let authenticated = false;
  return {
    markAuthenticated() {
      authenticated = true;
    },
    newPage: async () => {
      page = await pageContext.context.newPage();
      return page;
    },
    close: async () => {
      let authStateSaved = false;
      try {
        if (authenticated && authStateRecorder) {
          await authStateRecorder.capture(pageContext.context);
        }
        if (authenticated && localAuthStatePath) {
          await pageContext.context.storageState({ path: localAuthStatePath });
          authStateSaved = true;
        }
      } finally {
        await pageContext.close(page);
      }
      if (authStateSaved && onAuthStateSaved) onAuthStateSaved(localAuthStatePath);
    },
  };
}

async function navigateToReportPage(page, url, options) {
  let resolveErrorResponse;
  const errorResponse = new Promise((resolve) => {
    resolveErrorResponse = resolve;
  });
  const onResponse = (response) => {
    const request = response.request();
    if (
      request.isNavigationRequest() &&
      request.frame() === page.mainFrame() &&
      response.status() >= 400
    ) {
      resolveErrorResponse(response);
    }
  };
  page.on("response", onResponse);
  try {
    const navigation = page.goto(url, options).then(
      (response) => ({ response }),
      (error) => ({ error }),
    );
    const result = await Promise.race([
      navigation,
      errorResponse.then((response) => ({ errorResponse: response })),
    ]);
    if (result.errorResponse) {
      throw new Error(
        `Report navigation returned HTTP ${result.errorResponse.status()}.`,
      );
    }
    if (result.error) throw result.error;
    if (result.response && result.response.status() >= 400) {
      throw new Error(`Report navigation returned HTTP ${result.response.status()}.`);
    }
    return result.response;
  } finally {
    page.off("response", onResponse);
  }
}

function getBrowserContextOptions(storageState, headless) {
  return {
    ...(storageState ? { storageState } : {}),
    acceptDownloads: true,
    viewport: headless ? captureViewport : null,
  };
}

function secretManagerAuthError(action, error) {
  const detail = error instanceof Error ? ` ${error.message}` : ` ${String(error)}`;
  const wrapped = new Error(
    `Could not ${action} Power BI auth state in Google Cloud Secret Manager.${detail}`,
  );
  wrapped.statusCode = 503;
  return wrapped;
}

async function getPowerBiStorageState() {
  if (powerBiAuthStateStore) {
    try {
      return await powerBiAuthStateStore.load();
    } catch (error) {
      throw secretManagerAuthError("load", error);
    }
  }

  const configuredPath = process.env.POWERBI_STORAGE_STATE?.trim();
  if (!configuredPath) return undefined;
  return path.isAbsolute(configuredPath)
    ? path.resolve(configuredPath)
    : path.resolve(root, configuredPath);
}

async function persistPowerBiAuthState(authStateRecorder) {
  try {
    await authStateRecorder.persist();
  } catch (error) {
    throw secretManagerAuthError("save", error);
  }
}

function isFilterPlanWorkflowEnabled({ scenarioDiscovery, useMidscene, workflowPhases }) {
  return scenarioDiscovery !== true &&
    !useMidscene &&
    Array.isArray(workflowPhases) &&
    workflowPhases.length === 1 &&
    workflowPhases.includes("filterScenarios");
}

function isFilterPlanWorkflowRequested({ scenarioDiscovery, workflowPhases }) {
  return scenarioDiscovery !== true &&
    Array.isArray(workflowPhases) &&
    workflowPhases.includes("filterScenarios");
}

async function validateFreshScenarioTarget(page, target, targetId = null, action = "") {
  if (page.isClosed() || !page.url()) {
    return { valid: false, detail: "The active report page is no longer available." };
  }
  if ([
    "report_url",
    "report_page",
    "current_report_page",
    "current_report_state",
    "all_slicers",
  ].includes(target)) {
    return { valid: true, pageUrl: page.url() };
  }
  const visuals = page.locator(
    ".visualContainer,[data-visual-id],[data-visual-type]",
  ).filter({ visible: true });
  const visualCount = await visuals.count();
  const identityRequired = scenarioContract.targetIdentityRequiredByAction[action]?.includes(target);
  if (identityRequired && !targetId) {
    return {
      valid: false,
      detail: `Target '${target}' for action '${action}' requires a live target_id.`,
    };
  }
  if (targetId && /^dom-visual-\d+$/i.test(targetId.trim())) {
    return {
      valid: false,
      detail: `Target_id '${targetId}' is only an ordinal DOM association, not a stable visual identity.`,
    };
  }
  let resolvedVisualIndex = null;
  let resolvedVisualType = "";
  let visualDescriptors = [];
  if (targetId) {
    visualDescriptors = await visuals.evaluateAll((elements) => elements.map((element, index) => {
      const visibleTitle = [...element.querySelectorAll(
        "[data-visual-title],[role='heading'],[class*='visualTitle' i]",
      )].find((candidate) => {
        const rect = candidate.getBoundingClientRect();
        const style = getComputedStyle(candidate);
        return rect.width > 0 && rect.height > 0 &&
          style.display !== "none" && style.visibility !== "hidden";
      });
      const identifiers = [
          element.getAttribute("data-visual-id"),
          element.getAttribute("data-visual-title"),
          element.getAttribute("aria-label"),
          element.getAttribute("title"),
          element.id,
          visibleTitle?.getAttribute("data-visual-title"),
          visibleTitle?.innerText || visibleTitle?.textContent,
        ].filter((value) => typeof value === "string" && value.trim());
      const visible = (candidate) => {
        const rect = candidate.getBoundingClientRect();
        const style = getComputedStyle(candidate);
        return rect.width > 0 && rect.height > 0 &&
          style.display !== "none" && style.visibility !== "hidden" &&
          candidate.getAttribute("aria-hidden") !== "true";
      };
      const rowHeaders = [...element.querySelectorAll("[role='rowheader']")].filter(visible);
      const columnHeaders = [
        ...element.querySelectorAll("[role='columnheader'],th"),
      ].filter(visible);
      const columnHeaderLabels = columnHeaders.map((header) =>
        String(header.innerText || header.textContent || "").replace(/\s+/g, " ").trim(),
      ).filter(Boolean);
      const expandableRows = [
        ...element.querySelectorAll("[role='rowheader'],[class*='expandableCell' i]"),
      ].filter(visible).filter((row) =>
        row.hasAttribute("aria-expanded") ||
        /expandableCell/i.test(typeof row.className === "string" ? row.className : "") ||
        Boolean(row.querySelector(
          "[aria-label*='expand' i],[aria-label*='collapse' i]," +
          "[title*='expand' i],[title*='collapse' i]",
        )),
      );
      const hierarchyControls = [
        ...element.querySelectorAll("button,[role='button'],[role='menuitem']"),
      ].filter(visible).some((control) =>
        /\b(?:expanded|collapsed|expand|collapse)\b/i.test(
          `${control.getAttribute("aria-label") || ""} ${control.getAttribute("title") || ""}`,
        ),
      );
      const containsSlicer = /slicer/i.test(element.getAttribute("data-visual-type") || "") ||
        Boolean(element.querySelector(
          "[class*='slicer' i],[role='combobox'],[role='listbox']," +
          "[aria-haspopup='listbox'],[role='checkbox'],input[type='checkbox']," +
          "[role='radio'],input[type='radio']",
        ));
      const hasHierarchySemantics =
        Boolean(element.querySelector(
          "[role='treegrid'],[aria-level],[role='rowheader'][aria-expanded]",
        )) ||
        expandableRows.length > 0 ||
        hierarchyControls;
      const hierarchyIdentity =
        !containsSlicer &&
        Boolean(element.querySelector("[role='grid'],[role='table'],table")) &&
        rowHeaders.length > 0 &&
        columnHeaderLabels.length >= 2 &&
        hasHierarchySemantics
          ? columnHeaderLabels.join("|")
          : null;
      return {
        identifiers,
        hierarchyIdentity,
        dataVisualType: element.getAttribute("data-visual-type") || "",
        ariaLabel: element.getAttribute("aria-label") || "",
        title: element.getAttribute("title") || "",
        className: typeof element.className === "string" ? element.className : "",
        containsGrid: Boolean(element.querySelector("[role='grid']")),
        containsTable: Boolean(element.querySelector("[role='table'],table")),
        containsTreeGrid: Boolean(element.querySelector("[role='treegrid']")),
        containsHierarchicalRows:
          Boolean(element.querySelector("[aria-level],[role='rowheader'][aria-expanded]")) ||
          expandableRows.length > 0,
        containsExpandableRows: expandableRows.length > 0,
        containsHierarchyControls: hierarchyControls,
        containsRowHeaders: rowHeaders.length > 0,
        containsColumnHeaders: columnHeaders.length > 0,
        rowHeaderCount: rowHeaders.length,
        columnHeaderCount: columnHeaders.length,
      };
    }));
    const hierarchyIdentityCounts = new Map();
    for (const descriptor of visualDescriptors) {
      if (descriptor.hierarchyIdentity) {
        hierarchyIdentityCounts.set(
          descriptor.hierarchyIdentity,
          (hierarchyIdentityCounts.get(descriptor.hierarchyIdentity) || 0) + 1,
        );
      }
    }
    for (const descriptor of visualDescriptors) {
      if (
        descriptor.hierarchyIdentity &&
        hierarchyIdentityCounts.get(descriptor.hierarchyIdentity) === 1
      ) {
        descriptor.identifiers.push(descriptor.hierarchyIdentity);
      }
    }
    const normalizedTargetId = targetId.replace(/\s+/g, " ").trim().toLocaleLowerCase();
    const matches = visualDescriptors
      .map((descriptor, index) => ({ descriptor, index }))
      .filter(({ descriptor }) => descriptor.identifiers.some((identity) =>
        identity.replace(/\s+/g, " ").trim().toLocaleLowerCase() === normalizedTargetId));
    if (matches.length !== 1) {
      return {
        valid: false,
        detail: `Target_id '${targetId}' is stale or ambiguous in the current report DOM.`,
      };
    }
    resolvedVisualIndex = matches[0].index;
    resolvedVisualType = classifyVisualType(matches[0].descriptor).type;
    if (
      target === "table_or_matrix" &&
      !["Table", "Matrix"].includes(resolvedVisualType)
    ) {
      return {
        valid: false,
        detail: `Target_id '${targetId}' no longer resolves to a table or matrix.`,
      };
    }
  }
  if (["all_visible_visuals", "visual_container", "drilled_visual", "expanded_visual"].includes(target)) {
    return visualCount
      ? {
        valid: true,
        visibleVisualCount: visualCount,
        visualIndex: resolvedVisualIndex,
        targetId: targetId || null,
        targetIdentities: targetId
          ? visualDescriptors[resolvedVisualIndex]?.identifiers || []
          : [],
        visualType: resolvedVisualType || null,
      }
      : { valid: false, detail: `Target '${target}' is stale: no visible visual containers remain.` };
  }
  if (target === "table_or_matrix") {
    const descriptors = await visuals.evaluateAll((elements) => elements.map((element) => ({
      dataVisualType: element.getAttribute("data-visual-type") || "",
      ariaLabel: element.getAttribute("aria-label") || "",
      title: element.getAttribute("title") || "",
      className: typeof element.className === "string" ? element.className : "",
      containsGrid: Boolean(element.querySelector("[role='grid']")),
      containsTable: Boolean(element.querySelector("[role='table']")),
      containsTreeGrid: Boolean(element.querySelector("[role='treegrid']")),
      containsHierarchicalRows: Boolean(element.querySelector(
        "[aria-level],[role='rowheader'][aria-expanded],[class*='expandableCell' i]",
      )),
      containsExpandableRows: Boolean(element.querySelector("[class*='expandableCell' i]")),
      containsHierarchyControls: Boolean(element.querySelector(
        "[aria-label*='Expanded' i],[aria-label*='Collapsed' i]," +
        "[title*='Expanded' i],[title*='Collapsed' i]",
      )),
      containsRowHeaders: Boolean(element.querySelector("[role='rowheader']")),
      containsColumnHeaders: Boolean(element.querySelector("[role='columnheader'],th")),
      rowHeaderCount: element.querySelectorAll("[role='rowheader']").length,
      columnHeaderCount: element.querySelectorAll("[role='columnheader'],th").length,
    })));
    const count = descriptors.filter((visual) =>
      ["Table", "Matrix"].includes(classifyVisualType(visual).type),
    ).length;
    return count
      ? {
        valid: true,
        matchingVisualCount: count,
        visibleVisualCount: visualCount,
        visualIndex: resolvedVisualIndex,
        targetId: targetId || null,
        targetIdentities: targetId
          ? visualDescriptors[resolvedVisualIndex]?.identifiers || []
          : [],
        visualType: resolvedVisualType || null,
      }
      : { valid: false, detail: "Target 'table_or_matrix' is stale: no visible table or matrix visual was found." };
  }
  if (target === "data_point_or_hierarchy") {
    const actionableScope = resolvedVisualIndex === null
      ? page
      : visuals.nth(resolvedVisualIndex);
    const actionable = actionableScope.locator(
      "[role='gridcell'],[role='cell'],[role='graphics-symbol'],canvas," +
      "[aria-label*='drill' i],[title*='drill' i]",
    ).filter({ visible: true });
    const count = await actionable.count();
    return count
      ? {
        valid: true,
        actionableTargetCount: count,
        visualIndex: resolvedVisualIndex,
        targetId: targetId || null,
        targetIdentities: targetId
          ? visualDescriptors[resolvedVisualIndex]?.identifiers || []
          : [],
        visualType: resolvedVisualType || null,
      }
      : { valid: false, detail: "Target 'data_point_or_hierarchy' is stale: no visible actionable target remains." };
  }
  if (target === "all_filters") {
    const descriptors = await collectFilterDescriptors(page);
    return { valid: true, discoveredFilterCount: descriptors.length };
  }
  if (target === "filter" || target === "filter_option") {
    const slicers = page.locator(
      ".visualContainer[class*='slicer' i]," +
      ".visualContainer:has([class*='slicer' i])," +
      "[class*='slicer' i]",
    ).filter({ visible: true });
    const count = await slicers.count();
    return count
      ? { valid: true, visibleFilterCount: count }
      : { valid: false, detail: `Target '${target}' is stale: no visible filter control remains.` };
  }
  return {
    valid: false,
    detail: `Target '${target}' cannot be refreshed against the active report DOM.`,
  };
}

async function captureVisualStateSignature(page) {
  return page.evaluate(() => JSON.stringify(
    [...document.querySelectorAll(".visualContainer,[data-visual-id],[data-visual-type]")]
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 &&
          style.display !== "none" && style.visibility !== "hidden" &&
          element.getAttribute("aria-hidden") !== "true";
      })
      .map((element) => ({
        id: element.getAttribute("data-visual-id") || element.id || "",
        type: element.getAttribute("data-visual-type") || "",
        title: element.getAttribute("aria-label") || element.getAttribute("title") || "",
        text: String(element.innerText || "").replace(/\s+/g, " ").trim().slice(0, 4000),
      })),
  ));
}

async function executeScenarioSteps(
  page,
  tab,
  dashboardName,
  steps,
  requirements,
  useMidscene,
  workflowPhases,
  screenshotOptions,
  captureAllHeaders = false,
  initialScreenshotAllowed = true,
  other = "",
  filterScenarioCoordinator,
  dashboardIndex,
  hierarchyReset = null,
  initialSlicerClear = null,
  filterPlan = null,
) {
  const filterPlanWorkflow = isFilterPlanWorkflowEnabled({
    scenarioDiscovery: false,
    useMidscene,
    workflowPhases,
  });
  const planValidation = validateScenarioSteps(steps, {
    requirements,
    useMidscene,
    filterPlanWorkflow,
    other,
    maxSteps: maxScenarioSteps,
  });
  if (!planValidation.valid) {
    throw new Error(`Scenario plan validation failed: ${planValidation.errors.join(" ")}`);
  }
  const approvedSteps = steps;
  const filterPaneHidden = await hideVisibleFilterPane(page);
  if (!filterPaneHidden) {
    throw new Error(
      "The Power BI Show/hide filter pane could not be hidden before initial discovery.",
    );
  }
  const workflowRuns = (useMidscene || filterPlanWorkflow) &&
    approvedSteps.some((step) => step?.action === "execute_qa_workflow");
  const snapshotRequirements = workflowRuns
    ? requirements.filter(
      (requirement) => requirement !== "columnHeaders" && requirement !== "rowHeaders",
    )
    : requirements;
  const initialSnapshotRequirements = workflowRuns ? requirements : snapshotRequirements;
  const execution = {
    maxSteps: maxScenarioSteps,
    truncated: false,
    initialDiscovery: await discoverPageState(page),
    initialSlicerClear,
    stateSnapshots: [],
    steps: [],
    workflowEvidence: [],
  };
  const watchdog = createScenarioWatchdog(approvedSteps, {
    workflowPhases,
    mode: process.env.SCENARIO_WATCHDOG_MODE || "enforce",
  });
  const screenshotDirectory = screenshotOptions?.directory;
  if (screenshotOptions?.enabled && screenshotDirectory) {
    fs.mkdirSync(screenshotDirectory, { recursive: true });
  }
  const screenshotFor = (state, stepIndex, action = "") => {
    if (
      !screenshotOptions?.enabled ||
      !screenshotDirectory ||
      (!initialScreenshotAllowed && state === "initial-discovery") ||
      (action && !["capture_screenshot", "scroll_report_page"].includes(action))
    ) {
      return null;
    }
    const fileName = `state-${String(stepIndex + 1).padStart(3, "0")}-${state}.png`;
    return {
      enabled: true,
      path: path.join(screenshotDirectory, fileName),
      relativePath: path.join(screenshotOptions.relativeDirectory, fileName),
    };
  };
  let renderReady = true;
  execution.stateSnapshots.push(
    await captureScenarioState(
      page,
      "initial",
      initialSnapshotRequirements,
      "initial_discovery",
      -1,
      screenshotFor("initial-discovery", -1),
    ),
  );
  execution.initialDomValidation = validateDomSnapshot(
    execution.stateSnapshots[0].dom,
    snapshotRequirements,
  );
  if (!watchdog.validateInitialDom(execution.initialDomValidation)) {
    execution.watchdog = watchdog.finish(execution.initialDomValidation);
    return execution;
  }
  watchdog.startExecution();

  for (let index = 0; index < approvedSteps.length; index += 1) {
    const step = approvedSteps[index];
    const action = String(step.action || "").trim();
    let targetFreshness;
    let stepGuidance;
    try {
      targetFreshness = await validateFreshScenarioTarget(
        page,
        step.target,
        step.target_id || null,
        action,
      );
      stepGuidance = watchdog.authorizeStep(index, step, targetFreshness);
      assertActionGuidance(
        stepGuidance,
        action,
        step.target,
        step.target_id || null,
        scenarioContract.requiredEvidenceByAction[action] || [],
      );
    } catch (error) {
      const failureDetail = error instanceof Error ? error.message : String(error);
      execution.steps.push({
        index,
        action,
        target: step.target || null,
        target_id: step.target_id || null,
        outcome: "blocked",
        detail: failureDetail,
        targetFreshness,
        guidance: stepGuidance,
      });
      watchdog.blockRemaining(failureDetail);
      execution.watchdog = watchdog.finish({ valid: false });
      return execution;
    }
    let outcome = "observed";
    let detail = "";
    let screenshotAllowed = renderReady;
    let actionSnapshotsCaptured = false;
    let visualStateBefore = null;
    let visualStateChanged = false;
    let scrollEvidence = null;
    try {
      if (!renderReady && action !== "wait_for_render") {
        outcome = "skipped";
        detail = "Skipped because dashboard rendering has not completed.";
        screenshotAllowed = false;
      } else if (action === "open_dashboard") {
        outcome = "already_open";
      } else if (action === "wait_for_render") {
        if (!renderReady) {
          const readiness = await waitForReportRender(
            page,
            reportSettleMs,
            defaultTimeoutMs,
          );
          renderReady = readiness.ready;
          if (!renderReady) detail = readiness.detail;
        }
        outcome = renderReady ? "waited" : "Unable to Verify";
        screenshotAllowed = renderReady;
      } else if (action === "clear_slicer_selections") {
        if (initialSlicerClear?.renderSettled !== true) {
          throw new Error("Initial slicer clearing was not verified before discovery.");
        }
        outcome = "completed";
        detail = `Verified ${initialSlicerClear.clearedSlicerNames.length} selected slicer(s) cleared; rendering settled.`;
      } else if (action === "scroll_report_page") {
        const scrollResult = await captureReportVerticalScroll(
          page,
          async (position) => {
            const readiness = await waitForReportRender(
              page,
              reportSettleMs,
              defaultTimeoutMs,
            );
            if (!readiness.ready) {
              throw new Error(
                `Report did not render after vertical scrolling: ${readiness.detail}`,
              );
            }
            const state = `scroll-${String(position.index).padStart(3, "0")}`;
            execution.stateSnapshots.push(
              await captureScenarioState(
                page,
                state,
                snapshotRequirements,
                action,
                index,
                screenshotFor(state, index, action),
              ),
            );
          },
        );
        scrollEvidence = scrollResult.positions;
        actionSnapshotsCaptured = scrollResult.positions.length > 0;
        outcome = scrollResult.status;
        detail = scrollResult.detail;
      } else if (action === "drill_down") {
        visualStateBefore = await captureVisualStateSignature(page);
        const clicked = await clickScenarioControl(page, [
          DRILL_DOWN_CONTROL_SELECTOR,
        ], targetFreshness?.visualIndex ?? null, stepGuidance, action, step.target, step.target_id || null);
        if (clicked) outcome = "clicked";
        else outcome = "not_found";
      } else if (action === "drill_up") {
        visualStateBefore = await captureVisualStateSignature(page);
        const clicked = await clickScenarioControl(page, [
          DRILL_UP_CONTROL_SELECTOR,
        ], targetFreshness?.visualIndex ?? null, stepGuidance, action, step.target, step.target_id || null);
        if (clicked) outcome = "clicked";
        else outcome = "not_found";
      } else if (action === "expand_hierarchy") {
        visualStateBefore = await captureVisualStateSignature(page);
        const clicked = await clickScenarioControl(page, [
          "[aria-label*='Expand all down one level' i], [title*='Expand all down one level' i]",
          "[aria-label*='Collapsed' i], [title*='Collapsed' i]",
        ], targetFreshness?.visualIndex ?? null, stepGuidance, action, step.target, step.target_id || null);
        if (clicked) outcome = "clicked";
        else outcome = "not_found";
      } else if (
        captureAllHeaders &&
        (action === "extract_column_headers" || action === "extract_all_report_features")
      ) {
        execution.columnHeaderCapture ||= await collectAccessibilityScrolls(
          page,
          ["columnHeaders"],
          true,
        );
        const capture = execution.columnHeaderCapture;
        outcome = capture.complete ? "captured" : "partial";
        detail = `Captured ${capture.mergedHeaders.length} headers across ${capture.snapshots.length} horizontal scroll positions; complete=${capture.complete}.`;
      } else if (action === "extract_filter_options") {
        execution.filterOptionCapture ||= await collectSlicerOptionScrolls(page);
        const capture = execution.filterOptionCapture;
        outcome = capture.complete ? "captured" : "partial";
        detail = `Captured options from ${capture.slicerCount} slicers; complete=${capture.complete}. ${capture.note}`;
      } else if (action === "find_drillable_visual") {
        const drillScope = targetFreshness?.visualIndex === null ||
          targetFreshness?.visualIndex === undefined
          ? page
          : page.locator(".visualContainer,[data-visual-id],[data-visual-type]")
            .filter({ visible: true })
            .nth(targetFreshness.visualIndex);
        const drillControls = drillScope.locator(DRILL_DOWN_CONTROL_SELECTOR).filter({ visible: true });
        const count = await drillControls.count();
        outcome = count ? "captured" : "not_found";
        detail = count
          ? `Found ${count} visible drill-down control(s).`
          : "No visible drill-down control was found.";
      } else if (
        action === "execute_qa_workflow" &&
        (useMidscene || filterPlanWorkflow)
      ) {
        try {
          const workflow = await executeInteractiveWorkflow({
            page,
            tab,
            dashboardName,
            requirements,
            workflowPhases,
            screenshotDirectory,
            relativeDirectory: screenshotOptions?.relativeDirectory || "screenshots",
            filterScenarioCoordinator,
            dashboardIndex,
            filterPlan,
            hierarchyReset,
            captureDom: (currentPage, requested) => extractDom(currentPage, requested),
            settleMs: reportSettleMs,
            actionGate: {
              authorizeWorkflowAction: async (workflowAction, target) => {
                const freshness = await validateFreshScenarioTarget(page, target);
                if (!freshness.valid) {
                  throw new Error(freshness.detail || `Workflow target '${target}' is stale.`);
                }
                return watchdog.authorizeWorkflowAction(workflowAction, target);
              },
              getWorkflowActionGuidance: (token) =>
                watchdog.getWorkflowActionGuidance(token),
              recordWorkflowAction: (...args) => watchdog.recordWorkflowAction(...args),
            },
          });
          execution.stateSnapshots.push(...workflow.stateSnapshots);
          execution.workflowEvidence.push(...workflow.workflowEvidence);
          execution.filterOptionCapture = workflow.filterOptionCapture;
          execution.postFilter1OptionCapture = workflow.postFilter1OptionCapture;
          execution.workflowStatus = workflow.status;
          execution.workflowExecutionCompleted = workflow.executionCompleted;
          execution.workflowPhases = workflow.workflowPhases;
          const completionAllowedStatuses = new Set([
            "completed",
            "skipped",
            "recovered",
            "unsupported",
            "Unable to Verify",
          ]);
          const incompleteStages = workflow.stages
            .filter((stage) => !completionAllowedStatuses.has(stage.status))
            .map((stage) => ({
              stage: stage.stage,
              status: stage.status,
              detail: stage.detail || stage.stopReason || "",
            }));
          const finalCaptureStable = workflow.stages.find(
            (stage) => stage.stage === "capture_final_state",
          )?.stable;
          const workflowFailureSummary = workflow.executionCompleted
            ? ""
            : [
              ...incompleteStages.map((stage) =>
                `${stage.stage}: ${stage.detail || stage.status}`),
              ...(finalCaptureStable === false
                ? ["The final read-only state capture did not stabilize."]
                : []),
            ].join(" ") || "The workflow completion criteria were not satisfied.";
          detail = JSON.stringify({
            status: workflow.status,
            executionCompleted: workflow.executionCompleted,
            selectedPhases: workflow.workflowPhases,
            stages: workflow.stages,
            workflowFailureSummary,
            filterScenarioScreenshots: workflow.filterScenarioScreenshots,
            renderRetries: workflow.renderRetries,
          });
          outcome = workflow.executionCompleted ? "completed" : "incomplete";
        } catch (error) {
          execution.workflowStatus = "incomplete";
          execution.workflowExecutionCompleted = false;
          const failureDetail = error instanceof Error ? error.message : String(error);
          execution.workflowEvidence.push({
            scenarioId: "workflow-failure",
            scenarioName: "Complete scenario workflow",
            dashboardName,
            pageName: tab.name,
            visualName: "Not identified",
            action: "Execute workflow",
            selectedFilters: [],
            screenshotPath: "",
            executionStatus: "failed",
            detail: failureDetail,
          });
          throw error;
        }
      } else if (action === "execute_qa_workflow") {
        outcome = "unsupported";
        detail = "The complete scenario workflow requires Midscene to be enabled.";
      } else if ([
        "initial_discovery",
        "extract_dom",
        "extract_all_report_features",
        "extract_visuals",
        "extract_filters",
        "extract_column_headers",
        "extract_row_headers",
        "extract_values",
        "extract_drill_through",
        "capture_screenshot",
      ].includes(action)) {
        outcome = "captured";
      } else {
        throw new Error(`No executor is registered for scenario action '${action}'.`);
      }
      if (
        renderReady &&
        ["drill_down", "drill_up", "expand_hierarchy"].includes(action) &&
        ["clicked", "midscene"].includes(outcome)
      ) {
        const readiness = await waitForReportRender(
          page,
          reportSettleMs,
          defaultTimeoutMs,
        );
        renderReady = readiness.ready;
        if (!renderReady) {
          outcome = "Unable to Verify";
          detail = [detail, readiness.detail].filter(Boolean).join(" ");
          screenshotAllowed = false;
        }
      }
      if (visualStateBefore !== null && ["clicked", "midscene"].includes(outcome) && renderReady) {
        const visualStateAfter = await captureVisualStateSignature(page);
        visualStateChanged = visualStateBefore !== visualStateAfter;
        if (!visualStateChanged) {
          outcome = "Unable to Verify";
          detail = [detail, "No visual state change was confirmed after the interaction."]
            .filter(Boolean).join(" ");
          screenshotAllowed = false;
        }
      }
      await page.waitForTimeout(100);
    } catch (error) {
      outcome = "error";
      detail = error instanceof Error ? error.message : String(error);
    }
    if (!actionSnapshotsCaptured) {
      execution.stateSnapshots.push(
        await captureScenarioState(
          page,
          `step_${index + 1}`,
          snapshotRequirements,
          action,
          index,
          screenshotAllowed
            ? screenshotFor(
              `step-${String(index + 1).padStart(3, "0")}`,
              index,
              action,
            )
            : null,
        ),
      );
    }
    const stepDom = execution.stateSnapshots.at(-1)?.dom;
    const stepEvidence = {};
    const targetEvidenceRecords = (field, records = stepDom?.[field]) => {
      if (!Array.isArray(records) || !step.target_id) return records;
      const aliases = new Set((targetFreshness?.targetIdentities || []).map((identity) =>
        String(identity).replace(/\s+/g, " ").trim().toLocaleLowerCase()));
      return records.filter((record) => {
        const association = [
          record?.associatedVisual,
          record?.visualId,
          record?.dataVisualId,
          record?.visualTitle,
        ].find((value) => typeof value === "string" && value.trim());
        if (!association) return targetFreshness?.visibleVisualCount === 1;
        return aliases.has(association.replace(/\s+/g, " ").trim().toLocaleLowerCase());
      });
    };
    if (action === "open_dashboard") stepEvidence.page_url = page.url();
    else if (action === "wait_for_render") stepEvidence.render_ready = renderReady;
    else if (action === "clear_slicer_selections") {
      stepEvidence.slicer_clear = initialSlicerClear;
      stepEvidence.render_ready = initialSlicerClear?.renderSettled === true;
    }
    else if (action === "initial_discovery" || action === "extract_dom") {
      stepEvidence.dom_snapshot = stepDom;
    } else if (action === "extract_all_report_features") {
      for (const field of [
        "visuals", "filters", "columnHeaders", "rowHeaders", "values",
        "drillDown", "drillThrough", "drillExpand",
      ]) stepEvidence[field] = stepDom?.[field];
    } else if (action === "extract_visuals") stepEvidence.visuals = stepDom?.visuals;
    else if (action === "extract_filters") stepEvidence.filters = stepDom?.filters;
    else if (action === "extract_filter_options") {
      stepEvidence.filter_options = execution.filterOptionCapture;
    } else if (action === "extract_column_headers") {
      stepEvidence.columnHeaders = execution.columnHeaderCapture?.mergedHeaders ??
        targetEvidenceRecords("columnHeaders");
      if (execution.columnHeaderCapture?.mergedHeaders) {
        stepEvidence.columnHeaders = targetEvidenceRecords(
          "columnHeaders",
          execution.columnHeaderCapture.mergedHeaders,
        );
      }
    } else if (action === "extract_row_headers") {
      stepEvidence.rowHeaders = targetEvidenceRecords("rowHeaders");
    } else if (action === "extract_values") {
      stepEvidence.values = targetEvidenceRecords("values");
    } else if (action === "find_drillable_visual") {
      stepEvidence.drillDown = targetEvidenceRecords("drillDown");
    } else if (action === "extract_drill_through") {
      stepEvidence.drillThrough = targetEvidenceRecords("drillThrough");
    }
    else if (["drill_down", "drill_up", "expand_hierarchy"].includes(action)) {
      stepEvidence.visual_state_changed = visualStateChanged;
    } else if (action === "scroll_report_page") stepEvidence.scroll_snapshots = scrollEvidence;
    else if (action === "execute_qa_workflow") {
      stepEvidence.workflow_completed = execution.workflowExecutionCompleted === true;
    } else if (action === "capture_screenshot") {
      stepEvidence.screenshot = execution.stateSnapshots.at(-1)?.screenshot;
    }
    execution.steps.push({
      index,
      action,
      target: step.target || null,
      target_id: step.target_id || null,
      outcome,
      detail,
      targetFreshness,
      guidance: stepGuidance,
      evidence: stepEvidence,
    });
    const stepSucceeded = watchdog.recordStep(index, outcome, detail, stepEvidence);
    if (!stepSucceeded) {
      watchdog.blockRemaining(`Execution stopped after step ${index + 1} ended as '${outcome}'.`);
      break;
    }
  }
  const finalSnapshot = execution.stateSnapshots[execution.stateSnapshots.length - 1];
  execution.finalDomValidation = validateDomSnapshot(
    finalSnapshot?.dom,
    snapshotRequirements,
  );
  execution.watchdog = watchdog.finish(execution.finalDomValidation);
  return execution;
}

async function extractDom(
  page,
  requirements,
  exhaustiveHeaders = false,
  includeRowHeaders = true,
) {
  const result = await page.evaluate(({
    requested,
    exhaustiveHeaders: useExhaustiveHeaders,
    includeRowHeaders: captureRowHeaders,
  }) => {
    const allFeatures = requested.includes("allReportFeatures");
    const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 &&
        style.display !== "none" && style.visibility !== "hidden" &&
        element.getAttribute("aria-hidden") !== "true";
    };
    const text = (element) => clean(element.innerText || element.textContent);
    const visualSelector = ".visualContainer,[data-visual-id],[data-visual-type]";
    const visualElements = [...document.querySelectorAll(visualSelector)]
      .filter(visible)
      .slice(0, 500);
    const visualOrdinals = new Map(
      visualElements.map((element, index) => [element, index + 1]),
    );
    const visualTitle = (element) => {
      const titleElement = [...element.querySelectorAll(
        "[data-visual-title],[role='heading'],[class*='visualTitle' i]",
      )].find(visible);
      return titleElement
        ? clean(titleElement.getAttribute("data-visual-title") || text(titleElement))
        : "";
    };
    const hierarchyIdentityCandidate = (element) => {
      const rowHeaders = [...element.querySelectorAll("[role='rowheader']")].filter(visible);
      const columnHeaderLabels = [
        ...element.querySelectorAll("[role='columnheader'],th"),
      ].filter(visible).map(text).filter(Boolean);
      const expandableRows = rowHeaders.filter((row) =>
        row.hasAttribute("aria-expanded") ||
        /expandableCell/i.test(typeof row.className === "string" ? row.className : "") ||
        Boolean(row.querySelector(
          "[aria-label*='expand' i],[aria-label*='collapse' i]," +
          "[title*='expand' i],[title*='collapse' i]",
        )),
      );
      const hierarchyControls = [...element.querySelectorAll(
        "button,[role='button'],[role='menuitem']",
      )].filter(visible).some((control) =>
        /\b(?:expanded|collapsed|expand|collapse)\b/i.test(
          `${control.getAttribute("aria-label") || ""} ${control.getAttribute("title") || ""}`,
        ),
      );
      const hasHierarchySemantics =
        Boolean(element.querySelector(
          "[role='treegrid'],[aria-level],[role='rowheader'][aria-expanded]",
        )) ||
        expandableRows.length > 0 ||
        hierarchyControls;
      const containsSlicer =
        /slicer/i.test(element.getAttribute("data-visual-type") || "") ||
        Boolean(element.querySelector(
          "[class*='slicer' i],[role='combobox'],[role='listbox']," +
          "[aria-haspopup='listbox'],[role='checkbox'],input[type='checkbox']," +
          "[role='radio'],input[type='radio']",
        ));
      if (
        containsSlicer ||
        !element.querySelector("[role='grid'],table,[role='table']") ||
        !rowHeaders.length ||
        columnHeaderLabels.length < 2 ||
        !hasHierarchySemantics
      ) return null;
      return columnHeaderLabels.join("|");
    };
    const hierarchyIdentityCounts = new Map();
    for (const element of visualElements) {
      const signature = hierarchyIdentityCandidate(element);
      if (signature) {
        hierarchyIdentityCounts.set(
          signature,
          (hierarchyIdentityCounts.get(signature) || 0) + 1,
        );
      }
    }
    const visualIdentityDetails = (element) => {
      const candidates = [
        ["data-visual-id", element.getAttribute("data-visual-id")],
        ["element id", element.id],
        ["visible title", visualTitle(element)],
        ["data-visual-title", element.getAttribute("data-visual-title")],
        ["aria-label", element.getAttribute("aria-label")],
        ["title attribute", element.getAttribute("title")],
      ];
      const stable = candidates.find(([, value]) => clean(value));
      if (stable) {
        return {
          identity: clean(stable[1]),
          source: stable[0],
          stable: true,
        };
      }
      const hierarchyIdentity = hierarchyIdentityCandidate(element);
      if (hierarchyIdentity && hierarchyIdentityCounts.get(hierarchyIdentity) === 1) {
        return {
          identity: hierarchyIdentity,
          source: "hierarchy column headers",
          stable: true,
        };
      }
      return {
        identity: visualOrdinals.has(element)
          ? `dom-visual-${visualOrdinals.get(element)}`
          : null,
        source: "ordinal fallback",
        stable: false,
      };
    };
    const visualIdentity = (element) => visualIdentityDetails(element).identity;
    const associatedVisualElement = (element) => {
      const closest = element.closest(visualSelector);
      if (closest && visualOrdinals.has(closest)) return closest;
      const rect = element.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      return visualElements
        .filter((candidate) => {
          const candidateRect = candidate.getBoundingClientRect();
          return centerX >= candidateRect.left &&
            centerX <= candidateRect.right &&
            centerY >= candidateRect.top &&
            centerY <= candidateRect.bottom;
        })
        .sort((left, right) => {
          const leftRect = left.getBoundingClientRect();
          const rightRect = right.getBoundingClientRect();
          return leftRect.width * leftRect.height - rightRect.width * rightRect.height;
        })[0] || null;
    };
    const descriptor = (element) => {
      const rect = element.getBoundingClientRect();
      const ariaLabel = element.getAttribute("aria-label") || "";
      const title = element.getAttribute("title") || "";
      const visual = associatedVisualElement(element);
      const associatedIdentity = visual ? visualIdentityDetails(visual) : null;
      return {
        tag: element.tagName.toLowerCase(),
        role: element.getAttribute("role") || "",
        ariaColIndex: element.getAttribute("aria-colindex") || "",
        ariaLabel,
        title,
        name: element.getAttribute("name") || "",
        ariaExpanded: element.getAttribute("aria-expanded") || "",
        ariaHasPopup: element.getAttribute("aria-haspopup") || "",
        disabled: element.hasAttribute("disabled") ||
          element.getAttribute("aria-disabled") === "true",
        text: text(element).slice(0, 500),
        id: element.id || "",
        className: typeof element.className === "string" ? element.className.slice(0, 300) : "",
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        associatedVisual: associatedIdentity?.identity || null,
        associatedVisualStable: associatedIdentity?.stable ?? null,
        associatedVisualIdentitySource: associatedIdentity?.source || null,
        isApplicationChrome: Boolean(
          element.closest("header,nav,[role='banner'],[role='navigation']"),
        ),
      };
    };
    const find = (selector, limit = 500) =>
      [...document.querySelectorAll(selector)].filter(visible).slice(0, limit).map(descriptor);
    const findVisuals = () =>
      visualElements.map((element) => {
          const titleText = visualTitle(element);
          const ariaLabel = element.getAttribute("aria-label") || "";
          const title = element.getAttribute("title") || "";
          const identity = visualIdentityDetails(element);
          const has = (selector) =>
            element.matches(selector) || Boolean(element.querySelector(selector));
          const visibleDescendants = (selector) =>
            [...element.querySelectorAll(selector)].filter(visible);
          const rowHeaders = visibleDescendants("[role='rowheader']");
          const columnHeaders = visibleDescendants("[role='columnheader'],th");
          const expandableRows = visibleDescendants(
            "[role='rowheader'],[class*='expandableCell' i]",
          ).filter((row) =>
            row.hasAttribute("aria-expanded") ||
            /expandableCell/i.test(typeof row.className === "string" ? row.className : "") ||
            Boolean(row.querySelector(
              "[aria-label*='expand' i],[aria-label*='collapse' i]," +
              "[title*='expand' i],[title*='collapse' i]",
            )),
          );
          const hierarchyControls = visibleDescendants(
            "button,[role='button'],[role='menuitem']",
          ).filter((control) =>
            /\b(?:expanded|collapsed|expand|collapse)\b/i.test(
              `${control.getAttribute("aria-label") || ""} ${control.getAttribute("title") || ""}`,
            ),
          );
          const drillControls = visibleDescendants(
            "button,[role='button'],[role='menuitem']",
          ).filter((control) =>
            /\b(?:drill up|drill down|go to (?:the )?next level|go to (?:the )?previous level)\b/i.test(
              `${control.getAttribute("aria-label") || ""} ${control.getAttribute("title") || ""} ${text(control)}`,
            ),
          );
          const drillDownControls = drillControls.filter((control) =>
            /\b(?:drill down|go to (?:the )?next level)\b/i.test(
              `${control.getAttribute("aria-label") || ""} ${control.getAttribute("title") || ""} ${text(control)}`,
            ),
          );
          const drillUpControls = drillControls.filter((control) =>
            /\b(?:drill up|go to (?:the )?previous level)\b/i.test(
              `${control.getAttribute("aria-label") || ""} ${control.getAttribute("title") || ""} ${text(control)}`,
            ),
          );
          return {
            ...descriptor(element),
            dataVisualId: element.getAttribute("data-visual-id") || "",
            visualIdentity: identity.identity,
            visualIdentitySource: identity.source,
            visualIdentityStable: identity.stable,
            dataVisualType: element.getAttribute("data-visual-type") || "",
            textWithLineBreaks: String(element.innerText || element.textContent || "").slice(0, 500),
            visualTitle: titleText || element.getAttribute("data-visual-title") ||
              ariaLabel || title || null,
            visualTitleSource: titleText
              ? "visible title element"
              : element.hasAttribute("data-visual-title")
                ? "data-visual-title"
                : ariaLabel
                  ? "aria-label"
                  : title
                    ? "title attribute"
                    : null,
            containsTreeGrid: has("[role='treegrid']"),
            containsHierarchicalRows:
              has("[aria-level],[role='rowheader'][aria-expanded]") ||
              expandableRows.length > 0,
            containsExpandableRows: expandableRows.length > 0,
            containsHierarchyControls: hierarchyControls.length > 0,
            containsDrillControls: drillControls.length > 0,
            containsDrillDownControls: drillDownControls.length > 0,
            containsDrillUpControls: drillUpControls.length > 0,
            containsGrid: has("[role='grid']"),
            containsTable: has("table,[role='table']"),
            containsRowHeaders: rowHeaders.length > 0,
            containsColumnHeaders: columnHeaders.length > 0,
            rowHeaderCount: rowHeaders.length,
            columnHeaderCount: columnHeaders.length,
            containsSlicer: /slicer/i.test(element.getAttribute("data-visual-type") || "") ||
              has("[class*='slicer' i]") &&
                has("[role='combobox'],[role='listbox'],[aria-haspopup='listbox']," +
                  "[aria-expanded],[class*='dropdown' i],[class*='slicerItemContainer' i]," +
                  "[role='checkbox'],input[type='checkbox']," +
                  "[role='radio'],input[type='radio']"),
            containsSearchInput: has(
              "[role='searchbox'],input[type='search'],input[placeholder*='search' i]",
            ),
            containsTextBox: has("[role='textbox']"),
          };
        });
    const labels = (selector) =>
      [...document.querySelectorAll(selector)]
        .filter(visible)
        .map((element) => clean(element.getAttribute("aria-label") || text(element)))
        .filter(Boolean);
    const result = {
      page: {
        title: document.title,
        url: location.href,
        viewport: { width: innerWidth, height: innerHeight },
      },
      domFeatures: {
        headings: find("h1,h2,h3,h4,h5,h6,[role='heading']"),
        buttons: find("button,[role='button'],[role='menuitem']"),
        links: find("a"),
        inputs: find("input,textarea,select,[role='combobox']"),
        grids: find("[role='grid'],[role='treegrid'],table"),
        visualContainers: findVisuals(),
      },
    };
    if (allFeatures) {
      result.allVisibleElements = find("body *", 10000);
    }

    if (allFeatures || requested.includes("columnHeaders")) {
      result.columnHeaders = find(
        "[role='columnheader'],th,[aria-colindex]:not([role='gridcell']):not([role='rowheader'])",
        useExhaustiveHeaders ? 10000 : 500,
      );
    }
    if (captureRowHeaders && (allFeatures || requested.includes("rowHeaders"))) {
      result.rowHeaders = find("[role='rowheader']");
    }
    if (allFeatures || requested.includes("values")) {
      result.values = find("[role='gridcell'],td");
    }
    if (allFeatures || requested.includes("drillDown")) {
      result.drillDown = labels("[aria-label*='Drill' i],[title*='Drill' i]");
    }
    if (allFeatures || requested.includes("drillThrough")) {
      result.drillThrough = labels(
        "[aria-label*='drill through' i],[title*='drill through' i],[aria-label*='drill-through' i],[title*='drill-through' i]",
      );
    }
    if (allFeatures || requested.includes("drillExpand")) {
      result.drillExpand = labels(
        "[aria-label*='Expand' i],[title*='Expand' i],[aria-label*='lowest level' i]",
      );
    }
    if (allFeatures || requested.includes("visuals")) {
      result.visuals = findVisuals();
    }
    if (
      allFeatures ||
      requested.includes("dom") ||
      requested.includes("filters") ||
      requested.includes("filterOptions")
    ) {
      result.filters = [];
    }
    return result;
  }, { requested: requirements, exhaustiveHeaders, includeRowHeaders });
  const enrichVisual = (visual) => {
    const classification = classifyVisualType(visual);
    return {
      ...visual,
      visualType: classification.type,
      visualTypeEvidence: classification.evidence,
      visualTypeConfidence: classification.confidence,
    };
  };
  const enrichVisuals = (visuals) =>
    Array.isArray(visuals) ? visuals.map(enrichVisual) : visuals;
  result.domFeatures.visualContainers = enrichVisuals(result.domFeatures.visualContainers);
  result.visuals = enrichVisuals(result.visuals);
  if (Array.isArray(result.rowHeaders)) {
    result.rowHeaders = inferVisualRowHeaders(
      result.domFeatures.visualContainers,
      result.rowHeaders,
    );
  }
  if (
    requirements.includes("allReportFeatures") ||
    requirements.includes("dom") ||
    requirements.includes("filters") ||
    requirements.includes("filterOptions")
  ) {
    result.filters = await collectFilterDescriptors(page);
  }
  return result;
}

async function collectLiveDom(page, requirements, exhaustive) {
  const result = await page.evaluate(async (requested) => {
    const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 &&
        style.display !== "none" && style.visibility !== "hidden" &&
        element.getAttribute("aria-hidden") !== "true";
    };
    const text = (element) => clean(element.innerText || element.textContent);
    const describe = (element) => {
      const rect = element.getBoundingClientRect();
      return {
        tag: element.tagName.toLowerCase(),
        role: element.getAttribute("role") || "",
        ariaLabel: element.getAttribute("aria-label") || "",
        text: text(element).slice(0, 500),
        id: element.id || "",
        className: typeof element.className === "string" ? element.className.slice(0, 300) : "",
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
    };
    const find = (selector, limit = 500) =>
      [...document.querySelectorAll(selector)].filter(visible).slice(0, limit).map(describe);
    const findVisuals = () =>
      [...document.querySelectorAll(".visualContainer,[data-visual-id],[data-visual-type]")]
        .filter(visible)
        .slice(0, 500)
        .map((element) => {
          const titleElement = [...element.querySelectorAll(
            "[data-visual-title],[role='heading'],[class*='visualTitle' i]",
          )].find(visible);
          const titleText = titleElement
            ? clean(titleElement.getAttribute("data-visual-title") || text(titleElement))
            : "";
          const ariaLabel = element.getAttribute("aria-label") || "";
          const title = element.getAttribute("title") || "";
          const has = (selector) =>
            element.matches(selector) || Boolean(element.querySelector(selector));
          const identityCandidates = [
            ["data-visual-id", element.getAttribute("data-visual-id")],
            ["element id", element.id],
            ["visible title", titleText],
            ["data-visual-title", element.getAttribute("data-visual-title")],
            ["aria-label", ariaLabel],
            ["title attribute", title],
          ];
          const stableIdentity = identityCandidates.find(([, value]) => clean(value));
          const visibleDescendants = (selector) =>
            [...element.querySelectorAll(selector)].filter(visible);
          const rowHeaders = visibleDescendants("[role='rowheader']");
          const columnHeaders = visibleDescendants("[role='columnheader'],th");
          const expandableRows = visibleDescendants(
            "[role='rowheader'],[class*='expandableCell' i]",
          ).filter((row) =>
            row.hasAttribute("aria-expanded") ||
            /expandableCell/i.test(typeof row.className === "string" ? row.className : "") ||
            Boolean(row.querySelector(
              "[aria-label*='expand' i],[aria-label*='collapse' i]," +
              "[title*='expand' i],[title*='collapse' i]",
            )),
          );
          const hierarchyControls = visibleDescendants(
            "button,[role='button'],[role='menuitem']",
          ).filter((control) =>
            /\b(?:expanded|collapsed|expand|collapse)\b/i.test(
              `${control.getAttribute("aria-label") || ""} ${control.getAttribute("title") || ""}`,
            ),
          );
          const drillControls = visibleDescendants(
            "button,[role='button'],[role='menuitem']",
          );
          const drillControlLabel = (control) =>
            `${control.getAttribute("aria-label") || ""} ${
              control.getAttribute("title") || ""
            } ${text(control)}`;
          const drillDownControls = drillControls.filter((control) =>
            /\b(?:drill down|go to (?:the )?next level)\b/i.test(drillControlLabel(control)),
          );
          const drillUpControls = drillControls.filter((control) =>
            /\b(?:drill up|go to (?:the )?previous level)\b/i.test(drillControlLabel(control)),
          );
          return {
            ...describe(element),
            dataVisualType: element.getAttribute("data-visual-type") || "",
            visualIdentity: stableIdentity ? clean(stableIdentity[1]) : null,
            visualIdentitySource: stableIdentity ? stableIdentity[0] : null,
            visualIdentityStable: Boolean(stableIdentity),
            title,
            textWithLineBreaks: String(element.innerText || element.textContent || "").slice(0, 500),
            visualTitle: titleText || element.getAttribute("data-visual-title") ||
              ariaLabel || title || null,
            visualTitleSource: titleText
              ? "visible title element"
              : element.hasAttribute("data-visual-title")
                ? "data-visual-title"
                : ariaLabel
                  ? "aria-label"
                  : title
                    ? "title attribute"
                    : null,
            containsTreeGrid: has("[role='treegrid']"),
            containsHierarchicalRows:
              has("[aria-level],[role='rowheader'][aria-expanded]") ||
              expandableRows.length > 0,
            containsExpandableRows: expandableRows.length > 0,
            containsHierarchyControls: hierarchyControls.length > 0,
            containsDrillControls: drillDownControls.length > 0 || drillUpControls.length > 0,
            containsDrillDownControls: drillDownControls.length > 0,
            containsDrillUpControls: drillUpControls.length > 0,
            containsGrid: has("[role='grid']"),
            containsTable: has("table,[role='table']"),
            containsRowHeaders: rowHeaders.length > 0,
            containsColumnHeaders: columnHeaders.length > 0,
            rowHeaderCount: rowHeaders.length,
            columnHeaderCount: columnHeaders.length,
            containsSlicer: has(
              "[class*='slicer' i],[role='combobox'],[role='listbox'],[aria-expanded]," +
              "[class*='dropdown' i]," +
              "[role='checkbox'],input[type='checkbox'],[role='radio'],input[type='radio']",
            ),
            containsTextBox: has("[role='textbox']"),
          };
        });
    const waitForRender = () =>
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const capture = () => {
      const snapshot = { capturedAt: new Date().toISOString() };
      if (requested.includes("columnHeaders")) {
        snapshot.columnHeaders = find(
          "[role='columnheader'],th,[aria-colindex]:not([role='gridcell']):not([role='rowheader'])",
        );
      }
      if (requested.includes("rowHeaders")) {
        snapshot.rowHeaders = find("[role='rowheader']");
      }
      if (requested.includes("values")) {
        snapshot.values = find("[role='gridcell'],td");
      }
      if (requested.includes("visuals") || requested.includes("rowHeaders")) {
        snapshot.visuals = findVisuals();
      }
      if (requested.includes("filters")) {
        snapshot.filters = find(
          "[role='combobox'],[role='listbox'],[aria-label*='filter' i],[class*='slicer' i]",
        );
      }
      if (requested.includes("drillDown")) {
        snapshot.drillDown = find("[aria-label*='Drill' i],[title*='Drill' i]");
      }
      if (requested.includes("drillExpand")) {
        snapshot.drillExpand = find(
          "[aria-label*='Expand' i],[title*='Expand' i],[aria-label*='lowest level' i]",
        );
      }
      if (requested.includes("dom")) {
        snapshot.elementCount = document.querySelectorAll("body *").length;
        snapshot.visibleElementSample = find("body *", 100);
      }
      return snapshot;
    };
    const scrollables = [...document.querySelectorAll("*")]
      .filter((element) => visible(element) &&
        (element.scrollHeight > element.clientHeight + 2 ||
          element.scrollWidth > element.clientWidth + 2))
      .slice(0, exhaustive ? 200 : 20);
    const snapshots = [];
    for (const element of scrollables) {
      if (snapshots.length >= (exhaustive ? 2000 : 80)) break;
      const originalTop = element.scrollTop;
      const originalLeft = element.scrollLeft;
      const yStep = Math.max(element.clientHeight * 0.8, 80);
      const xStep = Math.max(element.clientWidth * 0.8, 80);
      const positions = [{ top: 0, left: 0 }];
      for (let top = yStep; top < element.scrollHeight; top += yStep) {
        positions.push({ top: Math.min(top, element.scrollHeight - element.clientHeight), left: 0 });
      }
      for (let left = xStep; left < element.scrollWidth; left += xStep) {
        positions.push({ top: 0, left: Math.min(left, element.scrollWidth - element.clientWidth) });
      }
      for (const position of positions.slice(0, exhaustive ? positions.length : 12)) {
        if (snapshots.length >= (exhaustive ? 2000 : 80)) break;
        element.scrollTo(position.left, position.top);
        await waitForRender();
        snapshots.push({
          scrollContainer: describe(element),
          scrollTop: element.scrollTop,
          scrollLeft: element.scrollLeft,
          features: capture(),
        });
      }
      element.scrollTo(originalLeft, originalTop);
    }
    return {
      capturedLive: true,
      capturedAt: new Date().toISOString(),
      scrollableCount: scrollables.length,
      snapshotCount: snapshots.length,
      snapshots,
    };
  }, requirements);
  for (const snapshot of result.snapshots || []) {
    const visuals = snapshot.features?.visuals;
    if (Array.isArray(visuals)) {
      snapshot.features.visuals = visuals.map((visual) => {
        const classification = classifyVisualType(visual);
        return {
          ...visual,
          visualType: classification.type,
          visualTypeEvidence: classification.evidence,
          visualTypeConfidence: classification.confidence,
        };
      });
        if (Array.isArray(snapshot.features?.rowHeaders)) {
          snapshot.features.rowHeaders = inferVisualRowHeaders(
            snapshot.features.visuals,
            snapshot.features.rowHeaders,
          );
        }
    }
  }
  return result;
}

function headerKey(header) {
  const text = String(header.text || "").replace(/\s+/g, " ").trim();
  const index = String(header.ariaColIndex || "").trim();
  if (index) return `${header.role || ""}|column:${index}|${text}`;
  return [
    header.role || "",
    text,
    header.ariaLabel || "",
    header.title || "",
    header.id || "",
  ].join("|");
}

function mergeHeaderSequences(sequences) {
  let merged = [];
  for (const sequence of sequences) {
    const next = Array.isArray(sequence) ? sequence.filter((item) => item?.text) : [];
    if (!merged.length) {
      merged = [...next];
      continue;
    }
    const leftKeys = merged.map(headerKey);
    const rightKeys = next.map(headerKey);
    const overlap = Array.from({ length: leftKeys.length + 1 }, () =>
      new Uint16Array(rightKeys.length + 1),
    );
    for (let left = leftKeys.length - 1; left >= 0; left -= 1) {
      for (let right = rightKeys.length - 1; right >= 0; right -= 1) {
        overlap[left][right] = leftKeys[left] === rightKeys[right]
          ? overlap[left + 1][right + 1] + 1
          : Math.max(overlap[left + 1][right], overlap[left][right + 1]);
      }
    }
    const combined = [];
    let left = 0;
    let right = 0;
    while (left < leftKeys.length && right < rightKeys.length) {
      if (leftKeys[left] === rightKeys[right]) {
        combined.push(merged[left]);
        left += 1;
        right += 1;
      } else if (overlap[left + 1][right] >= overlap[left][right + 1]) {
        combined.push(merged[left]);
        left += 1;
      } else {
        combined.push(next[right]);
        right += 1;
      }
    }
    combined.push(...merged.slice(left), ...next.slice(right));
    merged = combined;
  }
  return merged;
}

async function headerSignature(page) {
  return page.evaluate(() => JSON.stringify(
    [...document.querySelectorAll(
      "[role='columnheader'],th,[aria-colindex]:not([role='gridcell']):not([role='rowheader'])",
    )]
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 &&
          style.display !== "none" && style.visibility !== "hidden" &&
          element.getAttribute("aria-hidden") !== "true";
      })
      .map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          text: (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim(),
          ariaColIndex: element.getAttribute("aria-colindex") || "",
          x: Math.round(rect.x),
        };
      }),
  ));
}

async function hasHorizontalHeaderOverflow(page) {
  return page.evaluate(() => {
    const headers = [...document.querySelectorAll("[role='columnheader'],th")];
    return headers.some((header) => {
      for (let element = header.parentElement; element; element = element.parentElement) {
        if (element.clientWidth > 0 && element.scrollWidth > element.clientWidth + 2) {
          return true;
        }
      }
      return false;
    });
  });
}

async function findHorizontalHeaderScrollTarget(page, attribute) {
  return page.evaluate((targetAttribute) => {
    const headerSelector =
      "[role='columnheader'],th," +
      "[aria-colindex]:not([role='gridcell']):not([role='rowheader'])";
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 &&
        style.display !== "none" && style.visibility !== "hidden" &&
        element.getAttribute("aria-hidden") !== "true";
    };
    const candidates = new Map();
    const headers = [...document.querySelectorAll(headerSelector)].filter(visible);
    for (const header of headers) {
      const visual = header.closest(
        ".visualContainer,[data-visual-id],[data-visual-container]",
      );
      if (!visual) continue;
      for (
        let element = header.parentElement;
        element && visual.contains(element);
        element = element.parentElement
      ) {
        const style = getComputedStyle(element);
        if (
          element.clientWidth > 0 &&
          element.scrollWidth > element.clientWidth + 2 &&
          ["auto", "scroll", "hidden", "overlay"].includes(style.overflowX)
        ) {
          const candidate = candidates.get(element) || { element, headers: new Set() };
          candidate.headers.add(header);
          candidates.set(element, candidate);
        }
      }
    }
    const target = [...candidates.values()].sort((left, right) =>
      right.headers.size - left.headers.size ||
      (right.element.scrollWidth - right.element.clientWidth) -
        (left.element.scrollWidth - left.element.clientWidth),
    )[0]?.element;
    if (!target) return null;
    target.setAttribute(targetAttribute, "true");
    return { originalLeft: target.scrollLeft };
  }, attribute);
}

async function collectAccessibilityScrolls(page, requirements, exhaustive) {
  const initial = await extractDom(page, requirements, true);
  const initialHeaders = initial.columnHeaders || [];
  const overflow = await hasHorizontalHeaderOverflow(page);
  const forward = page.locator(
    ".scrollRight, [aria-label*='Scroll right' i], [title*='Scroll right' i]",
  ).first();
  const rightControlFound =
    await forward.count() > 0 && await forward.isVisible().catch(() => false);
  if (!rightControlFound) {
    const targetAttribute = "data-pbi-header-scroll-target";
    const targetInfo = overflow
      ? await findHorizontalHeaderScrollTarget(page, targetAttribute)
      : null;
    if (targetInfo) {
      const maxSteps = exhaustive ? 100 : 20;
      const target = page.locator(`[${targetAttribute}="true"]`).first();
      const snapshots = [];
      const initialSignature = await headerSignature(page);
      let startHeaders = [];
      let reachedEnd = false;
      let currentLeft = 0;
      try {
        await target.evaluate((element) => element.scrollTo(0, 0));
        await page.waitForTimeout(250);
        const startDom = await extractDom(page, requirements, true);
        startHeaders = startDom.columnHeaders || [];
        currentLeft = await target.evaluate((element) => element.scrollLeft);
        for (let index = 0; index < maxSteps; index += 1) {
          const metrics = await target.evaluate((element) => ({
            scrollLeft: element.scrollLeft,
            maxScrollLeft: Math.max(0, element.scrollWidth - element.clientWidth),
            clientWidth: element.clientWidth,
          }));
          if (metrics.scrollLeft >= metrics.maxScrollLeft - 2) {
            reachedEnd = true;
            currentLeft = metrics.scrollLeft;
            break;
          }
          const step = Math.max(80, Math.floor(metrics.clientWidth * 0.8));
          await target.evaluate(
            (element, left) => element.scrollTo(left, 0),
            Math.min(metrics.scrollLeft + step, metrics.maxScrollLeft),
          );
          await page.waitForTimeout(250);
          const nextMetrics = await target.evaluate((element) => ({
            scrollLeft: element.scrollLeft,
            maxScrollLeft: Math.max(0, element.scrollWidth - element.clientWidth),
          }));
          currentLeft = nextMetrics.scrollLeft;
          if (currentLeft <= metrics.scrollLeft + 1) {
            reachedEnd = currentLeft >= nextMetrics.maxScrollLeft - 2;
            break;
          }
          const dom = await extractDom(page, requirements, true);
          snapshots.push({
            direction: "Scroll right",
            index: index + 1,
            headerSignature: await headerSignature(page),
            dom,
          });
        }
        const finalMetrics = await target.evaluate((element) => ({
          scrollLeft: element.scrollLeft,
          maxScrollLeft: Math.max(0, element.scrollWidth - element.clientWidth),
        }));
        currentLeft = finalMetrics.scrollLeft;
        reachedEnd = reachedEnd || currentLeft >= finalMetrics.maxScrollLeft - 2;
      } finally {
        await page.evaluate(({ attribute, originalLeft }) => {
          const element = document.querySelector(`[${attribute}="true"]`);
          if (!element) return;
          element.scrollTo(originalLeft, 0);
          element.removeAttribute(attribute);
        }, { attribute: targetAttribute, originalLeft: targetInfo.originalLeft });
      }
      await page.waitForTimeout(100);
      const returnedToStart = await headerSignature(page) === initialSignature;
      const mergedHeaders = mergeHeaderSequences([
        startHeaders,
        ...snapshots.map((snapshot) => snapshot.dom.columnHeaders || []),
      ]);
      const complete = reachedEnd && returnedToStart;
      return {
        source: "live_accessibility_scroll",
        rightControlFound: false,
        directScrollFallback: true,
        horizontalOverflow: true,
        rightSteps: snapshots.length,
        reachedEnd,
        leftControlFound: false,
        returnedToStart,
        complete,
        note: complete
          ? "Captured headers by scrolling the horizontal container to its end and restored the original position."
          : `Native horizontal scrolling stopped at ${currentLeft}px before full capture or restoration was confirmed.`,
        initialHeaders,
        snapshots,
        mergedHeaders,
      };
    }
    return {
      source: "live_accessibility_scroll",
      rightControlFound: false,
      horizontalOverflow: overflow,
      rightSteps: 0,
      reachedEnd: !overflow,
      leftControlFound: false,
      returnedToStart: true,
      complete: !overflow,
      note: overflow
        ? "Horizontal header overflow was detected, but no visible Scroll right control or native scrollable header container was available."
        : "No horizontal header overflow or visible Scroll right control was detected.",
      initialHeaders,
      snapshots: [],
      mergedHeaders: initialHeaders,
    };
  }

  const maxSteps = exhaustive ? 100 : 20;
  const initialSignature = await headerSignature(page);
  let previousSignature = initialSignature;
  let reachedEnd = false;
  const snapshots = [];
  for (let index = 0; index < maxSteps; index += 1) {
    if (!(await forward.isEnabled().catch(() => false))) {
      reachedEnd = true;
      break;
    }
    await forward.evaluate((button) => button.click());
    await page.waitForTimeout(250);
    const signature = await headerSignature(page);
    if (signature === previousSignature) {
      reachedEnd = true;
      break;
    }
    const dom = await extractDom(page, requirements, true);
    snapshots.push({
      direction: "Scroll right",
      index: index + 1,
      headerSignature: signature,
      dom,
    });
    previousSignature = signature;
  }
  if (!reachedEnd && !(await forward.isEnabled().catch(() => false))) {
    reachedEnd = true;
  }

  const backward = page.locator(
    ".scrollLeft, [aria-label*='Scroll left' i], [title*='Scroll left' i]",
  ).first();
  const leftControlFound =
    await backward.count() > 0 && await backward.isVisible().catch(() => false);
  let returnedToStart = snapshots.length === 0;
  if (leftControlFound && snapshots.length > 0) {
    for (let index = 0; index < maxSteps; index += 1) {
      if (!(await backward.isEnabled().catch(() => false))) {
        returnedToStart = (await headerSignature(page)) === initialSignature;
        break;
      }
      await backward.evaluate((button) => button.click());
      await page.waitForTimeout(250);
      if ((await headerSignature(page)) === initialSignature) {
        returnedToStart = true;
        break;
      }
    }
  }

  const mergedHeaders = mergeHeaderSequences([
    initialHeaders,
    ...snapshots.map((snapshot) => snapshot.dom.columnHeaders || []),
  ]);
  return {
    source: "live_accessibility_scroll",
    rightControlFound,
    horizontalOverflow: overflow,
    rightSteps: snapshots.length,
    reachedEnd,
    leftControlFound,
    returnedToStart,
    complete: reachedEnd,
    note: reachedEnd
      ? "Scrolled right until the header view stopped changing; overlapping headers were merged in order."
      : `Reached the ${maxSteps}-step horizontal scroll limit before confirming the end of the headers.`,
    initialHeaders,
    snapshots,
    mergedHeaders,
  };
}

async function traverseExpandControls(page, requirements, exhaustive) {
  if (!requirements.includes("drillExpand")) return [];
  const actions = [];
  const selectors = [
    "[aria-label*='Expand all down one level' i], [title*='Expand all down one level' i]",
    "[aria-label*='Collapsed' i], [title*='Collapsed' i]",
  ];
  const limit = exhaustive ? 1000 : 20;
  for (const selector of selectors) {
    for (let index = 0; index < limit; index += 1) {
      const control = page.locator(selector).first();
      if (
        !(await control.count()) ||
        !(await control.isVisible().catch(() => false)) ||
        !(await control.isEnabled().catch(() => false))
      ) {
        break;
      }
      const before = await page.locator("body").innerText().catch(() => "");
      await control.click({ timeout: 2_000 }).catch(() => null);
      await page.waitForTimeout(300);
      const after = await page.locator("body").innerText().catch(() => "");
      actions.push({ selector, index, changed: before !== after });
      if (before === after) break;
    }
  }
  return actions;
}

async function hideVisibleFilterPane(page) {
  const toggleCandidates = page.locator(
    "[data-testid='filter-btn']," +
    "[aria-label*='filter pane' i]," +
    "[title*='filter pane' i]," +
    "[aria-label*='show or hide filter' i]," +
    "[title*='show or hide filter' i]",
  );
  for (let index = 0; index < await toggleCandidates.count(); index += 1) {
    const toggle = toggleCandidates.nth(index);
    if (!(await toggle.isVisible().catch(() => false))) continue;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await toggle.click({ timeout: 2_000, force: true });
      await page.waitForTimeout(1_000);
      const pane = page.locator(
        "[class*='filterpane' i],[class*='filter-pane' i],[data-testid='filter-pane']",
      );
      const stillVisible = await pane.evaluateAll((elements) =>
        elements.some((element) => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return rect.width > 0 && rect.height > 0 &&
            style.display !== "none" && style.visibility !== "hidden";
        }),
      ).catch(() => false);
      if (!stillVisible) return true;
    }
  }

  const paneCandidates = page.locator(
    "[class*='filterpane' i],[class*='filter-pane' i]",
  );
  const paneVisible = await paneCandidates.evaluateAll((elements) =>
    elements.some((element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 &&
        style.display !== "none" && style.visibility !== "hidden";
    }),
  ).catch(() => false);
  if (!paneVisible) return true;
  return false;
}

async function discoverTabs(
  browser,
  url,
  storageState,
  resetInitialView,
  useMidscene,
  authStateRecorder = null,
) {
  const pageContext = await createAutomationPageContext(
    browser,
    storageState,
    browserUsesSharedProfile,
    authStateRecorder,
  );
  const { context } = pageContext;
  let page;
  try {
    page = await context.newPage();
    await navigateToReportPage(
      page,
      url,
      { waitUntil: "domcontentloaded", timeout: defaultTimeoutMs },
    );
    const renderState = await waitForReportRender(page, reportSettleMs, defaultTimeoutMs);
    if (!renderState.ready) {
      throw new Error(`Cannot discover report tabs: ${renderState.detail}`);
    }
    let initialViewReset = {
      status: "deferred",
      detail: "Report reset is deferred during DOM discovery.",
    };
    if (resetInitialView) {
      try {
        initialViewReset = await resetReportViewToDefault(
          page,
          reportSettleMs,
          defaultTimeoutMs,
          null,
          true,
        );
      } catch (error) {
        initialViewReset = {
          status: "failed",
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    }
    let selector = '[role="tab"],[data-page-name]';
    let locator = page.locator(selector);
    const waitForVisibleTabs = async () => {
      await page.waitForFunction(
        (query) => [...document.querySelectorAll(query)].some((element) => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return rect.width > 0 && rect.height > 0 &&
            style.display !== "none" && style.visibility !== "hidden";
        }),
        selector,
        { timeout: Math.min(defaultTimeoutMs, 15_000) },
      ).catch(() => null);
    };
    await waitForVisibleTabs();
    if (!(await locator.count())) {
      selector = "[aria-label^='Page: ' i]";
      locator = page.locator(selector);
      await waitForVisibleTabs();
    }
    if (!(await locator.count())) {
      await openPagesPaneIfNeeded(page, waitForVisibleTabs);
    }
    const tabs = [];
    for (let sourceIndex = 0; sourceIndex < await locator.count(); sourceIndex += 1) {
      const tab = locator.nth(sourceIndex);
      if (!(await tab.isVisible().catch(() => false))) continue;
      const name = cleanReportPageName(
        await tab.getAttribute("aria-label") ||
        await tab.getAttribute("data-page-name") ||
        await tab.innerText().catch(() => "")
      );
      if (name) tabs.push({ index: tabs.length, sourceIndex, name, selector });
    }
    return {
      tabs: withReportPageFallback(tabs),
      initialViewReset,
    };
  } finally {
    await pageContext.close(page);
  }
}

async function extractReportTab(
  browser,
  url,
  tab,
  requirements,
  other,
  storageState,
  useMidscene,
  workflowPhases,
  scenarioSteps,
  initialViewReset,
  screenshotOptions,
  dashboardIndex,
  filterScenarioCoordinator,
  filterPlan = null,
  authStateRecorder = null,
) {
  const pageContext = await createAutomationPageContext(
    browser,
    storageState,
    browserUsesSharedProfile,
    authStateRecorder,
  );
  const { context } = pageContext;
  let page;
  const scenarioRequestsAllFeatures =
    Array.isArray(scenarioSteps) &&
    scenarioSteps.some((step) => step?.action === "extract_all_report_features");
  const effectiveRequirements = scenarioRequestsAllFeatures
    ? [...new Set([...requirements, "allReportFeatures"])]
    : requirements;
  const report = {
    url,
    tabIndex: tab.index,
    tabName: tab.name,
    status: "ok",
    dom: null,
    midscene: null,
    scenarioExecution: null,
    hierarchyWorkflowReset: null,
    artifacts: {
      screenshots: {
        enabled: screenshotOptions?.enabled === true,
        directory: screenshotOptions?.relativeDirectory || "screenshots",
        files: [],
      },
    },
  };
  try {
    page = await context.newPage();
    await navigateToReportPage(
      page,
      url,
      { waitUntil: "domcontentloaded", timeout: defaultTimeoutMs },
    );
    let renderState = await waitForReportRender(page, reportSettleMs, defaultTimeoutMs);
    if (!renderState.ready) {
      throw new Error(`Cannot capture report before rendering completes: ${renderState.detail}`);
    }
    if (tab.sourceIndex >= 0) {
      const tabLocator = page.locator(tab.selector).nth(tab.sourceIndex);
      if (await tabLocator.getAttribute("aria-selected") !== "true") {
        await activateReportTab(page, tab);
        renderState = await waitForReportRender(
          page,
          reportSettleMs,
          defaultTimeoutMs,
        );
        if (!renderState.ready) {
          throw new Error(`Cannot capture report page before rendering completes: ${renderState.detail}`);
        }
      }
    }
    const hierarchyWorkflowRequested = useMidscene &&
      Array.isArray(scenarioSteps) &&
      scenarioSteps.some((step) => step?.action === "execute_qa_workflow") &&
      (workflowPhases === null ||
        workflowPhases.includes("drillDown") ||
        workflowPhases.includes("hierarchyExpansion"));
    if (
      effectiveRequirements.includes("dom") ||
      effectiveRequirements.includes("allReportFeatures")
    ) {
      try {
        report.initialDomZoom = await fitReportZoomWithoutVerticalScroll(page);
      } catch (error) {
        report.initialDomZoom = {
          status: "failed",
          zoomOutSteps: 0,
          detail: error instanceof Error ? error.message : String(error),
        };
        report.status = "partial";
      }
      if (report.initialDomZoom.status === "unable_to_fit") {
        report.status = "partial";
      } else if (report.initialDomZoom.status === "adjusted") {
        const zoomReadiness = await waitForReportRender(
          page,
          reportSettleMs,
          defaultTimeoutMs,
        );
        if (!zoomReadiness.ready) {
          report.initialDomZoom = {
            ...report.initialDomZoom,
            status: "unable_to_verify",
            detail: `Report zoom changed, but visuals did not settle: ${zoomReadiness.detail}`,
          };
          report.status = "partial";
        }
      }
      if (hierarchyWorkflowRequested) {
        try {
          report.hierarchyWorkflowReset = await resetReportViewToDefault(
            page,
            reportSettleMs,
            defaultTimeoutMs,
            null,
            true,
          );
        } catch (error) {
          report.hierarchyWorkflowReset = {
            status: "failed",
            detail: error instanceof Error ? error.message : String(error),
          };
        }
        if (!["reset", "already_default"].includes(report.hierarchyWorkflowReset.status)) {
          report.status = "partial";
        }
      }
    }
    const initialSlicerClearAgent = useMidscene ? new PlaywrightAgent(page) : null;
    report.initialSlicerClear = await clearAvailableSlicerSelections(
      page,
      reportSettleMs,
      defaultTimeoutMs,
      initialSlicerClearAgent,
    );
    await hideVisibleFilterPane(page);
    const initialScreenshotAllowed = ![
      "failed",
      "unable_to_verify",
    ].includes(initialViewReset.status);
    if (!initialScreenshotAllowed) report.status = "partial";
    if (
      (Array.isArray(scenarioSteps) && scenarioSteps.length) ||
      screenshotOptions?.enabled
    ) {
      const stepSnapshotRequirements = effectiveRequirements.filter(
        (requirement) => requirement !== "allReportFeatures",
      );
      if (
        effectiveRequirements.includes("allReportFeatures") &&
        !stepSnapshotRequirements.includes("columnHeaders")
      ) {
        stepSnapshotRequirements.push("columnHeaders");
      }
      if (effectiveRequirements.includes("allReportFeatures")) {
        stepSnapshotRequirements.push("rowHeaders");
      }
      report.scenarioExecution = await executeScenarioSteps(
        page,
        tab,
        `Dashboard ${dashboardIndex + 1}`,
        scenarioSteps,
        stepSnapshotRequirements,
        useMidscene,
        workflowPhases,
        screenshotOptions,
        effectiveRequirements.includes("allReportFeatures") ||
          effectiveRequirements.includes("columnHeaders"),
        initialScreenshotAllowed,
        other,
        filterScenarioCoordinator,
        dashboardIndex,
        report.hierarchyWorkflowReset,
        report.initialSlicerClear,
        filterPlan,
      );
      await hideVisibleFilterPane(page);
      report.artifacts.screenshots.files = report.scenarioExecution.stateSnapshots
        .map((snapshot) => snapshot.screenshot?.path)
        .filter(Boolean);
      const reportScrollStep = report.scenarioExecution.steps.find(
        (scenarioStep) => scenarioStep.action === "scroll_report_page",
      );
      if (reportScrollStep) {
        const scrollSnapshots = report.scenarioExecution.stateSnapshots.filter(
          (snapshot) => snapshot.action === "scroll_report_page",
        );
        if (
          reportScrollStep.outcome !== "captured" ||
          !scrollSnapshots.length ||
          scrollSnapshots.some((snapshot) =>
            !snapshot.screenshot?.path || snapshot.screenshot.error,
          )
        ) {
          report.status = "partial";
        }
      }
    }
    report.dom = await extractDom(
      page,
      effectiveRequirements,
      false,
      true,
    );
    if (report.initialDomZoom && report.dom.page) {
      report.dom.page.initialDomZoom = report.initialDomZoom;
    }
    if (
      effectiveRequirements.includes("allReportFeatures") ||
      effectiveRequirements.includes("filterOptions") ||
      report.scenarioExecution?.filterOptionCapture
    ) {
      report.dom.slicerOptionScroll = report.scenarioExecution?.filterOptionCapture ||
        await collectSlicerOptionScrolls(page);
      if (report.scenarioExecution?.filterOptionCapture) {
        report.scenarioExecution.filterOptionCapture = {
          ...report.scenarioExecution.filterOptionCapture,
          slicers: report.scenarioExecution.filterOptionCapture.slicers.map((slicer) => ({
            ...slicer,
            scrollViewCount: slicer.scrollViews.length,
          })),
        };
      }
    }
    if (
      effectiveRequirements.includes("allReportFeatures") ||
      effectiveRequirements.includes("columnHeaders")
    ) {
      const capture = report.scenarioExecution?.columnHeaderCapture ||
        await collectAccessibilityScrolls(page, ["columnHeaders"], true);
      report.dom.columnHeaders = capture.mergedHeaders;
      report.dom.columnHeaderScroll = {
        source: capture.source,
        rightControlFound: capture.rightControlFound,
        horizontalOverflow: capture.horizontalOverflow,
        rightSteps: capture.rightSteps,
        reachedEnd: capture.reachedEnd,
        leftControlFound: capture.leftControlFound,
        returnedToStart: capture.returnedToStart,
        complete: capture.complete,
        note: capture.note,
        mergedHeaderCount: capture.mergedHeaders.length,
      };
      report.dom.columnHeaderScrollSnapshots = capture.snapshots.map((snapshot) => ({
        direction: snapshot.direction,
        index: snapshot.index,
        headers: snapshot.dom.columnHeaders || [],
      }));
      if (report.scenarioExecution?.columnHeaderCapture) {
        const { mergedHeaders, snapshots, ...summary } =
          report.scenarioExecution.columnHeaderCapture;
        report.scenarioExecution.columnHeaderCapture = {
          ...summary,
          mergedHeaderCount: mergedHeaders.length,
          snapshotCount: snapshots.length,
        };
      }
    }
    const finalWorkflowSnapshot = [...(report.scenarioExecution?.stateSnapshots || [])]
      .reverse()
      .find((snapshot) => snapshot.state === "workflow-final-interaction-state");
    if (Array.isArray(finalWorkflowSnapshot?.dom?.rowHeaders)) {
      report.dom.rowHeaders = finalWorkflowSnapshot.dom.rowHeaders;
    }
    report.domValidation = validateDomSnapshot(report.dom, effectiveRequirements, {
      requireSlicerOptions: true,
      requireCompleteHeaders: true,
    });
    if (!report.domValidation.valid) {
      report.status = "partial";
      if (report.scenarioExecution?.watchdog?.status === "completed") {
        report.scenarioExecution.watchdog = {
          ...report.scenarioExecution.watchdog,
          state: "incomplete",
          status: "incomplete",
          failureReason: "Final DOM validation failed.",
          events: [
            ...(report.scenarioExecution.watchdog.events || []),
            { state: "incomplete", detail: "Final DOM validation failed." },
          ],
        };
      }
    }
    if (
      report.scenarioExecution &&
      report.scenarioExecution.watchdog?.status !== "completed"
    ) {
      report.status = "partial";
    }
  } catch (error) {
    report.status = "error";
    report.error = error instanceof Error ? error.message : String(error);
  } finally {
    await pageContext.close(page);
  }
  return report;
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function consume() {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workerCount }, () => consume()));
  return results;
}

async function extractReportTabs(
  browser,
  url,
  requirements,
  other,
  storageState,
  useMidscene,
  workflowPhases,
  tabParallelism,
  scenarioSteps,
  scenarioPlans,
  artifactDirectory,
  captureScreenshots,
  dashboardIndex,
  resetInitialView,
  filterScenarioCoordinator,
  filterPlan = null,
  authStateRecorder = null,
) {
  const { tabs, initialViewReset } = await discoverTabs(
    browser,
    url,
    storageState,
    resetInitialView,
    useMidscene,
    authStateRecorder,
  );
  const extractedTabs = await runWithConcurrency(
    tabs,
    tabParallelism,
    async (tab) => {
      const planResolution = resolveScenarioPlanForPage(
        tab.name,
        scenarioPlans,
        scenarioSteps,
      );
      const tabScenarioSteps = planResolution.steps;
      const extractedTab = await extractReportTab(
        browser,
        url,
        tab,
        requirements,
        other,
        storageState,
        useMidscene,
        workflowPhases,
        tabScenarioSteps,
        initialViewReset,
        {
          enabled: captureScreenshots || useMidscene,
          directory: artifactDirectory
            ? path.join(
                artifactDirectory,
                "screenshots",
                `dashboard-${dashboardIndex}`,
                `tab-${tab.index}`,
              )
            : null,
          relativeDirectory: path.join(
            "screenshots",
            `dashboard-${dashboardIndex}`,
            `tab-${tab.index}`,
          ),
        },
        dashboardIndex,
        filterScenarioCoordinator,
        filterPlan,
        authStateRecorder,
      );
      extractedTab.scenarioPlanStatus = planResolution.status;
      if (planResolution.status === "missing") {
        extractedTab.status = "partial";
        extractedTab.scenarioPlanDetail =
          "No generated scenario matched this report page; only read-only capture was performed.";
      }
      return extractedTab;
    },
  );
  const incompleteTabCount = extractedTabs.filter((tab) => tab.status !== "ok").length;
  return {
    url,
    status: incompleteTabCount ? "partial" : "ok",
    tabCount: extractedTabs.length,
    incompleteTabCount,
    initialViewReset,
    tabs: extractedTabs,
  };
}

function serveStatic(request, response) {
  const requestedPath = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
  const relative = requestedPath === "/" ? "index.html" : requestedPath.replace(/^\/+/, "");
  const filePath = path.resolve(publicRoot, relative);
  if (!filePath.startsWith(`${publicRoot}${path.sep}`) || !fs.existsSync(filePath)) {
    response.writeHead(404);
    response.end("Not found");
    return;
  }
  const contentTypes = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
  response.writeHead(200, {
    "content-type": `${contentTypes[path.extname(filePath)] || "application/octet-stream"}; charset=utf-8`,
  });
  fs.createReadStream(filePath).pipe(response);
}

const server = http.createServer(async (request, response) => {
  if (request.method === "POST" && request.url === "/api/report-links/catch") {
    let browser;
    let agentOptions;
    let requestValidated = false;
    try {
      const body = await readJson(request, maxBodyBytes);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        const error = new Error("Request body must be a JSON object.");
        error.statusCode = 400;
        throw error;
      }
      const requiredFields = [
        "workspace_name",
        "report_name",
      ];
      for (const field of requiredFields) {
        if (typeof body[field] !== "string" || !body[field].trim()) {
          const error = new Error(`${field} must be a non-empty string.`);
          error.statusCode = 422;
          throw error;
        }
      }
      if (
        body.semantic_model_name !== undefined &&
        typeof body.semantic_model_name !== "string"
      ) {
        const error = new Error("semantic_model_name must be text when provided.");
        error.statusCode = 422;
        throw error;
      }

      agentOptions = {
        workspaceName: body.workspace_name,
        semanticModelName: body.semantic_model_name || "",
        reportName: body.report_name,
        homeUrl: process.env.PBI_HOME_URL || undefined,
        timeoutMs: defaultTimeoutMs,
        reportSettleMs,
      };
      requestValidated = true;
      const interactiveAuthTimeoutMs = browserLaunchOptions.headless
        ? 0
        : defaultTimeoutMs;
      let storageState = await getPowerBiStorageState();
      const localAuthStatePath = !powerBiAuthStateStore && !browserUsesSharedProfile &&
          interactiveAuthTimeoutMs > 0
        ? typeof storageState === "string" && storageState
          ? storageState
          : path.resolve(root, "..", "auth.json")
        : null;
      if (!storageState && localAuthStatePath && fs.existsSync(localAuthStatePath)) {
        storageState = localAuthStatePath;
      }
      let localAuthStatePersisted = false;
      if (!storageState && !browserUsesSharedProfile && interactiveAuthTimeoutMs === 0) {
        const result = await catchReportLinks({
          ...agentOptions,
          createContext: async () => {
            throw new Error("POWERBI_STORAGE_STATE is not configured for authenticated discovery.");
          },
        });
        sendJson(response, 200, result);
        return;
      }
      if (typeof storageState === "string" && storageState) {
        if (!fs.existsSync(storageState)) {
          if (localAuthStatePath) {
            storageState = undefined;
          } else {
            const result = await catchReportLinks({
              ...agentOptions,
              createContext: async () => {
                throw new Error(
                  "The configured POWERBI_STORAGE_STATE file was not found from the worker directory. " +
                  "Update the path and restart the integration UI.",
                );
              },
            });
            sendJson(response, 200, result);
            return;
          }
        }
      }

      const authStateRecorder = createAuthStateRecorder(powerBiAuthStateStore);
      try {
        browser = await launchAutomationBrowser(storageState || undefined);
      } catch (error) {
        const result = await catchReportLinks({
          ...agentOptions,
          createContext: async () => {
            throw new Error(`Playwright browser initialization failed: ${
              error instanceof Error ? error.message : String(error)
            }`);
          },
        });
        sendJson(response, 200, result);
        return;
      }

      const result = await catchReportLinks({
        ...agentOptions,
        createContext: () => createAutomationContext(
          browser,
          storageState,
          authStateRecorder,
          localAuthStatePath,
          (savedPath) => {
            storageState = savedPath;
            localAuthStatePersisted = true;
          },
        ),
        sequential: browserUsesSharedProfile || interactiveAuthTimeoutMs > 0,
        interactiveAuthTimeoutMs,
      });
      if (authStateRecorder?.hasCapturedState()) {
        await persistPowerBiAuthState(authStateRecorder);
        result.authStatePersisted = true;
      }
      if (localAuthStatePersisted) result.authStatePersisted = true;
      await browser.close();
      browser = null;
      sendJson(response, 200, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (requestValidated) {
        const result = await catchReportLinks({
          ...agentOptions,
          createContext: async () => {
            throw new Error(`Report link discovery failed: ${message}`);
          },
        });
        sendJson(response, 200, result);
      } else {
        const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 400;
        sendJson(response, statusCode, {
          status: statusCode < 500 ? "FAIL" : "UNABLE TO VERIFY",
          error: message,
        });
      }
    } finally {
      if (browser) {
        try {
          await browser.close();
        } catch (error) {
          console.error("Could not close the report-link discovery browser:", error);
        }
      }
    }
    return;
  }

  if (request.method === "POST" && request.url === "/api/extract") {
    try {
      const body = await readJson(request);
      const urls = [body.urlA, body.urlB].map(validateUrl);
      const filterPlan = Array.isArray(body.filterPlan) && body.filterPlan.length
        ? body.filterPlan
        : null;
      const scenarioDiscovery = body.scenarioDiscovery === true;
      const fullScenarioWorkflowRequested =
        !scenarioDiscovery &&
        (body.fullScenarioWorkflow === true || filterPlan !== null);
      const scenarioExecutionRequested =
        !scenarioDiscovery &&
        (
          (Array.isArray(body.scenarioPlans) && body.scenarioPlans.length > 0) ||
          (Array.isArray(body.scenarioSteps) && body.scenarioSteps.length > 0) ||
          body.fullScenarioWorkflow === true ||
          filterPlan !== null
        );
      const requestedWorkflowPhases =
        Array.isArray(body.workflowPhases) && body.workflowPhases.length > 0
          ? body.workflowPhases
          : filterPlan && !scenarioDiscovery
            ? ["filterScenarios"]
          : scenarioExecutionRequested
            ? null
            : body.workflowPhases;
      const requestedRequirements = Array.isArray(body.requirements)
        ? body.requirements.filter((item) => Object.hasOwn(requirementLabels, item))
        : [];
      const skippedRequirements = body.skippedRequirements &&
        typeof body.skippedRequirements === "object"
        ? body.skippedRequirements
        : body.skipped_requirements && typeof body.skipped_requirements === "object"
          ? body.skipped_requirements
        : {};
      const resolvedRequirements = resolveRequirements(requestedRequirements, {
        scenarioDiscovery: body.scenarioDiscovery === true,
        fullScenarioWorkflow: fullScenarioWorkflowRequested,
        workflowPhases: requestedWorkflowPhases || undefined,
        filterPlan: filterPlan !== null,
      });
      const requirements = applySkippedRequirements(
        resolvedRequirements,
        skippedRequirements,
        {
          fullScenarioWorkflow: fullScenarioWorkflowRequested,
          workflowPhases: requestedWorkflowPhases || undefined,
        },
      );
      if (!requirements.length) throw new Error("Select at least one extraction requirement.");
      const requestedTabParallelism = Number.isInteger(body.tabParallelism) && body.tabParallelism > 0
        ? Math.min(body.tabParallelism, 4)
        : 4;
      const validWorkflowPhases = new Set([
        "hierarchyExpansion",
        "drillDown",
        "filterScenarios",
      ]);
      const invalidWorkflowPhases = Array.isArray(body.workflowPhases)
        ? body.workflowPhases.filter((phase) => !validWorkflowPhases.has(phase))
        : [];
      if (invalidWorkflowPhases.length) {
        throw new Error(`Unknown workflow phase(s): ${invalidWorkflowPhases.join(", ")}.`);
      }
      const workflowPhases = Array.isArray(requestedWorkflowPhases)
        ? [...new Set(requestedWorkflowPhases)]
        : null;
      if (
        filterPlan &&
        body.useMidscene !== true &&
        workflowPhases?.some((phase) => phase !== "filterScenarios")
      ) {
        const error = new Error(
          "A filter plan without Midscene can run only the filterScenarios phase. " +
          "Enable Midscene or deselect the other interaction phases.",
        );
        error.statusCode = 422;
        throw error;
      }
      const filterPlanWorkflow = isFilterPlanWorkflowEnabled({
        scenarioDiscovery,
        useMidscene: body.useMidscene === true,
        workflowPhases,
      });
      const filterPlanWorkflowRequested = isFilterPlanWorkflowRequested({
        scenarioDiscovery,
        workflowPhases,
      });
      const normalizeScenarioSteps = (steps) => {
        if (!Array.isArray(steps)) return steps;
        let normalizedSteps = steps;
        if (filterPlan && !requirements.includes("filterOptions")) {
          normalizedSteps = normalizedSteps.filter(
            (step) => step?.action !== "extract_filter_options",
          );
        }
        if (
          filterPlanWorkflowRequested &&
          !normalizedSteps.some((step) => step?.action === "execute_qa_workflow")
        ) {
          if (normalizedSteps.length >= maxScenarioSteps) {
            const error = new Error(
              "The filter workflow action could not be added because the scenario reached its step limit.",
            );
            error.statusCode = 422;
            throw error;
          }
          const insertionIndex = normalizedSteps.findIndex(
            (step) => step?.action === "capture_screenshot",
          );
          const workflowStep = {
            action: "execute_qa_workflow",
            target: "current_report_page",
            ai_hint: filterPlan
              ? "Apply the explicitly supplied cumulative filter plan using live Playwright interactions; do not invent filter names or values."
              : "Apply a random cumulative filter plan using live options coordinated across both dashboards; do not invent filter names or values.",
          };
          normalizedSteps = [
            ...normalizedSteps.slice(0, insertionIndex < 0 ? normalizedSteps.length : insertionIndex),
            workflowStep,
            ...normalizedSteps.slice(insertionIndex < 0 ? normalizedSteps.length : insertionIndex),
          ];
        }
        return normalizedSteps;
      };
      const scenarioSteps = normalizeScenarioSteps(
        Array.isArray(body.scenarioSteps) ? body.scenarioSteps : [],
      );
      const scenarioPlans = Array.isArray(body.scenarioPlans)
        ? body.scenarioPlans.map((plan) =>
          plan && typeof plan === "object" && !Array.isArray(plan)
            ? { ...plan, steps: normalizeScenarioSteps(plan.steps) }
            : plan,
        )
        : null;
      let scenarioPlanValidation = {
        valid: true,
        status: "not_requested",
        errors: [],
      };
      if (scenarioPlans !== null) {
        scenarioPlanValidation = validateScenarioPlans(scenarioPlans, {
          requirements,
          skippedRequirements,
          useMidscene: body.useMidscene === true,
          filterPlanWorkflow,
          other: body.other || "",
          maxSteps: maxScenarioSteps,
        });
      } else if (scenarioSteps.length) {
        scenarioPlanValidation = validateScenarioSteps(scenarioSteps, {
          requirements,
          useMidscene: body.useMidscene === true,
          filterPlanWorkflow,
          other: body.other || "",
          maxSteps: maxScenarioSteps,
        });
      }
      scenarioPlanValidation.status = scenarioPlanValidation.valid
        ? scenarioPlanValidation.status || "validated"
        : "blocked";
      if (!scenarioPlanValidation.valid) {
        const error = new Error(
          `Scenario plan validation failed: ${scenarioPlanValidation.errors.join(" ")}`,
        );
        error.statusCode = 422;
        throw error;
      }
      const tabParallelism = browserUsesSharedProfile ? 1 : requestedTabParallelism;
      const storageState = await getPowerBiStorageState();
      const authStateRecorder = createAuthStateRecorder(powerBiAuthStateStore);
      const runArtifacts = body.scenarioDiscovery === true
        ? null
        : createRunArtifacts();
      const browser = await launchAutomationBrowser(storageState);
      try {
        const filterScenarioCoordinator = createFilterScenarioCoordinator({
          timeoutMs: 600_000,
          filterPlan: Array.isArray(body.filterPlan) ? body.filterPlan : null,
        });
        const extractDashboard = (url, dashboardIndex) => extractReportTabs(
              browser,
              url,
              requirements,
              body.other || "",
              storageState,
              body.useMidscene === true,
              workflowPhases,
              tabParallelism,
              scenarioSteps,
              scenarioPlans,
              runArtifacts?.runDirectory,
              body.captureScreenshots !== false,
              dashboardIndex,
              body.scenarioDiscovery !== true,
              filterScenarioCoordinator,
              filterPlan,
              authStateRecorder,
            );
        let reports;
        if (browserUsesSharedProfile) {
          reports = [];
          for (let dashboardIndex = 0; dashboardIndex < urls.length; dashboardIndex += 1) {
            reports.push(await extractDashboard(urls[dashboardIndex], dashboardIndex));
          }
        } else {
          reports = await runDashboardsConcurrently(urls, extractDashboard);
        }
        const reportTabs = reports.flatMap((report, dashboardIndex) =>
          Array.isArray(report.tabs)
            ? report.tabs.map((tab) => ({
              ...tab,
              dashboardLabel: `Dashboard ${dashboardIndex + 1}`,
            }))
            : [],
        );
        const domValidationStatus = reportTabs.length > 0 &&
          reportTabs.every((tab) => tab.domValidation?.valid === true)
          ? "passed"
          : "blocked";
        const scenarioExecutionRequested = scenarioPlans !== null || scenarioSteps.length > 0;
        const executionValidationStatus = !scenarioExecutionRequested
          ? "not_requested"
          : reportTabs.length > 0 &&
              reportTabs.every((tab) => tab.scenarioExecution?.watchdog?.status === "completed")
            ? "passed"
            : "incomplete";
        const capturesComplete = reports.length === 2 &&
          reports.every((report) => report.status === "ok" && report.tabs?.length > 0);
        const generationValidation = body.scenarioGeneration?.scenarioWatchdog || {
          status: "not_provided",
        };
        const validationsPassed = domValidationStatus === "passed" &&
          scenarioPlanValidation.valid &&
          ["not_provided", "validated"].includes(generationValidation.status);
        const blockingReasons = [];
        const addBlockingReason = (reason) => {
          const normalized = String(reason || "").replace(/\s+/g, " ").trim();
          if (normalized && !blockingReasons.includes(normalized)) {
            blockingReasons.push(normalized);
          }
        };
        if (!["not_provided", "validated"].includes(generationValidation.status)) {
          for (const error of generationValidation.errors || []) {
            addBlockingReason(`Scenario generation: ${error}`);
          }
          if (!blockingReasons.length) {
            addBlockingReason(`Scenario generation validation status: ${generationValidation.status}.`);
          }
        }
        if (!scenarioPlanValidation.valid) {
          for (const error of scenarioPlanValidation.errors || []) {
            addBlockingReason(`Scenario plan: ${error}`);
          }
        }
        for (const tab of reportTabs) {
          const subject = `${tab.dashboardLabel} / ${tab.tabName || "Report"}`;
          if (tab.scenarioPlanStatus === "missing") {
            addBlockingReason(
              `${subject} scenario plan: no generated scenario matched this report page; only read-only capture was performed.`,
            );
          }
          if (tab.domValidation?.valid !== true) {
            for (const error of tab.domValidation?.errors || []) {
              addBlockingReason(`${subject} DOM validation: ${error}`);
            }
          }
          const watchdog = tab.scenarioExecution?.watchdog;
          const failedWorkflowActions = (watchdog?.events || [])
            .filter((event) => event.state === "workflow_action_failed");
          for (const event of failedWorkflowActions) {
            const detail = String(event.detail || event.outcome || "")
              .split(/\r?\n/, 1)[0]
              .trim();
            addBlockingReason(
              `${subject} workflow action '${event.action || "unknown"}' failed: ${detail}`,
            );
          }
          if (!failedWorkflowActions.length && watchdog?.failureReason) {
            addBlockingReason(`${subject} workflow: ${watchdog.failureReason}`);
          }
        }
        if (
          domValidationStatus === "blocked" &&
          !blockingReasons.some((reason) => reason.includes("DOM validation"))
        ) {
          addBlockingReason("DOM validation was blocked because required page evidence was unavailable.");
        }
        if (
          executionValidationStatus === "incomplete" &&
          !blockingReasons.some((reason) => reason.includes("workflow"))
        ) {
          addBlockingReason("The scenario workflow did not complete successfully.");
        }
        const watchdogStatus = !validationsPassed
          ? "blocked"
          : !capturesComplete
            ? "incomplete"
            : scenarioExecutionRequested
              ? executionValidationStatus === "passed" ? "completed" : "incomplete"
              : "dom_validated";
        const result = {
          requirements,
          requirementLabels,
          tabParallelism,
          scenarioWatchdog: {
            status: watchdogStatus,
            blockingReasons,
            mode: process.env.SCENARIO_WATCHDOG_MODE === "audit" ? "audit" : "enforce",
            generationValidation,
            planValidation: scenarioPlanValidation,
            domValidation: {
              status: domValidationStatus,
              pages: reportTabs.map((tab) => ({
                page: tab.tabName,
                status: tab.domValidation?.valid ? "passed" : "blocked",
                errors: tab.domValidation?.errors || [],
                warnings: tab.domValidation?.warnings || [],
              })),
            },
            executionValidation: {
              status: executionValidationStatus,
              pages: reportTabs
                .filter((tab) => tab.scenarioExecution)
                .map((tab) => ({
                  page: tab.tabName,
                  status: tab.scenarioExecution.watchdog?.status || "incomplete",
                  failureReason: tab.scenarioExecution.watchdog?.failureReason || "",
                })),
            },
          },
          scenarioExpectations: (scenarioPlans || []).map((plan) => ({
            page: plan.page,
            expect: plan.expect,
          })),
          reports,
        };
        if (authStateRecorder && domValidationStatus === "passed") {
          await persistPowerBiAuthState(authStateRecorder);
          result.authStatePersisted = true;
        }
        if (runArtifacts) result.savedRun = saveRun(body, result, runArtifacts);
        sendJson(response, 200, result);
      } finally {
        await browser.close();
      }
    } catch (error) {
      if (!response.destroyed && !response.headersSent) {
        const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 400;
        sendJson(response, statusCode, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return;
  }
  if (request.method === "GET") {
    serveStatic(request, response);
    return;
  }
  response.writeHead(405, { Allow: "GET, POST" });
  response.end("Method not allowed");
});

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  server.listen(port, host, () => {
    console.log(`Power BI extraction UI listening on http://${host}:${port}`);
  });
}

export {
  collectAccessibilityScrolls,
  DRILL_DOWN_CONTROL_SELECTOR,
  DRILL_UP_CONTROL_SELECTOR,
  extractDom,
  getBrowserProfileDirectory,
  getBrowserUserDataDir,
  getBrowserExtensionEndpoint,
  getBrowserEngine,
  getBrowserContextOptions,
  getBrowserLaunchOptions,
  createAutomationContext,
  createAutomationPageContext,
  isBrowserHeadless,
  launchAutomationBrowser,
  isFilterPlanWorkflowEnabled,
  isFilterPlanWorkflowRequested,
  navigateToReportPage,
};
