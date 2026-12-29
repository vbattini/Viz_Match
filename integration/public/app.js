import { includeCustomRequirements } from "./custom_requirements.js";

const form = document.querySelector("#extract-form");
const status = document.querySelector("#status");
const generatedScenario = document.querySelector("#generated-scenario");
const scenarioYamlOutput = document.querySelector("#scenario-yaml");
const scenarioGenerationMeta = document.querySelector("#scenario-generation-meta");
const comparisonResults = document.querySelector("#comparison-results");
const resultsEmpty = document.querySelector("#results-empty");
const resultsPanel = document.querySelector("#results-panel");
const overviewTab = document.querySelector("#overview-tab");
const runTab = document.querySelector("#run-tab");
const resultsTab = document.querySelector("#results-tab");
const historyTab = document.querySelector("#history-tab");
const historyStatus = document.querySelector("#history-status");
const historyEmpty = document.querySelector("#history-empty");
const historyTableContainer = document.querySelector("#history-table-container");
const historyRows = document.querySelector("#history-rows");
const overviewRunCount = document.querySelector("#overview-run-count");
const overviewLatestResult = document.querySelector("#overview-latest-result");
const overviewLatestScenario = document.querySelector("#overview-latest-scenario");
const overviewLatestDetail = document.querySelector("#overview-latest-detail");
const overviewLatestArtifacts = document.querySelector("#overview-latest-artifacts");
const comparisonSummary = document.querySelector("#comparison-summary");
const comparisonRows = document.querySelector("#comparison-rows");
const runProgress = document.querySelector("#run-progress");
const runProgressTitle = document.querySelector("#run-progress-title");
const runProgressBar = document.querySelector("#run-progress-bar");
const runProgressSteps = document.querySelector("#run-progress-steps");
const runElapsed = document.querySelector("#run-elapsed");
const workflowPhaseState = document.querySelector("#workflow-phase-state");
const filterScreenshotDropzone = document.querySelector("#filter-screenshot-dropzone");
const filterScreenshotFileInput = document.querySelector("#filter-screenshot-file");
const filterScreenshotPreview = document.querySelector("#filter-screenshot-preview");
const filterScreenshotPreviewImage = document.querySelector("#filter-screenshot-preview-image");
const filterScreenshotFilename = document.querySelector("#filter-screenshot-filename");
const filterScreenshotStatus = document.querySelector("#filter-screenshot-status");
const readFilterScreenshotButton = document.querySelector("#read-filter-screenshot");
const screenshotFilterResults = document.querySelector("#screenshot-filter-results");
const screenshotFilterSummary = document.querySelector("#screenshot-filter-summary");
const screenshotFilterList = document.querySelector("#screenshot-filter-list");
const useScreenshotFilterPlanButton = document.querySelector("#use-screenshot-filter-plan");
let latestScenarioYaml = "";
let runTimer = null;
let runStartedAt = 0;
let filterScreenshotFile = null;
let filterScreenshotPreviewUrl = "";
let extractedScreenshotFilterPlan = null;
const MAX_FILTER_SCREENSHOT_BYTES = 4 * 1024 * 1024;
const FIXED_TAB_PARALLELISM = 4;
const HISTORY_ARTIFACT_LABELS = [
  ["scenario_generation.yml", "Scenario YAML"],
  ["comparison.json", "Comparison JSON"],
  ["final_report.xlsx", "Feature report XLSX"],
  ["visual_differences_report.xlsx", "Excel report"],
  ["dashboard_comparison_report.docx", "DOCX report"],
  ["hierarchy_data_exports.zip", "Hierarchy exports"],
];
const SUPPORTED_FILTER_SCREENSHOT_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const MAX_DASHBOARD_CONFIG_ROWS = 10;
const DASHBOARD_CONFIG_FIELDS = [
  ["workspaceName", "Workspace Name"],
  ["semanticModel", "Semantic Model"],
  ["reportName", "Report Name"],
];
const DASHBOARD_CONFIG_URL_FIELDS = [
  ["snowflakeLink", "Snowflake"],
  ["gcpLink", "GCP"],
];
const DASHBOARD_CONFIG_COLUMNS = [
  ...DASHBOARD_CONFIG_FIELDS,
  ...DASHBOARD_CONFIG_URL_FIELDS,
];
const dashboardConfigRows = document.querySelector("#dashboard-config-rows");
const dashboardConfigCount = document.querySelector("#dashboard-config-count");
const dashboardConfigEditStatus = document.querySelector("#dashboard-config-edit-status");
const dashboardConfigLinkStatus = document.querySelector("#dashboard-config-link-status");
const dashboardConfigAddButton = document.querySelector("#dashboard-config-add-row");
const dashboardConfigCatchButton = document.querySelector("#dashboard-config-catch-links");
const dashboardConfigDeleteButton = document.querySelector("#dashboard-config-delete-row");
const dashboardConfigClearButton = document.querySelector("#dashboard-config-clear-all");
let selectedDashboardConfigRow = null;
let dashboardConfigLookupInProgress = false;
let verifiedReportLinks = null;
function initializeTabs(selector) {
  const tabs = [...document.querySelectorAll(selector)];

  function activateTab(tab, moveFocus = false) {
    if (!tabs.includes(tab)) {
      throw new Error("Cannot activate a tab that does not belong to this tab list.");
    }
    tabs.forEach((currentTab) => {
      const active = currentTab === tab;
      const panelId = currentTab.getAttribute("aria-controls");
      const panel = panelId ? document.getElementById(panelId) : null;
      if (!panel) throw new Error(`Tab panel "${panelId}" was not found.`);
      currentTab.setAttribute("aria-selected", String(active));
      currentTab.tabIndex = active ? 0 : -1;
      panel.hidden = !active;
    });
    if (tab === overviewTab || tab === historyTab) void loadRunHistory();
    if (moveFocus) tab.focus();
  }

  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => activateTab(tab));
    tab.addEventListener("keydown", (event) => {
      let nextIndex;
      if (event.key === "ArrowRight") {
        nextIndex = (index + 1) % tabs.length;
      } else if (event.key === "ArrowLeft") {
        nextIndex = (index - 1 + tabs.length) % tabs.length;
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = tabs.length - 1;
      } else {
        return;
      }
      event.preventDefault();
      activateTab(tabs[nextIndex], true);
    });
  });

  return activateTab;
}

const activateMainTab = initializeTabs("[data-main-tab]");
const activateSetupTab = initializeTabs("[data-setup-tab]");

document.querySelector("#overview-refresh-history")
  .addEventListener("click", () => { void loadRunHistory(); });
document.querySelector("#refresh-run-history")
  .addEventListener("click", () => { void loadRunHistory(); });
document.querySelector("#overview-start-run").addEventListener("click", () => {
  activateMainTab(runTab, true);
});
document.querySelector("#overview-open-history").addEventListener("click", () => {
  activateMainTab(historyTab, true);
});
document.querySelector("#scenario-open-options").addEventListener("click", () => {
  activateMainTab(runTab, true);
  activateSetupTab(document.querySelector("#validation-settings-tab"), true);
});

function getDashboardConfigValues(row) {
  return Object.fromEntries(DASHBOARD_CONFIG_FIELDS.map(([field]) => [
    field,
    row.querySelector(`[data-field="${field}"]`).textContent.trim(),
  ]));
}

function getDashboardConfigUrl(row, field) {
  return row.querySelector(`[data-field="${field}"]`).value.trim();
}

function isPowerBiReportUrl(value) {
  try {
    const url = new URL(String(value || "").trim());
    return url.protocol === "https:" &&
      url.hostname === "app.powerbi.com" &&
      /^\/groups\/[^/]+\/reports\/[^/]+(?:\/|$)/i.test(url.pathname);
  } catch {
    return false;
  }
}

