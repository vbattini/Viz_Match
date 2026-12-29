import { waitForReportRender } from "./scenario_workflow.mjs";

export const REPORT_LINK_STATUS = Object.freeze({
  PASS: "PASS",
  FAIL: "FAIL",
  UNABLE_TO_VERIFY: "UNABLE TO VERIFY",
});

export const DEFAULT_POWER_BI_HOME_URL =
  "https://app.powerbi.com/home?ctid=e7c6f609-f63a-4ec7-b71e-6734c4c9d231&experience=power-bi";

const WORKSPACE_LIST_PATH = /^\/groups\/([^/]+)\/list\/?$/i;
const REPORT_PATH = /^\/groups\/([^/]+)\/reports\/([^/]+)/i;
const SEMANTIC_MODEL_PATH = /^\/groups\/([^/]+)\/(?:datasets|semanticModels)\/([^/]+)/i;

function normalizeWhitespace(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function normalizeName(value) {
  return normalizeWhitespace(value).toLocaleLowerCase();
}

function normalizeTitle(value) {
  return normalizeWhitespace(value)
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function reportTitleMatches(actualTitle, expectedName) {
  const actual = normalizeTitle(actualTitle);
  const expected = normalizeTitle(expectedName);
  return Boolean(actual && expected && (` ${actual} `).includes(` ${expected} `));
}

function asErrorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function sideResult(environment, semanticModelName, reportName, fields = {}) {
  return {
    environment,
    workspace_name: null,
    workspace_id: null,
    semantic_model_name: semanticModelName,
    semantic_model_id: null,
    report_name: reportName,
    report_id: null,
    report_href: null,
    report_link_url: null,
    report_title: null,
    report_url: null,
    verified: false,
    status: REPORT_LINK_STATUS.UNABLE_TO_VERIFY,
    error: null,
    ...fields,
  };
}

function parseResourceLocation(rawUrl, pageUrl, pathPattern) {
  try {
    const url = new URL(rawUrl, pageUrl);
    if (url.protocol !== "https:" || url.hostname !== "app.powerbi.com") return null;
    const match = url.pathname.match(pathPattern);
    if (!match) return null;
    return {
      url: url.toString(),
      workspaceId: match[1],
      resourceId: match[2],
    };
  } catch {
    return null;
  }
}

async function isVisible(locator) {
  try {
    return await locator.isVisible();
  } catch {
    return false;
  }
}

async function pageLocationSummary(page) {
  let title = "";
  let location = "unknown Power BI page";
  try {
    title = await page.title();
  } catch {
    title = "";
  }
  try {
    const url = new URL(page.url());
    location = `${url.hostname}${url.pathname}`;
  } catch {
    location = "unknown Power BI page";
  }
  return title ? `${location} (page title: '${title}')` : location;
}

function workspaceButtonName(value) {
  return normalizeWhitespace(value).replace(/\s+Power BI Premium content$/i, "").trim();
}

function stripEnvironmentSuffix(value) {
  return normalizeWhitespace(value).replace(
    /\s+\[(?:dev|development|test|qa|uat|prod|production)\]$/i,
    "",
  );
}

function workspaceNameMatches(actualName, expectedName) {
  const actual = normalizeName(actualName);
  const expected = normalizeName(expectedName);
  return actual === expected || normalizeName(stripEnvironmentSuffix(actualName)) === expected;
}

export async function navigateToHome(
  page,
  homeUrl,
  timeoutMs,
  interactiveAuthTimeoutMs = 0,
  onAuthenticated = () => {},
) {
  let currentUrl;
  try {
    currentUrl = new URL(page.url());
  } catch {
    throw new Error("The Power BI browser page has no valid URL.");
  }
  const homeOrigin = new URL(homeUrl).origin;
  const isHomeUrl = (url) =>
    url.origin === homeOrigin && url.pathname.replace(/\/+$/, "") === "/home";

  const homeItem = page.getByRole("menuitem", { name: "Home", exact: true }).first();
  const workspacesItem = page.getByRole("menuitem", {
    name: "Workspaces",
    exact: true,
  }).first();
  const workspaceSearch = page.getByRole("textbox", {
    name: "Workspace search",
    exact: true,
  }).first();
  const tenantAccessError = typeof page.getByText === "function"
    ? page.getByText(/Selected user account does not exist in tenant/i).first()
    : null;
  const hasWorkspaceNavigation = async () =>
    (await isVisible(workspacesItem)) || (await isVisible(workspaceSearch));
  const hasTenantAccessError = async () =>
    tenantAccessError ? await isVisible(tenantAccessError) : false;
  const shellTimeoutMs = Math.min(timeoutMs, 15_000);
  const waitTimeoutMs = Math.min(
    timeoutMs,
    Math.max(shellTimeoutMs, interactiveAuthTimeoutMs),
  );
  const deadline = Date.now() + waitTimeoutMs;
  let homeItemVisible = false;
  while (Date.now() < deadline) {
    if (await hasTenantAccessError()) {
      throw new Error(
        "Microsoft rejected the selected account because it is not a member of this Power BI tenant. " +
        "Choose an authorized account or ask the tenant administrator to add it as a guest.",
      );
    }
    try {
      currentUrl = new URL(page.url());
    } catch {
      currentUrl = null;
    }
    if (currentUrl && isHomeUrl(currentUrl) && await hasWorkspaceNavigation()) {
      onAuthenticated();
      return;
    }
    if (await isVisible(homeItem)) {
      homeItemVisible = true;
      break;
    }
    await page.waitForTimeout(250);
  }
  if (!homeItemVisible) {
    throw new Error(
      `Power BI Home navigation did not appear on ${await pageLocationSummary(page)}. ` +
      (interactiveAuthTimeoutMs > 0
        ? "Complete Microsoft sign-in in the visible browser and confirm Power BI tenant access."
        : "Check the authenticated storage state and Power BI tenant access."),
    );
  }
  await homeItem.click({ timeout: shellTimeoutMs });
  await page.waitForURL(
    isHomeUrl,
    { timeout: shellTimeoutMs },
  );
  const workspaceDeadline = Date.now() + shellTimeoutMs;
  while (Date.now() < workspaceDeadline) {
    if (await hasWorkspaceNavigation()) {
      onAuthenticated();
      return;
    }
    await page.waitForTimeout(250);
  }
  throw new Error(
    `Power BI Workspaces navigation did not appear on ${await pageLocationSummary(page)}. ` +
    "Check the authenticated storage state and Power BI tenant access.",
  );
}

async function openWorkspacePanel(page, timeoutMs) {
  const workspaceSearch = page.getByRole("textbox", {
    name: "Workspace search",
    exact: true,
  }).first();
  const workspacesItem = page.getByRole("menuitem", {
    name: "Workspaces",
    exact: true,
  }).first();
  const shellTimeoutMs = Math.min(timeoutMs, 15_000);
  const deadline = Date.now() + shellTimeoutMs;
  let panelAlreadyOpen = false;
  let openedPanel = false;
  while (Date.now() < deadline) {
    if (await isVisible(workspaceSearch)) {
      panelAlreadyOpen = true;
      break;
    }
    if (await isVisible(workspacesItem)) {
      await workspacesItem.click({ timeout: shellTimeoutMs });
      openedPanel = true;
      break;
    }
    await page.waitForTimeout(250);
  }
  if (!panelAlreadyOpen && !openedPanel) {
    throw new Error(
      `Power BI Workspaces navigation did not appear on ${await pageLocationSummary(page)}. ` +
      "Check the authenticated storage state and Power BI tenant access.",
    );
  }

  const panelTimeoutMs = Math.min(timeoutMs, 30_000);
  await page.getByRole("heading", { name: "Workspaces", exact: true })
    .waitFor({ state: "visible", timeout: panelTimeoutMs });
  await workspaceSearch.waitFor({ state: "visible", timeout: panelTimeoutMs });
  return workspaceSearch;
}

async function waitForSearchEnabled(page, search, label, timeoutMs, { optional = false } = {}) {
  const readinessTimeoutMs = Math.min(timeoutMs, optional ? 5_000 : 30_000);
  if (page.isClosed()) {
    throw new Error(`The Power BI page closed before the ${label} became enabled.`);
  }
  if (optional && !(await isVisible(search))) return false;
  const deadline = Date.now() + readinessTimeoutMs;
  await search.waitFor({ state: "visible", timeout: readinessTimeoutMs });

  while (Date.now() < deadline) {
    if (page.isClosed()) {
      throw new Error(`The Power BI page closed before the ${label} became enabled.`);
    }
    if (await search.isEnabled()) return true;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await page.waitForTimeout(Math.min(100, remainingMs));
  }

  if (optional) return false;
  throw new Error(
    `The Power BI ${label} remained disabled on ${await pageLocationSummary(page)}.`,
  );
}

async function findWorkspaceButtons(page, search, expectedName, timeoutMs) {
  await waitForSearchEnabled(page, search, "workspace search field", timeoutMs);
  await search.fill(expectedName, { timeout: Math.min(timeoutMs, 10_000) });

  const workspaceGroup = page.getByRole("group", { name: "All", exact: true }).first();
  if (!(await isVisible(workspaceGroup))) {
    throw new Error("The Power BI workspace list did not finish loading.");
  }

  const buttons = workspaceGroup.getByRole("button");
  const deadline = Date.now() + Math.min(timeoutMs, 5_000);
  let exactMatches = [];
  let environmentMatches = [];
  do {
    exactMatches = [];
    environmentMatches = [];
    for (let index = 0; index < await buttons.count(); index += 1) {
      const button = buttons.nth(index);
      if (!(await isVisible(button))) continue;
      const actualName = workspaceButtonName(await button.innerText());
      const match = { button, actualName };
      if (normalizeName(actualName) === normalizeName(expectedName)) {
        exactMatches.push(match);
      } else if (workspaceNameMatches(actualName, expectedName)) {
        environmentMatches.push(match);
      }
    }
    if (exactMatches.length || environmentMatches.length || Date.now() >= deadline) break;
    await page.waitForTimeout(100);
  } while (Date.now() < deadline);
  return exactMatches.length ? exactMatches : environmentMatches;
}

async function findExactAssetLinks(page, expectedName, pathPattern, workspaceId, timeoutMs) {
  const search = page.getByRole("textbox", {
    name: "Results update as you type.",
    exact: true,
  }).first();
  const searchReady = await waitForSearchEnabled(
    page,
    search,
    "report search field",
    timeoutMs,
    { optional: true },
  );
  if (searchReady) {
    await search.fill(expectedName, { timeout: Math.min(timeoutMs, 10_000) });
    await page.waitForTimeout(250);
  }

  const links = page.getByRole("link", { name: expectedName, exact: true });
  const otherAssetPattern = pathPattern === REPORT_PATH
    ? SEMANTIC_MODEL_PATH
    : REPORT_PATH;
  const deadline = Date.now() + Math.min(timeoutMs, searchReady ? 5_000 : 15_000);
  let matches = [];
  let invalidLinks = [];
  do {
    matches = [];
    invalidLinks = [];
    for (let index = 0; index < await links.count(); index += 1) {
      const link = links.nth(index);
      if (!(await isVisible(link))) continue;
      const rawHref = await link.getAttribute("href");
      const hrefUrl = await link.evaluate((element) => element.href);
      let resolvedUrl;
      try {
        resolvedUrl = new URL(hrefUrl || rawHref, page.url());
      } catch {
        invalidLinks.push(rawHref);
        continue;
      }
      if (resolvedUrl.protocol !== "https:" || resolvedUrl.hostname !== "app.powerbi.com") {
        invalidLinks.push(rawHref);
        continue;
      }
      const resourceMatch = resolvedUrl.pathname.match(pathPattern);
      if (!resourceMatch) {
        if (!resolvedUrl.pathname.match(otherAssetPattern)) invalidLinks.push(rawHref);
        continue;
      }
      const location = {
        url: resolvedUrl.toString(),
        workspaceId: resourceMatch[1],
        resourceId: resourceMatch[2],
      };
      if (location.workspaceId !== workspaceId) {
        invalidLinks.push(rawHref);
      } else {
        matches.push({ link, rawHref, hrefUrl: location.url, location });
      }
    }
    if (matches.length || invalidLinks.length || Date.now() >= deadline) break;
    await page.waitForTimeout(100);
  } while (Date.now() < deadline);
  return { matches, invalidLinks, searchReady };
}

async function clickReportLink(page, link, timeoutMs) {
  const previousUrl = page.url();
  let popupHandler;
  const popupPromise = new Promise((resolve) => {
    popupHandler = (popup) => resolve(popup);
    page.once("popup", popupHandler);
  });
  const navigationPromise = page.waitForURL(
    (url) => url.toString() !== previousUrl,
    { timeout: timeoutMs },
  ).then(() => page).catch(() => null);
  let timeoutHandle;
  const timeoutPromise = new Promise((resolve) => {
    timeoutHandle = setTimeout(() => resolve(null), timeoutMs);
  });

  try {
    await link.click({ timeout: Math.min(timeoutMs, 15_000) });
    const reportPage = await Promise.race([
      popupPromise,
      navigationPromise,
      timeoutPromise,
    ]);
    if (!reportPage) {
      throw new Error("The visible report link did not open a report page.");
    }
    await reportPage.waitForLoadState("domcontentloaded", { timeout: timeoutMs });
    return reportPage;
  } finally {
    clearTimeout(timeoutHandle);
    page.off("popup", popupHandler);
  }
}

async function inspectWorkspaceCandidate(page, candidateName, options) {
  const {
    environment,
    semanticModelName,
    reportName,
    timeoutMs,
    reportSettleMs,
    renderWaiter,
    interactiveAuthTimeoutMs,
  } = options;
  const workspaceSearch = await openWorkspacePanel(page, timeoutMs);
  const workspaces = await findWorkspaceButtons(
    page,
    workspaceSearch,
    candidateName,
    timeoutMs,
  );
  if (!workspaces.length) return null;
  if (workspaces.length > 1) {
    return sideResult(environment, semanticModelName, reportName, {
      status: REPORT_LINK_STATUS.UNABLE_TO_VERIFY,
      error: `Multiple workspace entries matched '${candidateName}': ${workspaces
        .map(({ actualName }) => `'${actualName}'`).join(", ")}.`,
    });
  }

  const workspace = workspaces[0];
  await workspace.button.click({ timeout: Math.min(timeoutMs, 15_000) });
  await page.waitForURL((url) => WORKSPACE_LIST_PATH.test(url.pathname), {
    timeout: timeoutMs,
  });
  const workspaceUrl = new URL(page.url());
  const workspaceMatch = workspaceUrl.pathname.match(WORKSPACE_LIST_PATH);
  if (!workspaceMatch) {
    return sideResult(environment, semanticModelName, reportName, {
      workspace_name: workspace.actualName,
      status: REPORT_LINK_STATUS.UNABLE_TO_VERIFY,
      error: "The workspace ID could not be read from the opened Power BI workspace URL.",
    });
  }
  const workspaceId = workspaceMatch[1];
  const workspaceTitle = await page.title();
  if (!reportTitleMatches(workspaceTitle, workspace.actualName)) {
    return sideResult(environment, semanticModelName, reportName, {
      workspace_name: workspace.actualName,
      workspace_id: workspaceId,
      status: REPORT_LINK_STATUS.UNABLE_TO_VERIFY,
      error: `Opened workspace title '${workspaceTitle}' did not verify '${workspace.actualName}'.`,
    });
  }

  const reportSearch = await findExactAssetLinks(
    page,
    reportName,
    REPORT_PATH,
    workspaceId,
    timeoutMs,
  );
  const reportLinks = reportSearch.matches;
  if (reportSearch.invalidLinks.length) {
    return sideResult(environment, semanticModelName, reportName, {
      workspace_name: workspace.actualName,
      workspace_id: workspaceId,
      status: REPORT_LINK_STATUS.UNABLE_TO_VERIFY,
      error: `The exact report '${reportName}' has a missing, invalid, or cross-workspace href.`,
    });
  }
  if (!reportLinks.length) {
    return sideResult(environment, semanticModelName, reportName, {
      workspace_name: workspace.actualName,
      workspace_id: workspaceId,
      status: reportSearch.searchReady
        ? REPORT_LINK_STATUS.FAIL
        : REPORT_LINK_STATUS.UNABLE_TO_VERIFY,
      error: reportSearch.searchReady
        ? `Report '${reportName}' was not found in workspace '${workspace.actualName}'.`
        : `Report '${reportName}' was not found among visible links in workspace '${workspace.actualName}', and the report search field was unavailable or remained disabled.`,
    });
  }
  if (reportLinks.length > 1) {
    return sideResult(environment, semanticModelName, reportName, {
      workspace_name: workspace.actualName,
      workspace_id: workspaceId,
      status: REPORT_LINK_STATUS.UNABLE_TO_VERIFY,
      error: `Multiple exact reports named '${reportName}' were found in workspace '${workspace.actualName}'.`,
    });
  }

  const report = reportLinks[0];
  const reportPage = await clickReportLink(page, report.link, timeoutMs);
  try {
    const readiness = await renderWaiter(reportPage, reportSettleMs, timeoutMs);
    if (!readiness.ready) {
      return sideResult(environment, semanticModelName, reportName, {
        workspace_name: workspace.actualName,
        workspace_id: workspaceId,
        report_id: report.location.resourceId,
        report_href: report.rawHref,
        report_link_url: report.hrefUrl,
        status: REPORT_LINK_STATUS.UNABLE_TO_VERIFY,
        error: readiness.detail || "The selected report did not finish rendering.",
      });
    }

    const reportTitle = await reportPage.title();
    if (!reportTitleMatches(reportTitle, reportName)) {
      return sideResult(environment, semanticModelName, reportName, {
        workspace_name: workspace.actualName,
        workspace_id: workspaceId,
        report_id: report.location.resourceId,
        report_href: report.rawHref,
        report_link_url: report.hrefUrl,
        report_title: reportTitle,
        status: REPORT_LINK_STATUS.FAIL,
        error: `Opened report title '${reportTitle}' did not verify '${reportName}'.`,
      });
    }

    const finalLocation = parseResourceLocation(
      reportPage.url(),
      reportPage.url(),
      REPORT_PATH,
    );
    if (
      !finalLocation ||
      finalLocation.workspaceId !== workspaceId ||
      finalLocation.resourceId !== report.location.resourceId
    ) {
      return sideResult(environment, semanticModelName, reportName, {
        workspace_name: workspace.actualName,
        workspace_id: workspaceId,
        report_id: report.location.resourceId,
        report_href: report.rawHref,
        report_link_url: report.hrefUrl,
        report_title: reportTitle,
        status: REPORT_LINK_STATUS.UNABLE_TO_VERIFY,
        error: "The final browser URL did not match the visible report link's workspace and report IDs.",
      });
    }

    return sideResult(environment, semanticModelName, reportName, {
      workspace_name: workspace.actualName,
      workspace_id: workspaceId,
      report_id: report.location.resourceId,
      report_href: report.rawHref,
      report_link_url: report.hrefUrl,
      report_title: reportTitle,
      report_url: reportPage.url(),
      verified: true,
      status: REPORT_LINK_STATUS.PASS,
    });
  } finally {
    if (reportPage !== page && !reportPage.isClosed()) await reportPage.close();
  }
}

function uniqueNames(names) {
  const seen = new Set();
  return names.filter((name) => {
    const key = normalizeName(name);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function discoverEnvironment(options) {
  const {
    createContext,
    environment,
    workspaceCandidates,
    semanticModelName,
    reportName,
    homeUrl,
    timeoutMs,
    reportSettleMs,
    renderWaiter,
    interactiveAuthTimeoutMs,
  } = options;
  const defaultResult = sideResult(environment, semanticModelName, reportName);
  let context;

  try {
    context = await createContext();
    const page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);
    page.setDefaultNavigationTimeout(timeoutMs);
    await page.goto(homeUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    const outcomes = [];

    for (const candidateName of workspaceCandidates) {
      try {
        await navigateToHome(
          page,
          homeUrl,
          timeoutMs,
          interactiveAuthTimeoutMs,
          () => context.markAuthenticated?.(),
        );
        const outcome = await inspectWorkspaceCandidate(page, candidateName, {
          environment,
          semanticModelName,
          reportName,
          timeoutMs,
          reportSettleMs,
          renderWaiter,
        });
        if (outcome) outcomes.push(outcome);
      } catch (error) {
        outcomes.push(sideResult(environment, semanticModelName, reportName, {
          workspace_name: candidateName,
          status: REPORT_LINK_STATUS.UNABLE_TO_VERIFY,
          error: asErrorMessage(error),
        }));
      }
    }

    const ambiguous = outcomes.filter(
      (outcome) => outcome.status === REPORT_LINK_STATUS.UNABLE_TO_VERIFY,
    );
    const verified = outcomes.filter((outcome) => outcome.verified);
    if (ambiguous.length) {
      return sideResult(environment, semanticModelName, reportName, {
        status: REPORT_LINK_STATUS.UNABLE_TO_VERIFY,
        error: ambiguous.map((outcome) => outcome.error).filter(Boolean).join(" "),
        candidate_results: outcomes,
      });
    }
    if (verified.length > 1) {
      return sideResult(environment, semanticModelName, reportName, {
        status: REPORT_LINK_STATUS.UNABLE_TO_VERIFY,
        error: "More than one candidate workspace contains a verified matching report.",
        candidate_results: outcomes,
      });
    }
    if (verified.length === 1) return verified[0];
    if (!outcomes.length) {
      return sideResult(environment, semanticModelName, reportName, {
        status: REPORT_LINK_STATUS.FAIL,
        error: `No workspace match was found for ${workspaceCandidates
          .map((name) => `'${name}'`).join(" or ")}.`,
      });
    }
    return sideResult(environment, semanticModelName, reportName, {
      status: REPORT_LINK_STATUS.FAIL,
      error: outcomes.map((outcome) => outcome.error).filter(Boolean).join(" "),
      candidate_results: outcomes,
    });
  } catch (error) {
    return {
      ...defaultResult,
      status: REPORT_LINK_STATUS.UNABLE_TO_VERIFY,
      error: asErrorMessage(error),
    };
  } finally {
    if (context) await context.close();
  }
}

export function getGcpReportName(reportName) {
  const normalized = normalizeWhitespace(reportName);
  return normalized.toLocaleUpperCase().endsWith(" GCP")
    ? normalized
    : `${normalized} GCP`;
}

export function createGcpWorkspaceCandidates(workspaceName) {
  const normalized = normalizeWhitespace(workspaceName);
  const prefixed = /^Tredence\s/i.test(normalized)
    ? normalized
    : `Tredence ${normalized}`;
  return uniqueNames([normalized, prefixed]);
}

export function createSnowflakeWorkspaceCandidates(workspaceName) {
  const normalized = normalizeWhitespace(workspaceName);
  const withoutGcpPrefix = normalized.replace(/^Tredence\s+/i, "");
  const snowflakeName = withoutGcpPrefix === normalized
    ? normalized
    : stripEnvironmentSuffix(withoutGcpPrefix);
  return uniqueNames([snowflakeName]);
}

export async function catchReportLinks({
  createContext,
  workspaceName,
  semanticModelName = "",
  reportName,
  homeUrl = DEFAULT_POWER_BI_HOME_URL,
  timeoutMs = 300_000,
  reportSettleMs = 5_000,
  renderWaiter = waitForReportRender,
  sequential = false,
  interactiveAuthTimeoutMs = 0,
}) {
  const requiredInputs = { workspaceName, reportName };
  for (const [name, value] of Object.entries(requiredInputs)) {
    if (typeof value !== "string" || !normalizeWhitespace(value)) {
      throw new TypeError(`${name} must be a non-empty string.`);
    }
  }
  if (typeof semanticModelName !== "string") {
    throw new TypeError("semanticModelName must be text when provided.");
  }
  if (typeof createContext !== "function") {
    throw new TypeError("createContext must be a function.");
  }

  const workspace = normalizeWhitespace(workspaceName);
  const semanticModel = normalizeWhitespace(semanticModelName);
  const sourceReportName = normalizeWhitespace(reportName);
  const targetReportName = getGcpReportName(sourceReportName);
  const commonOptions = {
    createContext,
    semanticModelName: semanticModel,
    homeUrl,
    timeoutMs,
    reportSettleMs,
    renderWaiter,
    interactiveAuthTimeoutMs,
  };

  const discover = (environment, workspaceCandidates, reportName) =>
    discoverEnvironment({
      ...commonOptions,
      environment,
      workspaceCandidates,
      reportName,
    });
  let source;
  let target;
  if (sequential) {
    source = await discover(
      "Snowflake",
      createSnowflakeWorkspaceCandidates(workspace),
      sourceReportName,
    );
    target = await discover(
      "GCP",
      createGcpWorkspaceCandidates(workspace),
      targetReportName,
    );
  } else {
    [source, target] = await Promise.all([
      discover(
        "Snowflake",
        createSnowflakeWorkspaceCandidates(workspace),
        sourceReportName,
      ),
      discover(
        "GCP",
        createGcpWorkspaceCandidates(workspace),
        targetReportName,
      ),
    ]);
  }
  const verified = source.verified && target.verified;
  const errors = [source, target]
    .filter((result) => !result.verified)
    .map((result) => `${result.environment}: ${result.error || result.status}`);
  const status = verified
    ? REPORT_LINK_STATUS.PASS
    : [source.status, target.status].includes(REPORT_LINK_STATUS.FAIL)
      ? REPORT_LINK_STATUS.FAIL
      : REPORT_LINK_STATUS.UNABLE_TO_VERIFY;

  return {
    status,
    source,
    target,
    source_report_url: verified ? source.report_url : null,
    target_report_url: verified ? target.report_url : null,
    errors,
  };
}