function getDashboardConfigReportMetadata(row) {
  const metadata = {
    dashboard_report_name: row.dataset.dashboardReportName || "",
    semantic_model_name: row.dataset.semanticModelName || "",
    snowflake_workspace_name: row.dataset.snowflakeWorkspaceName || "",
    gcp_workspace_name: row.dataset.gcpWorkspaceName || "",
  };
  const requiredFields = [
    metadata.dashboard_report_name,
    metadata.snowflake_workspace_name,
    metadata.gcp_workspace_name,
  ];
  return requiredFields.every((value) => value.trim()) ? metadata : null;
}

function getVerifiedDashboardReportMetadata(urlA, urlB) {
  const links = verifiedReportLinks;
  if (!links || !links.row.isConnected) return null;
  if (links.sourceUrl !== urlA || links.targetUrl !== urlB) return null;
  if (dashboardConfigKey(getDashboardConfigValues(links.row)) !== links.key) return null;
  return links.reportMetadata || getDashboardConfigReportMetadata(links.row);
}

function setDashboardConfigReportMetadata(row, metadata) {
  row.dataset.dashboardReportName = metadata.dashboard_report_name;
  row.dataset.semanticModelName = metadata.semantic_model_name;
  row.dataset.snowflakeWorkspaceName = metadata.snowflake_workspace_name;
  row.dataset.gcpWorkspaceName = metadata.gcp_workspace_name;
}

function clearDashboardConfigReportMetadata(row) {
  delete row.dataset.dashboardReportName;
  delete row.dataset.semanticModelName;
  delete row.dataset.snowflakeWorkspaceName;
  delete row.dataset.gcpWorkspaceName;
}

function dashboardConfigKey(values) {
  return JSON.stringify(DASHBOARD_CONFIG_FIELDS.map(([field]) => values[field]));
}

function clearActiveVerifiedReportLinks() {
  if (!verifiedReportLinks) return;
  const { sourceUrl, targetUrl } = verifiedReportLinks;
  if (form.elements.urlA.value === sourceUrl) form.elements.urlA.value = "";
  if (form.elements.urlB.value === targetUrl) form.elements.urlB.value = "";
  verifiedReportLinks = null;
}

function clearDashboardConfigRowResolution(row) {
  const wasResolved = Boolean(row.dataset.resolvedFor);
  const wasVerified = row.dataset.linkSource === "verified";
  delete row.dataset.resolvedFor;
  clearDashboardConfigReportMetadata(row);
  if (wasVerified) {
    DASHBOARD_CONFIG_URL_FIELDS.forEach(([field]) => {
      row.querySelector(`[data-field="${field}"]`).value = "";
    });
    delete row.dataset.linkSource;
  }
  if (verifiedReportLinks?.row === row) clearActiveVerifiedReportLinks();
  if (DASHBOARD_CONFIG_URL_FIELDS.some(([field]) => getDashboardConfigUrl(row, field))) {
    row.dataset.linkSource = "manual";
  } else if (wasVerified) {
    delete row.dataset.linkSource;
  }
  if (selectedDashboardConfigRow === row) {
    form.elements.urlA.value = getDashboardConfigUrl(row, "snowflakeLink");
    form.elements.urlB.value = getDashboardConfigUrl(row, "gcpLink");
  }
  if (wasResolved) {
    dashboardConfigLinkStatus.textContent =
      "Worksheet details changed or were cleared; run Catch links again before using this row.";
    dashboardConfigLinkStatus.dataset.status = "UNABLE TO VERIFY";
  }
  return wasResolved;
}

function updateDashboardConfigUrlCell(row, field, environment, rowNumber, verified) {
  const input = row.querySelector(`[data-field="${field}"]`);
  const cell = input.closest("td");
  const link = cell.querySelector("a");
  const url = input.value.trim();
  const valid = isPowerBiReportUrl(url);

  input.setAttribute("aria-label", `${environment} report URL, row ${rowNumber}`);
  input.setAttribute("aria-invalid", String(Boolean(url && !valid)));
  input.title = url || "Paste a Power BI report URL";
  cell.classList.toggle("dashboard-config-link-invalid", Boolean(url && !valid));
  cell.classList.toggle("dashboard-config-link-verified", valid && verified);
  if (valid) {
    link.href = url;
    link.hidden = false;
    link.textContent = verified ? "Verified" : "Open";
    link.setAttribute(
      "aria-label",
      `${verified ? "Verified" : "Open"} ${environment} report URL for row ${rowNumber}`,
    );
  } else {
    link.removeAttribute("href");
    link.hidden = true;
    link.textContent = "";
    link.removeAttribute("aria-label");
  }
}

function createDashboardConfigRow() {
  const row = document.createElement("tr");
  const numberCell = document.createElement("th");
  numberCell.scope = "row";
  numberCell.className = "dashboard-config-row-number";
  row.append(numberCell);

  DASHBOARD_CONFIG_FIELDS.forEach(([field, label]) => {
    const cell = document.createElement("td");
    cell.contentEditable = "true";
    cell.tabIndex = 0;
    cell.setAttribute("role", "textbox");
    cell.dataset.field = field;
    cell.spellcheck = false;
    row.append(cell);
  });

  DASHBOARD_CONFIG_URL_FIELDS.forEach(([field, environment]) => {
    const linkCell = document.createElement("td");
    linkCell.className = "dashboard-config-link-cell";
    const input = document.createElement("input");
    input.type = "url";
    input.className = "dashboard-config-url-input";
    input.dataset.field = field;
    input.placeholder = "Paste Power BI report URL";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("aria-label", `${environment} report URL`);
    const link = document.createElement("a");
    link.className = "dashboard-config-open-link";
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.hidden = true;
    linkCell.append(input, link);
    row.append(linkCell);
  });
  dashboardConfigRows.append(row);
  return row;
}

function updateDashboardConfigTable() {
  const rows = [...dashboardConfigRows.querySelectorAll("tr")];
  let readyRows = 0;
  let incompleteRows = 0;

  rows.forEach((row, index) => {
    row.querySelector(".dashboard-config-row-number").textContent = String(index + 1);
    DASHBOARD_CONFIG_FIELDS.forEach(([field, label]) => {
      row.querySelector(`[data-field="${field}"]`)
        .setAttribute("aria-label", `${label}, row ${index + 1}`);
    });

    const values = getDashboardConfigValues(row);
    const populatedFields = Object.values(values).filter(Boolean).length;
    const key = dashboardConfigKey(values);
    let sourceUrl = getDashboardConfigUrl(row, "snowflakeLink");
    let targetUrl = getDashboardConfigUrl(row, "gcpLink");
    let resolved = row.dataset.linkSource === "verified" &&
      row.dataset.resolvedFor === key &&
      isPowerBiReportUrl(sourceUrl) &&
      isPowerBiReportUrl(targetUrl);
    if (row.dataset.resolvedFor && !resolved) clearDashboardConfigRowResolution(row);
    sourceUrl = getDashboardConfigUrl(row, "snowflakeLink");
    targetUrl = getDashboardConfigUrl(row, "gcpLink");
    resolved = row.dataset.linkSource === "verified" &&
      row.dataset.resolvedFor === key &&
      isPowerBiReportUrl(sourceUrl) &&
      isPowerBiReportUrl(targetUrl);
    const hasValidUrls = isPowerBiReportUrl(sourceUrl) && isPowerBiReportUrl(targetUrl);
    const hasAnyUrl = Boolean(sourceUrl || targetUrl);

    const hasCatchDetails = Boolean(values.workspaceName && values.reportName);
    if (hasCatchDetails || hasValidUrls) {
      readyRows += 1;
    } else if (populatedFields > 0 || hasAnyUrl) {
      incompleteRows += 1;
    }
    updateDashboardConfigUrlCell(row, "snowflakeLink", "Snowflake", index + 1, resolved);
    updateDashboardConfigUrlCell(row, "gcpLink", "GCP", index + 1, resolved);
  });

  dashboardConfigCount.textContent = `${readyRows} of ${MAX_DASHBOARD_CONFIG_ROWS} jobs added`;
  dashboardConfigAddButton.disabled = rows.length >= MAX_DASHBOARD_CONFIG_ROWS;
  const selectedValues = selectedDashboardConfigRow?.isConnected
    ? getDashboardConfigValues(selectedDashboardConfigRow)
    : null;
  dashboardConfigCatchButton.disabled = dashboardConfigLookupInProgress ||
    !selectedValues ||
    !selectedValues.workspaceName ||
    !selectedValues.reportName;
  dashboardConfigCatchButton.textContent = dashboardConfigLookupInProgress
    ? "Searching…"
    : "Catch links";
  dashboardConfigDeleteButton.disabled = rows.length === 0;
  dashboardConfigClearButton.disabled = !rows.some((row) =>
    DASHBOARD_CONFIG_FIELDS.some(([field]) =>
      row.querySelector(`[data-field="${field}"]`).textContent.trim(),
    ) || DASHBOARD_CONFIG_URL_FIELDS.some(([field]) =>
      getDashboardConfigUrl(row, field),
    ),
  );
  dashboardConfigEditStatus.textContent = incompleteRows
    ? `${incompleteRows} incomplete row${incompleteRows === 1 ? "" : "s"}`
    : "Editable worksheet";
}

function selectDashboardConfigRow(row) {
  const previousRow = selectedDashboardConfigRow;
  if (
    previousRow !== row &&
    verifiedReportLinks &&
    verifiedReportLinks.row !== row
  ) {
    clearActiveVerifiedReportLinks();
  }
  selectedDashboardConfigRow = row;
  dashboardConfigRows.querySelectorAll("tr").forEach((candidate) => {
    candidate.classList.toggle("is-active", candidate === row);
  });
  const values = getDashboardConfigValues(row);
  const key = dashboardConfigKey(values);
  const sourceUrl = getDashboardConfigUrl(row, "snowflakeLink");
  const targetUrl = getDashboardConfigUrl(row, "gcpLink");
  const validUrlPair = isPowerBiReportUrl(sourceUrl) && isPowerBiReportUrl(targetUrl);
  form.elements.urlA.value = sourceUrl;
  form.elements.urlB.value = targetUrl;
  if (
    row.dataset.linkSource === "verified" &&
    row.dataset.resolvedFor === key &&
    validUrlPair
  ) {
    verifiedReportLinks = {
      row,
      key,
      sourceUrl,
      targetUrl,
      reportMetadata: getDashboardConfigReportMetadata(row),
    };
    dashboardConfigLinkStatus.textContent =
      "PASS: Both report links were verified. The semantic-model value is reserved for the output DOCX.";
    dashboardConfigLinkStatus.dataset.status = "PASS";
  } else {
    verifiedReportLinks = null;
    if (validUrlPair) {
      dashboardConfigLinkStatus.textContent =
        "Both Power BI URLs are loaded from this row. Pasted links are used as supplied and are not auto-verified.";
      dashboardConfigLinkStatus.dataset.status = "MANUAL";
    } else if (previousRow !== row || !dashboardConfigLinkStatus.textContent) {
      if (Object.values(values).some(Boolean)) {
        dashboardConfigLinkStatus.textContent =
          "Enter Workspace Name (Snowflake or Tredence-prefixed GCP name) and Report Name for Catch links. A Tredence name is mapped to its base Snowflake name. Semantic Model is optional DOCX metadata; you can also paste both report URLs into columns D/E.";
        dashboardConfigLinkStatus.dataset.status = "UNABLE TO VERIFY";
      } else {
        dashboardConfigLinkStatus.textContent =
          "Fill in Workspace Name (Snowflake or Tredence-prefixed GCP name) and Report Name for Catch links; add Semantic Model for DOCX metadata, or paste both report URLs into columns D/E.";
        delete dashboardConfigLinkStatus.dataset.status;
      }
    }
  }
  updateDashboardConfigTable();
}

function markDashboardConfigUrlsManual(row) {
  delete row.dataset.resolvedFor;
  row.dataset.linkSource = "manual";
  clearDashboardConfigReportMetadata(row);
  if (verifiedReportLinks?.row === row) clearActiveVerifiedReportLinks();
  if (selectedDashboardConfigRow === row) {
    const sourceUrl = getDashboardConfigUrl(row, "snowflakeLink");
    const targetUrl = getDashboardConfigUrl(row, "gcpLink");
    form.elements.urlA.value = sourceUrl;
    form.elements.urlB.value = targetUrl;
    const validUrlPair = isPowerBiReportUrl(sourceUrl) && isPowerBiReportUrl(targetUrl);
    dashboardConfigLinkStatus.textContent = validUrlPair
      ? "Both Power BI URLs are loaded from this row. Pasted links are used as supplied and are not auto-verified."
      : "Paste valid Power BI report URLs into both Snowflake and GCP columns.";
    dashboardConfigLinkStatus.dataset.status = validUrlPair ? "MANUAL" : "UNABLE TO VERIFY";
  }
}

function addDashboardConfigRow(focus = true) {
  if (dashboardConfigRows.rows.length >= MAX_DASHBOARD_CONFIG_ROWS) {
    dashboardConfigEditStatus.textContent = "The worksheet is limited to 10 rows.";
    return null;
  }

  const row = createDashboardConfigRow();
  selectDashboardConfigRow(row);
  updateDashboardConfigTable();
  if (focus) row.querySelector('[contenteditable="true"]').focus();
  return row;
}

function insertDashboardConfigText(cell, text) {
  const selection = window.getSelection();
  if (!selection?.rangeCount || !cell.contains(selection.anchorNode)) {
    cell.append(document.createTextNode(text));
    return;
  }

  const range = selection.getRangeAt(0);
  range.deleteContents();
  const textNode = document.createTextNode(text);
  range.insertNode(textNode);
  range.setStartAfter(textNode);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

dashboardConfigRows.addEventListener("focusin", (event) => {
  const row = event.target.closest("tr");
  if (row) selectDashboardConfigRow(row);
});
dashboardConfigRows.addEventListener("click", (event) => {
  const row = event.target.closest("tr");
  if (row) selectDashboardConfigRow(row);
});
dashboardConfigRows.addEventListener("input", (event) => {
  const cell = event.target.closest('[contenteditable="true"][data-field]');
  const urlInput = event.target.closest(".dashboard-config-url-input[data-field]");
  if (cell) {
    clearDashboardConfigRowResolution(cell.closest("tr"));
  } else if (urlInput) {
    markDashboardConfigUrlsManual(urlInput.closest("tr"));
  }
  updateDashboardConfigTable();
});
dashboardConfigRows.addEventListener("paste", (event) => {
  const cell = event.target.closest(
    '[contenteditable="true"][data-field], .dashboard-config-url-input[data-field]',
  );
  const clipboardText = event.clipboardData?.getData("text/plain");
  if (!cell || clipboardText === undefined) return;

  const normalizedText = clipboardText.replace(/\r\n?/g, "\n");
  if (!normalizedText.includes("\t") && !normalizedText.includes("\n")) {
    if (cell.matches(".dashboard-config-url-input")) return;
    event.preventDefault();
    clearDashboardConfigRowResolution(cell.closest("tr"));
    insertDashboardConfigText(cell, normalizedText);
    updateDashboardConfigTable();
    return;
  }

  event.preventDefault();
  const pastedRows = normalizedText.split("\n");
  if (pastedRows[pastedRows.length - 1] === "") pastedRows.pop();
  const startRow = cell.closest("tr");
  const startRowIndex = [...dashboardConfigRows.rows].indexOf(startRow);
  const startFieldIndex = DASHBOARD_CONFIG_COLUMNS.findIndex(([field]) => field === cell.dataset.field);
  let truncated = false;
  let lastEditedCell = cell;

  pastedRows.forEach((pastedRow, rowOffset) => {
    const rowIndex = startRowIndex + rowOffset;
    if (rowIndex >= MAX_DASHBOARD_CONFIG_ROWS) {
      truncated = true;
      return;
    }

    while (dashboardConfigRows.rows.length <= rowIndex) addDashboardConfigRow(false);
    const targetRow = dashboardConfigRows.rows[rowIndex];
    clearDashboardConfigRowResolution(targetRow);
    pastedRow.split("\t").forEach((value, columnOffset) => {
      const fieldIndex = startFieldIndex + columnOffset;
      if (fieldIndex >= DASHBOARD_CONFIG_COLUMNS.length) {
        if (value.trim()) truncated = true;
        return;
      }
      const [field] = DASHBOARD_CONFIG_COLUMNS[fieldIndex];
      const targetCell = targetRow.querySelector(`[data-field="${field}"]`);
      if (DASHBOARD_CONFIG_URL_FIELDS.some(([urlField]) => urlField === field)) {
        targetCell.value = value.trim();
        targetRow.dataset.linkSource = "manual";
        delete targetRow.dataset.resolvedFor;
        clearDashboardConfigReportMetadata(targetRow);
      } else {
        targetCell.textContent = value;
      }
      lastEditedCell = targetCell;
    });
  });

  updateDashboardConfigTable();
  const finalRow = lastEditedCell.closest("tr");
  if (finalRow) selectDashboardConfigRow(finalRow);
  if (truncated) {
    dashboardConfigEditStatus.textContent = "Only the first 10 rows and 5 worksheet columns were pasted.";
  }
});

document.querySelector("#dashboard-config-add-row").addEventListener("click", () => {
  addDashboardConfigRow();
});
document.querySelector("#dashboard-config-delete-row").addEventListener("click", () => {
  const row = selectedDashboardConfigRow?.isConnected
    ? selectedDashboardConfigRow
    : dashboardConfigRows.lastElementChild;
  if (!row) return;

  const nextRow = row.nextElementSibling || row.previousElementSibling;
  clearDashboardConfigRowResolution(row);
  row.remove();
  selectedDashboardConfigRow = null;
  if (nextRow) selectDashboardConfigRow(nextRow);
  else {
    form.elements.urlA.value = "";
    form.elements.urlB.value = "";
    verifiedReportLinks = null;
  }
  updateDashboardConfigTable();
  if (!nextRow) dashboardConfigEditStatus.textContent = "Row deleted. Add a row to continue.";
});
document.querySelector("#dashboard-config-clear-all").addEventListener("click", () => {
  dashboardConfigRows.querySelectorAll("tr").forEach(clearDashboardConfigRowResolution);
  dashboardConfigRows.querySelectorAll("[contenteditable='true']").forEach((cell) => {
    cell.textContent = "";
  });
  dashboardConfigRows.querySelectorAll(".dashboard-config-url-input").forEach((input) => {
    input.value = "";
  });
  form.elements.urlA.value = "";
  form.elements.urlB.value = "";
  verifiedReportLinks = null;
  updateDashboardConfigTable();
  dashboardConfigEditStatus.textContent = "Worksheet cleared.";
});

createDashboardConfigRow();
updateDashboardConfigTable();

async function catchDashboardConfigLinks() {
  const row = selectedDashboardConfigRow?.isConnected
    ? selectedDashboardConfigRow
    : null;
  if (!row) {
    dashboardConfigLinkStatus.textContent = "Select a complete worksheet row before catching links.";
    dashboardConfigLinkStatus.dataset.status = "FAIL";
    return;
  }

  const values = getDashboardConfigValues(row);
  if (!values.workspaceName || !values.reportName) {
    dashboardConfigLinkStatus.textContent =
      "Complete Workspace Name (Snowflake or Tredence-prefixed GCP name) and Report Name to catch links. Semantic Model is optional DOCX metadata.";
    dashboardConfigLinkStatus.dataset.status = "FAIL";
    return;
  }

  const requestedKey = dashboardConfigKey(values);
  clearDashboardConfigRowResolution(row);
  dashboardConfigLookupInProgress = true;
  dashboardConfigLinkStatus.dataset.status = "IN_PROGRESS";
  dashboardConfigLinkStatus.textContent =
    "Searching Power BI workspaces and verifying both report links. This may take a few minutes.";
  updateDashboardConfigTable();

  try {
    const response = await fetch("/api/report-links/catch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspace_name: values.workspaceName,
        semantic_model_name: values.semanticModel,
        report_name: values.reportName,
      }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload.detail || payload.error || "Report-link discovery failed.");
    }

    const sourceUrl = payload.source_report_url;
    const targetUrl = payload.target_report_url;
    const validPowerBiUrl = (value) => {
      try {
        const url = new URL(value);
        return url.protocol === "https:" && url.hostname === "app.powerbi.com";
      } catch {
        return false;
      }
    };
    const fullyVerified = payload.status === "PASS" &&
      payload.source?.verified === true &&
      payload.target?.verified === true &&
      sourceUrl === payload.source?.report_url &&
      targetUrl === payload.target?.report_url &&
      validPowerBiUrl(sourceUrl) &&
      validPowerBiUrl(targetUrl);
    if (!fullyVerified) {
      const failures = [payload.source, payload.target]
        .filter((result) => result && result.verified !== true)
        .map((result) => `${result.environment}: ${result.error || result.status}`);
      dashboardConfigLinkStatus.textContent =
        `${payload.status || "UNABLE TO VERIFY"}: ${
          failures.join(" | ") || payload.error || "Both report links were not verified."
        }`;
      dashboardConfigLinkStatus.dataset.status = payload.status || "UNABLE TO VERIFY";
      return;
    }

    if (!row.isConnected || dashboardConfigKey(getDashboardConfigValues(row)) !== requestedKey) {
      dashboardConfigLinkStatus.textContent =
        "Worksheet details changed during lookup; run Catch links again for the updated row.";
      dashboardConfigLinkStatus.dataset.status = "UNABLE TO VERIFY";
      return;
    }

    const reportMetadata = {
      dashboard_report_name: `${payload.source.report_name} / ${payload.target.report_name}`,
      semantic_model_name: values.semanticModel,
      snowflake_workspace_name: payload.source.workspace_name,
      gcp_workspace_name: payload.target.workspace_name,
    };
    const requiredReportMetadata = [
      reportMetadata.dashboard_report_name,
      reportMetadata.snowflake_workspace_name,
      reportMetadata.gcp_workspace_name,
    ];
    if (requiredReportMetadata.some(
      (value) => typeof value !== "string" || !value.trim(),
    )) {
      dashboardConfigLinkStatus.textContent =
        "UNABLE TO VERIFY: report-link results omitted report or workspace metadata.";
      dashboardConfigLinkStatus.dataset.status = "UNABLE TO VERIFY";
      return;
    }

    setDashboardConfigReportMetadata(row, reportMetadata);
    row.dataset.resolvedFor = requestedKey;
    row.dataset.linkSource = "verified";
    row.querySelector('[data-field="snowflakeLink"]').value = sourceUrl;
    row.querySelector('[data-field="gcpLink"]').value = targetUrl;
    updateDashboardConfigTable();
    if (selectedDashboardConfigRow === row) {
      form.elements.urlA.value = sourceUrl;
      form.elements.urlB.value = targetUrl;
      verifiedReportLinks = {
        row,
        key: requestedKey,
        sourceUrl,
        targetUrl,
        reportMetadata,
      };
    }
    dashboardConfigLinkStatus.textContent = selectedDashboardConfigRow === row
      ? "PASS: Snowflake and GCP report titles and URLs are verified. Semantic Model is reserved for the output DOCX."
      : "PASS: Both links are verified for this row. Select it to load the links and DOCX metadata.";
    dashboardConfigLinkStatus.dataset.status = "PASS";
  } catch (error) {
    dashboardConfigLinkStatus.textContent = `Report-link lookup failed: ${error.message}`;
    dashboardConfigLinkStatus.dataset.status = "FAIL";
  } finally {
    dashboardConfigLookupInProgress = false;
    updateDashboardConfigTable();
  }
}

dashboardConfigCatchButton.addEventListener("click", catchDashboardConfigLinks);

[form.elements.urlA, form.elements.urlB].forEach((input) => {
  input.addEventListener("input", (event) => {
    if (!verifiedReportLinks) return;
    const active = verifiedReportLinks;
    const companion = event.target === form.elements.urlA
      ? form.elements.urlB
      : form.elements.urlA;
    const oldCompanionUrl = event.target === form.elements.urlA
      ? active.targetUrl
      : active.sourceUrl;
    if (companion.value === oldCompanionUrl) companion.value = "";
    verifiedReportLinks = null;
    dashboardConfigLinkStatus.textContent =
      "A comparison URL was edited. Worksheet links remain separate; use Catch links to restore the verified pair.";
    dashboardConfigLinkStatus.dataset.status = "UNABLE TO VERIFY";
  });
});

function updateElapsedTime() {
  const totalSeconds = Math.floor((performance.now() - runStartedAt) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const duration = hours > 0
    ? [hours, minutes, seconds].map((part) => String(part).padStart(2, "0")).join(":")
    : [minutes, seconds].map((part) => String(part).padStart(2, "0")).join(":");
  runElapsed.textContent = `Elapsed ${duration}`;
}

function stopRunTimer() {
  if (runTimer !== null) {
    window.clearInterval(runTimer);
    runTimer = null;
  }
}

function setRunBusy(busy) {
  form.setAttribute("aria-busy", String(busy));
  form.querySelectorAll("input, textarea, button").forEach((control) => {
    control.disabled = busy;
  });
}

function startProgress(labels) {
  stopRunTimer();
  runStartedAt = performance.now();
  updateElapsedTime();
  runTimer = window.setInterval(updateElapsedTime, 1000);
  runProgressSteps.replaceChildren(
    ...labels.map((label) => {
      const step = document.createElement("li");
      step.textContent = label;
      step.dataset.state = "pending";
      return step;
    }),
  );
  runProgress.hidden = false;
  runProgressBar.hidden = false;
  setProgressStep(0);
}

function setProgressStep(activeIndex) {
  const steps = [...runProgressSteps.children];
  steps.forEach((step, index) => {
    step.dataset.state = index < activeIndex ? "complete" : index === activeIndex ? "active" : "pending";
    if (index === activeIndex) step.setAttribute("aria-current", "step");
    else step.removeAttribute("aria-current");
  });
  runProgressTitle.textContent = steps[activeIndex]?.textContent || "Working...";
}

function finishProgress() {
  stopRunTimer();
  runProgressSteps.querySelectorAll("li").forEach((step) => {
    step.dataset.state = "complete";
    step.removeAttribute("aria-current");
  });
  runProgressTitle.textContent = "Run complete";
  runProgressBar.hidden = true;
}

function failProgress(message) {
  stopRunTimer();
  const activeStep = runProgressSteps.querySelector('[data-state="active"]');
  if (activeStep) {
    activeStep.dataset.state = "failed";
    activeStep.removeAttribute("aria-current");
  }
  runProgressTitle.textContent = `Run stopped: ${message}`;
  runProgressBar.hidden = true;
}

function updateRequirementsSummary() {
  const filterScenario = form.querySelector(
    'input[name="workflowPhases"][value="filterScenarios"]',
  );
  const filtersRequirement = form.querySelector(
    'input[name="requirements"][value="filters"]',
  );
  if (filterScenario.checked) filtersRequirement.checked = true;
  const selected = [...document.querySelectorAll('input[name="requirements"]:checked')];
  const total = document.querySelectorAll('input[name="requirements"]').length;
  const selectedPhases = document.querySelectorAll('input[name="workflowPhases"]:checked').length;
  const totalPhases = document.querySelectorAll('input[name="workflowPhases"]').length;
  const workflowEnabled = form.elements.useMidscene.checked || selectedPhases > 0;
  const customRequirementEnabled = form.elements.customRequirementEnabled.checked;
  let selectionLabel = `${selected.length} selected`;
  if (selected.length === total) selectionLabel = "All";
  else if (selected.length === 0) selectionLabel = "None";
  selectionLabel += ` · ${selectedPhases}/${totalPhases} phases ${workflowEnabled ? "enabled" : "off"}`;
  if (customRequirementEnabled) {
    selectionLabel = selectionLabel === "None" ? "Other" : `${selectionLabel} + Other`;
  }
  document.querySelector("#requirement-selection-state").textContent = selectionLabel;
  workflowPhaseState.textContent = workflowEnabled
    ? selectedPhases
      ? `${selectedPhases} optional phase${selectedPhases === 1 ? "" : "s"} selected. Starting and final states will also be recorded without workflow screenshots.`
      : "Enabled for starting and final state records only; select optional phases to add interactions."
    : selectedPhases
      ? "Selected phases are paused. Enable the interaction workflow to run them."
      : "Select an interaction phase to enable the workflow, or enable it to record only starting and final states.";
}

const customRequirementToggle = form.elements.customRequirementEnabled;
const customRequirementPanel = document.querySelector("#custom-requirement-panel");
const customRequirementInput = form.elements.other;
const updateCustomRequirementVisibility = () => {
  customRequirementPanel.hidden = !customRequirementToggle.checked;
  customRequirementInput.disabled = !customRequirementToggle.checked;
};

document.querySelectorAll('input[name="requirements"]')
  .forEach((input) => input.addEventListener("change", updateRequirementsSummary));
document.querySelectorAll('input[name="workflowPhases"]')
  .forEach((input) => input.addEventListener("change", updateRequirementsSummary));
form.elements.useMidscene.addEventListener("change", updateRequirementsSummary);
customRequirementToggle.addEventListener("change", () => {
  updateCustomRequirementVisibility();
  updateRequirementsSummary();
});
updateCustomRequirementVisibility();
updateRequirementsSummary();

const setChecks = (checked) => {
  document.querySelectorAll('input[name="requirements"], input[name="workflowPhases"]')
    .forEach((input) => { input.checked = checked; });
  form.elements.useMidscene.checked = checked;
};
document.querySelector("#select-all").addEventListener("click", () => {
  setChecks(true);
  customRequirementToggle.checked = true;
  updateCustomRequirementVisibility();
  updateRequirementsSummary();
});
document.querySelector("#clear-all").addEventListener("click", () => {
  setChecks(false);
  customRequirementToggle.checked = false;
  updateCustomRequirementVisibility();
  updateRequirementsSummary();
});

function renderComparison(payload) {
  const comparison = payload.comparison;
  const runId = payload.savedRun?.runId;
  if (!comparison || !runId) {
    throw new Error("The comparison response did not include report artifacts.");
  }
  const watchdogStatus = payload.scenarioWatchdog?.status || "unavailable";
  const blockingReasons = payload.scenarioWatchdog?.blockingReasons || [];
  const reasonText = blockingReasons.length
    ? ` Block reason(s): ${blockingReasons.slice(0, 4).join(" | ")}.`
    : "";
  const displayStatus = watchdogStatus === "completed"
    ? comparison.status
    : "Unable to Verify";
  const statusClass = displayStatus === "Pass"
    ? "success"
    : displayStatus === "Fail" ? "error" : "warning";
  comparisonSummary.className = `comparison-status ${statusClass}`;
  comparisonSummary.textContent =
    `Overall result: ${displayStatus}. Watchdog: ${watchdogStatus}.${reasonText} ` +
    `Captured tabs: ${comparison.tab_count_a} baseline / ${comparison.tab_count_b} compare. Run ID: ${runId}`;

  comparisonRows.replaceChildren();
  for (const tab of comparison.tabs || []) {
    if (!tab.features) {
      const row = document.createElement("tr");
      for (const value of [
        `Tab ${Number(tab.tab_index) + 1}`,
        tab.observation || "Tab capture could not be matched.",
        "—",
        "—",
        tab.result || "Unable to Verify",
      ]) {
        const cell = document.createElement("td");
        cell.textContent = value;
        row.append(cell);
      }
      comparisonRows.append(row);
      continue;
    }
    for (const feature of tab.features) {
      const row = document.createElement("tr");
      const resultCell = document.createElement("td");
      const values = [
        tab.tab_name_base || tab.tab_name_compare || `Tab ${Number(tab.tab_index) + 1}`,
        feature.feature,
        feature.base_count,
        feature.compare_count,
        feature.result,
      ];
      for (let index = 0; index < values.length; index += 1) {
        const cell = index === 4 ? resultCell : document.createElement("td");
        cell.textContent = String(values[index] ?? "");
        if (index === 4) cell.className = feature.result === "Pass"
          ? "success"
          : feature.result === "Fail" ? "error" : "warning";
        row.append(cell);
      }
      comparisonRows.append(row);
    }
  }
  document.querySelector("#download-comparison-json").href =
    `/api/runs/${encodeURIComponent(runId)}/artifacts/comparison.json`;
  document.querySelector("#download-comparison-excel").href =
    `/api/runs/${encodeURIComponent(runId)}/artifacts/visual_differences_report.xlsx`;
  document.querySelector("#download-comparison-docx").href =
    `/api/runs/${encodeURIComponent(runId)}/artifacts/dashboard_comparison_report.docx`;
  const hierarchyExportsLink = document.querySelector("#download-hierarchy-data-exports");
  const hasHierarchyExports = payload.savedRun?.files?.includes("hierarchy_data_exports.zip") === true;
  hierarchyExportsLink.hidden = !hasHierarchyExports;
  if (hasHierarchyExports) {
    hierarchyExportsLink.href =
      `/api/runs/${encodeURIComponent(runId)}/artifacts/hierarchy_data_exports.zip`;
  }
  comparisonResults.hidden = false;
  return displayStatus;
}

function statusClassForResult(status) {
  if (status === "Pass") return "success";
  if (status === "Fail") return "error";
  return "warning";
}

function createHistoryArtifactLinks(run) {
  const links = document.createElement("div");
  links.className = "history-artifact-links";
  for (const [filename, label] of HISTORY_ARTIFACT_LABELS) {
    if (!run.artifacts.includes(filename)) continue;
    const link = document.createElement("a");
    link.className = "link-button";
    link.href = `/api/runs/${encodeURIComponent(run.runId)}/artifacts/${encodeURIComponent(filename)}`;
    link.textContent = label;
    link.setAttribute("aria-label", `${label} for run ${run.runId}`);
    links.append(link);
  }
  if (!links.childElementCount) {
    const note = document.createElement("span");
    note.textContent = "No downloadable artifacts";
    links.append(note);
  }
  return links;
}

function renderRunHistory(payload) {
  if (
    !payload ||
    !Array.isArray(payload.runs) ||
    !Number.isInteger(payload.totalCount) ||
    payload.totalCount < payload.runs.length
  ) {
    throw new Error("The run history response is incomplete.");
  }
  for (const run of payload.runs) {
    if (
      !run ||
      typeof run.runId !== "string" ||
      typeof run.status !== "string" ||
      typeof run.scenarioStatus !== "string" ||
      !Array.isArray(run.artifacts)
    ) {
      throw new Error("The run history response contains an invalid run record.");
    }
  }

  historyRows.replaceChildren();
  for (const run of payload.runs) {
    const row = document.createElement("tr");
    const runIdCell = document.createElement("td");
    const runId = document.createElement("code");
    runId.textContent = run.runId;
    runIdCell.append(runId);

    const resultCell = document.createElement("td");
    const result = document.createElement("span");
    result.className = statusClassForResult(run.status);
    result.textContent = run.status;
    resultCell.append(result);

    const watchdogCell = document.createElement("td");
    watchdogCell.textContent = run.scenarioStatus;

    const pagesCell = document.createElement("td");
    pagesCell.textContent =
      `Base ${run.basePageCount ?? "—"} / Compare ${run.comparePageCount ?? "—"}`;

    const artifactsCell = document.createElement("td");
    artifactsCell.append(createHistoryArtifactLinks(run));
    row.append(runIdCell, resultCell, watchdogCell, pagesCell, artifactsCell);
    historyRows.append(row);
  }

  const latestRun = payload.runs[0];
  overviewRunCount.textContent = String(payload.totalCount);
  if (!latestRun) {
    overviewLatestResult.textContent = "No runs";
    overviewLatestResult.className = "";
    overviewLatestScenario.textContent = "Not available";
    overviewLatestScenario.className = "";
    overviewLatestDetail.textContent =
      "No saved runs yet. Start a validation run to see its summary and scenario artifacts here.";
    overviewLatestArtifacts.replaceChildren();
    historyEmpty.hidden = false;
    historyTableContainer.hidden = true;
    historyStatus.textContent = "No saved validation runs were found.";
    historyStatus.className = "";
    return;
  }

  overviewLatestResult.textContent = latestRun.status;
  overviewLatestResult.className = statusClassForResult(latestRun.status);
  overviewLatestScenario.textContent = latestRun.scenarioStatus;
  overviewLatestScenario.className =
    latestRun.scenarioStatus === "validated" ? "success" : "warning";
  overviewLatestDetail.textContent =
    `Run ${latestRun.runId}. Captured pages: Base ${latestRun.basePageCount ?? "—"} / ` +
    `Compare ${latestRun.comparePageCount ?? "—"}.`;
  overviewLatestArtifacts.replaceChildren(createHistoryArtifactLinks(latestRun));
  historyEmpty.hidden = true;
  historyTableContainer.hidden = false;
  historyStatus.textContent =
    `Showing ${payload.runs.length} of ${payload.totalCount} saved validation runs.`;
  historyStatus.className = "success";
}

async function loadRunHistory() {
  historyStatus.textContent = "Loading saved validation runs...";
  historyStatus.className = "";
  try {
    const response = await fetch("/api/runs");
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error("The run history service returned an invalid response.");
    }
    if (!response.ok) {
      throw new Error(payload.detail || "Could not load saved validation runs.");
    }
    renderRunHistory(payload);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not load saved validation runs.";
    historyRows.replaceChildren();
    historyEmpty.hidden = true;
    historyTableContainer.hidden = true;
    historyStatus.textContent = message;
    historyStatus.className = "error";
    overviewRunCount.textContent = "Unavailable";
    overviewLatestResult.textContent = "Unavailable";
    overviewLatestResult.className = "warning";
    overviewLatestScenario.textContent = "Unavailable";
    overviewLatestScenario.className = "warning";
    overviewLatestDetail.textContent = `Saved run history could not be loaded: ${message}`;
    overviewLatestArtifacts.replaceChildren();
  }
}

document.querySelector("#download-scenario-yaml").addEventListener("click", () => {
  if (!latestScenarioYaml) return;
  const blob = new Blob([latestScenarioYaml], { type: "text/yaml;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = "powerbi-vertex-generated-scenario.yml";
  link.click();
  URL.revokeObjectURL(link.href);
});

async function discoverAndGenerateScenario(
  urlA,
  urlB,
  requirements,
  other,
  tabParallelism,
  workflowPhases,
  workflowEnabled,
  useMidscene,
  filterPlan,
) {
  setProgressStep(0);
  status.textContent = "Phase 1/3: Live initial DOM discovery (no values or screenshots)...";
  status.className = "";
  const discoveryResponse = await fetch("/api/extract", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      urlA,
      urlB,
      requirements,
      other: "",
      useMidscene: false,
      scenarioDiscovery: true,
      fullScenarioWorkflow: workflowEnabled,
      workflowPhases,
      filterPlan,
      captureScreenshots: false,
      tabParallelism,
    }),
  });
  const discovery = await discoveryResponse.json();
  if (!discoveryResponse.ok) {
    throw new Error(discovery.detail || "Fast initial DOM discovery failed.");
  }
  const discoveredTabs = (discovery.reports || []).flatMap((report) => report.tabs || []);
  const discoveryFailures = [];
  const reports = Array.isArray(discovery.reports) ? discovery.reports : [];
  if (reports.length !== 2) {
    discoveryFailures.push(`Expected two dashboard captures; received ${reports.length}.`);
  }
  reports.forEach((report, index) => {
    const dashboard = index === 0 ? "Dashboard A" : "Dashboard B";
    if (!report || typeof report !== "object") {
      discoveryFailures.push(`${dashboard}: invalid discovery response.`);
      return;
    }
    if (!Array.isArray(report.tabs) || !report.tabs.length) {
      const reportError = String(report.error || report.detail || "").trim();
      discoveryFailures.push(
        `${dashboard}: ${reportError || "no report pages were discovered."}`,
      );
      return;
    }
    report.tabs.forEach((tab) => {
      if (!tab || typeof tab !== "object") {
        discoveryFailures.push(`${dashboard}: invalid report-page record.`);
        return;
      }
      if (tab.domValidation?.valid === true) return;
      const page = String(tab.tabName || "Unnamed page");
      const errors = Array.isArray(tab.domValidation?.errors)
        ? tab.domValidation.errors
        : [];
      const captureError = String(tab.error || tab.detail || "").trim();
      const reason = errors.length
        ? errors.slice(0, 5).join("; ") +
          (errors.length > 5 ? `; and ${errors.length - 5} more validation error(s)` : "")
        : captureError
          ? `Page capture failed before DOM validation: ${captureError}`
          : `DOM validation status: ${tab.domValidation?.status || "missing"}${
            tab.status ? `; page capture status: ${tab.status}` : ""
          }.`;
      discoveryFailures.push(`${dashboard} / ${page}: ${reason}`);
    });
  });
  if (!discoveredTabs.length && reports.length === 2 &&
    reports.every((report) => Array.isArray(report.tabs) && report.tabs.length)) {
    discoveryFailures.push("No report pages were available for scenario generation.");
  }
  if (discoveryFailures.length) {
    throw new Error(
      `Initial DOM validation failed; scenario generation was blocked. ${discoveryFailures.join(" | ")}`,
    );
  }

  setProgressStep(1);
  status.textContent = "Phase 2/3: Generating one scenario per page with Google ADK and Vertex AI...";
  const response = await fetch("/api/scenario/generate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      urlA,
      urlB,
      extraction: discovery,
      requirements,
      other,
      useMidscene,
      workflowPhases,
      filterPlan,
    }),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.detail || "Vertex AI scenario generation failed.");
  if (!Array.isArray(payload.scenarioPlans) || !payload.scenarioPlans.length) {
    throw new Error("Vertex AI did not return executable per-page scenarios.");
  }
  if (payload.scenarioWatchdog?.status !== "validated") {
    throw new Error("Generated scenarios did not pass watchdog validation.");
  }
  latestScenarioYaml = payload.scenarioYaml;
  scenarioYamlOutput.textContent = latestScenarioYaml;
  scenarioGenerationMeta.textContent =
    `Generated by ${payload.provider} (${payload.model}); ${payload.inventorySummary.length} report pages; ` +
    `DOM and scenario checks passed; bounded repairs used: ${payload.scenarioWatchdog.repairAttempts}; ` +
    `requirements: ${payload.requirements.join(", ")}.`;
  generatedScenario.hidden = false;
  return payload;
}

function parseFilterPlan(rawValue) {
  const lines = String(rawValue || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return null;
  if (lines.length > 12) {
    throw new Error("A cumulative filter plan can contain at most 12 selections.");
  }
  const names = new Set();
  return lines.map((line, index) => {
    const separator = line.indexOf("=");
    if (separator <= 0 || separator === line.length - 1) {
      throw new Error(`Filter plan line ${index + 1} must be 'Slicer name = selected value'.`);
    }
    const name = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    const normalizedName = name.replace(/\s+/g, " ").toLocaleLowerCase();
    if (!name || !value) {
      throw new Error(`Filter plan line ${index + 1} needs both a slicer name and value.`);
    }
    if (names.has(normalizedName)) {
      throw new Error(`Filter plan contains the slicer '${name}' more than once.`);
    }
    if (/^(?:all|select all|clear all|\(\s*blank\s*\))$/i.test(value)) {
      throw new Error(`Filter plan line ${index + 1} must use a specific nonblank value.`);
    }
    names.add(normalizedName);
    return { name, value };
  });
}

function clearScreenshotFilterResults() {
  extractedScreenshotFilterPlan = null;
  screenshotFilterResults.hidden = true;
  screenshotFilterSummary.textContent = "";
  screenshotFilterList.replaceChildren();
  useScreenshotFilterPlanButton.disabled = true;
}

function setFilterScreenshot(file) {
  if (filterScreenshotPreviewUrl) {
    URL.revokeObjectURL(filterScreenshotPreviewUrl);
    filterScreenshotPreviewUrl = "";
  }
  filterScreenshotFile = null;
  filterScreenshotPreview.hidden = true;
  filterScreenshotPreviewImage.removeAttribute("src");
  readFilterScreenshotButton.disabled = true;
  clearScreenshotFilterResults();

  if (!file) return;
  if (!SUPPORTED_FILTER_SCREENSHOT_TYPES.has(file.type)) {
    filterScreenshotStatus.textContent = "Choose a PNG, JPEG, or WebP screenshot.";
    filterScreenshotStatus.className = "error";
    return;
  }
  if (file.size === 0) {
    filterScreenshotStatus.textContent = "The selected screenshot is empty.";
    filterScreenshotStatus.className = "error";
    return;
  }
  if (file.size > MAX_FILTER_SCREENSHOT_BYTES) {
    filterScreenshotStatus.textContent = "Screenshot must be 4 MB or smaller.";
    filterScreenshotStatus.className = "error";
    return;
  }

  filterScreenshotFile = file;
  filterScreenshotPreviewUrl = URL.createObjectURL(file);
  filterScreenshotPreviewImage.src = filterScreenshotPreviewUrl;
  filterScreenshotFilename.textContent = `${file.name || "Pasted screenshot"} (${Math.ceil(file.size / 1024)} KB)`;
  filterScreenshotPreview.hidden = false;
  readFilterScreenshotButton.disabled = false;
  filterScreenshotStatus.textContent =
    "Screenshot ready. Select Read filters to extract visible selections.";
  filterScreenshotStatus.className = "";
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      if (typeof reader.result !== "string") {
        reject(new Error("Could not read the screenshot file."));
        return;
      }
      resolve(reader.result);
    }, { once: true });
    reader.addEventListener("error", () => {
      reject(new Error("Could not read the screenshot file."));
    }, { once: true });
    reader.readAsDataURL(file);
  });
}

document.querySelector("#choose-filter-screenshot").addEventListener("click", () => {
  filterScreenshotFileInput.click();
});
filterScreenshotFileInput.addEventListener("change", () => {
  setFilterScreenshot(filterScreenshotFileInput.files?.[0] || null);
  filterScreenshotFileInput.value = "";
});
document.querySelector("#remove-filter-screenshot").addEventListener("click", () => {
  setFilterScreenshot(null);
  filterScreenshotStatus.textContent = "Screenshot removed.";
  filterScreenshotStatus.className = "";
});
filterScreenshotDropzone.addEventListener("dragover", (event) => {
  event.preventDefault();
  filterScreenshotDropzone.classList.add("drag-over");
});
filterScreenshotDropzone.addEventListener("dragleave", () => {
  filterScreenshotDropzone.classList.remove("drag-over");
});
filterScreenshotDropzone.addEventListener("drop", (event) => {
  event.preventDefault();
  filterScreenshotDropzone.classList.remove("drag-over");
  setFilterScreenshot(event.dataTransfer?.files?.[0] || null);
});
document.addEventListener("paste", (event) => {
  const clipboardItems = [...(event.clipboardData?.items || [])];
  const imageItem = clipboardItems.find((item) => item.type.startsWith("image/"));
  if (!imageItem) return;
  event.preventDefault();
  const file = imageItem.getAsFile();
  if (!file) {
    filterScreenshotStatus.textContent = "The clipboard image could not be read.";
    filterScreenshotStatus.className = "error";
    return;
  }
  setFilterScreenshot(file);
});

readFilterScreenshotButton.addEventListener("click", async () => {
  if (!filterScreenshotFile) return;
  readFilterScreenshotButton.disabled = true;
  filterScreenshotStatus.textContent = "Reading visible filters with Vertex AI...";
  filterScreenshotStatus.className = "";
  try {
    const dataUrl = await readFileAsDataUrl(filterScreenshotFile);
    const commaIndex = dataUrl.indexOf(",");
    if (commaIndex < 0) throw new Error("Screenshot data could not be prepared.");
    const response = await fetch("/api/filter-plan/from-screenshot", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mimeType: filterScreenshotFile.type,
        imageBase64: dataUrl.slice(commaIndex + 1),
      }),
    });
    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      throw new Error("The screenshot reader returned an invalid response.");
    }
    if (!response.ok) {
      throw new Error(payload.detail || "Could not read filters from the screenshot.");
    }
    const planText = (payload.filters || [])
      .map((step) => `${step.name} = ${step.value}`)
      .join("\n");
    const plan = parseFilterPlan(planText);
    if (!plan) throw new Error("No specific selected filter values were found.");
    extractedScreenshotFilterPlan = plan;
    screenshotFilterList.replaceChildren(
      ...plan.map((step) => {
        const item = document.createElement("li");
        item.textContent = `${step.name} = ${step.value}`;
        return item;
      }),
    );
    const ignoredAggregateCount = Number(payload.ignoredAggregateCount) || 0;
    screenshotFilterSummary.textContent =
      `Found ${plan.length} specific selection${plan.length === 1 ? "" : "s"}. ` +
      (ignoredAggregateCount
        ? `${ignoredAggregateCount} All/blank selection${ignoredAggregateCount === 1 ? " was" : "s were"} excluded.`
        : "Review the exact names and values before using them.");
    screenshotFilterResults.hidden = false;
    useScreenshotFilterPlanButton.disabled = false;
    filterScreenshotStatus.textContent =
      "Review the extracted selections below. They have not been applied to either dashboard.";
    filterScreenshotStatus.className = "success";
  } catch (error) {
    filterScreenshotStatus.textContent = error instanceof Error
      ? error.message
      : "Could not read filters from the screenshot.";
    filterScreenshotStatus.className = "error";
  } finally {
    readFilterScreenshotButton.disabled = !filterScreenshotFile;
  }
});

useScreenshotFilterPlanButton.addEventListener("click", () => {
  if (!extractedScreenshotFilterPlan?.length) return;
  form.elements.filterPlan.value = extractedScreenshotFilterPlan
    .map((step) => `${step.name} = ${step.value}`)
    .join("\n");
  const filtersRequirement = form.querySelector('input[name="requirements"][value="filters"]');
  if (filtersRequirement) filtersRequirement.checked = true;
  const filterWorkflow = form.querySelector('input[name="workflowPhases"][value="filterScenarios"]');
  if (filterWorkflow) filterWorkflow.checked = true;
  updateRequirementsSummary();
  status.textContent =
    "Screenshot selections added to the ordered plan. Review the plan before starting.";
  status.className = "success";
  form.elements.filterPlan.focus();
});

window.addEventListener("pagehide", () => {
  if (filterScreenshotPreviewUrl) URL.revokeObjectURL(filterScreenshotPreviewUrl);
});

document.querySelector("#run-live-comparison").addEventListener("click", async () => {
  if (!form.reportValidity()) return;
  const urlA = form.elements.urlA.value.trim();
  const urlB = form.elements.urlB.value.trim();
  if (!isPowerBiReportUrl(urlA) || !isPowerBiReportUrl(urlB)) {
    status.textContent =
      "Select a worksheet row with two valid Power BI report URLs, or paste valid URLs into its Snowflake and GCP columns.";
    status.className = "error";
    return;
  }
  form.elements.urlA.value = urlA;
  form.elements.urlB.value = urlB;
  const data = new FormData(form);
  const reportMetadata = getVerifiedDashboardReportMetadata(
    String(data.get("urlA") || "").trim(),
    String(data.get("urlB") || "").trim(),
  );
  const otherRequirement = String(data.get("other") || "").trim();
  const requirements = includeCustomRequirements(
    data.getAll("requirements"),
    otherRequirement,
  );
  const workflowPhases = [...document.querySelectorAll(
    'input[name="workflowPhases"]:checked',
  )].map((input) => input.value);
  let filterPlan;
  try {
    filterPlan = parseFilterPlan(data.get("filterPlan"));
  } catch (error) {
    status.textContent = error.message;
    status.className = "error";
    return;
  }
  if (filterPlan) {
    if (!requirements.includes("filters")) requirements.push("filters");
    if (!workflowPhases.includes("filterScenarios")) {
      workflowPhases.push("filterScenarios");
    }
    form.querySelector('input[name="workflowPhases"][value="filterScenarios"]').checked = true;
    updateRequirementsSummary();
  }
  const useMidscene = data.get("useMidscene") === "on";
  const workflowEnabled = data.get("useMidscene") === "on" || workflowPhases.length > 0;
  if (!requirements.length && (otherRequirement || workflowEnabled)) requirements.push("dom");
  if (!requirements.length) {
    status.textContent = "Select a built-in requirement or add a custom requirement under Other.";
    status.className = "error";
    return;
  }
  resultsEmpty.hidden = true;
  activateMainTab(resultsTab, true);
  resultsPanel.scrollIntoView({ block: "start" });
  setRunBusy(true);
  startProgress([
    "Live DOM discovery",
    "Generate a scenario for each page",
    "Execute scenarios, capture evidence, and compare",
  ]);
  comparisonResults.hidden = true;
  generatedScenario.hidden = true;
  try {
    const generated = await discoverAndGenerateScenario(
      String(data.get("urlA")).trim(),
      String(data.get("urlB")).trim(),
      requirements,
      otherRequirement,
      FIXED_TAB_PARALLELISM,
      workflowPhases,
      workflowEnabled,
      useMidscene,
      filterPlan,
    );
    setProgressStep(2);
    status.textContent = "Phase 3/3: Executing generated page scenarios on both dashboards and comparing DOM structure...";
    const response = await fetch("/api/extract", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        urlA: data.get("urlA"),
        urlB: data.get("urlB"),
        requirements: generated.requirements || requirements,
        other: otherRequirement,
        filterPlan,
        useMidscene,
        fullScenarioWorkflow: workflowEnabled,
        workflowPhases,
        scenarioYaml: generated.scenarioYaml,
        scenarioPlans: generated.scenarioPlans,
        skippedRequirements: generated.skippedRequirements || {},
        scenarioGeneration: {
          provider: generated.provider,
          model: generated.model,
          source: generated.source,
          generatedAt: new Date().toISOString(),
          scenarioCount: generated.scenarioPlans.length,
          scenarioWatchdog: generated.scenarioWatchdog,
        },
        reportMetadata,
        captureScreenshots: data.get("captureScreenshots") === "on",
        tabParallelism: FIXED_TAB_PARALLELISM,
      }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.detail || "Generated scenario comparison failed.");
    const comparisonStatus = renderComparison(payload);
    const blockingReasons = payload.scenarioWatchdog?.blockingReasons || [];
    const reasonText = blockingReasons.length
      ? ` Block reason(s): ${blockingReasons.slice(0, 4).join(" | ")}.`
      : "";
    status.textContent = `Live discovery, scenario generation, and comparison finished: ${comparisonStatus}; ` +
      `watchdog: ${payload.scenarioWatchdog?.status || "unavailable"}.${reasonText} ` +
      `Run ${payload.savedRun.runId}`;
    status.className = comparisonStatus === "Pass"
      ? "success"
      : comparisonStatus === "Fail" ? "error" : "warning";
    finishProgress();
    await loadRunHistory();
  } catch (error) {
    status.textContent = error.message;
    status.className = "error";
    failProgress(error.message);
  } finally {
    setRunBusy(false);
  }
});
