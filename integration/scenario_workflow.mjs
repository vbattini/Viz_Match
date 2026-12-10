import fs from "node:fs";
import path from "node:path";
import { collectFilterDescriptors } from "./filter_capture.mjs";
import { getDefaultRandomFilterCount } from "./filter_scenario_coordinator.mjs";
import { collectSlicerOptionScrolls } from "./slicer_scroll.mjs";
import { classifyVisualType } from "./visual_type.mjs";

const workflowContract = JSON.parse(
  fs.readFileSync(new URL("./scenario_contract.json", import.meta.url), "utf8"),
);
const hierarchyControlClickTimeoutMs = 10_000;
const hierarchyControlStabilityTimeoutMs = 3_000;
const visualHoverTimeoutMs = 5_000;
const supportedSlicerControlSelector =
  "[role='combobox'],[role='listbox'],[aria-haspopup='listbox'],[aria-expanded]," +
  "[class*='slicer-dropdown' i],[class*='dropdown' i]," +
  "[role='checkbox'],input[type='checkbox'],[role='radio'],input[type='radio']";
const workflowScreenshotStyle = `
  .visualContainer [class*="visualHeader"],
  .visualContainer [class*="visual-header"],
  .visualContainer [role="toolbar"],
  .visualContainer [aria-label*="more options" i],
  .visualContainer [title*="more options" i],
  .visualContainer [aria-label*="focus mode" i],
  .visualContainer [title*="focus mode" i],
  .visualContainer [aria-label*="spotlight" i],
  .visualContainer [title*="spotlight" i],
  .visualContainer [aria-label*="show as a table" i],
  .visualContainer [title*="show as a table" i] {
    display: none !important;
  }
`;

function normalize(value) {
  return String(value || "").replace(/\s+/g, " ").trim().toLocaleLowerCase();
}

function isBlankFilterOption(value) {
  return /^\(\s*blank\s*\)$/i.test(normalize(value));
}

function isFilterOptionPlaceholder(value) {
  return /^no results found$/i.test(normalize(value));
}

function isAggregateFilterOption(value) {
  return /^(all|select all|clear all)$/i.test(normalize(value));
}

function matchesPlannedFilterName(filter, name) {
  const plannedName = normalize(name);
  return Boolean(plannedName) &&
    [filter?.filterName, filter?.associatedVisual]
      .some((candidate) => normalize(candidate) === plannedName);
}

function slicerOptionSelectionState(slicer, requestedValue) {
  const options = (slicer?.options || []).filter((option) =>
    option.text && !isFilterOptionPlaceholder(option.text),
  );
  const valueOptions = options.filter((option) =>
    !isAggregateFilterOption(option.text),
  );
  const selectedOptions = valueOptions.filter((option) => option.selected === true);
  const selectionKnown = valueOptions.length > 0 &&
    valueOptions.every((option) => typeof option.selected === "boolean");
  const selectAllOption = options.find((option) =>
    normalize(option.text) === "select all",
  );
  return {
    selectionKnown,
    selectedOptions,
    noneSelected: selectionKnown && selectedOptions.length === 0,
    requestedOnlySelected: selectionKnown &&
      selectedOptions.length === 1 &&
      normalize(selectedOptions[0].text) === normalize(requestedValue),
    allSelected: selectionKnown &&
      Boolean(selectAllOption && selectAllOption.selected === true) &&
      selectedOptions.length === valueOptions.length,
    selectAllOption,
  };
}

function eligibleFilterPlans(slicers, excludedFilterNames = [], includeSelected = false) {
  const excludedNames = new Set(excludedFilterNames.map(normalize));
  return (slicers || [])
    .map((slicer, index) => ({
      ...slicer,
      index: Number.isInteger(slicer.index) && slicer.index >= 0 ? slicer.index : index,
      eligibleOptions: (slicer.options || []).filter((option) =>
        option.text &&
        !isBlankFilterOption(option.text) &&
        !isFilterOptionPlaceholder(option.text) &&
        !isAggregateFilterOption(option.text) &&
        (includeSelected || option.selected !== true),
      ),
    }))
    .filter((slicer) =>
      slicer.complete &&
      ["checkbox", "dropdown", "radio"].includes(slicer.selectionControl) &&
      !excludedNames.has(normalize(slicer.name)) &&
      slicer.eligibleOptions.length > 0,
    );
}

function selectedFilterEvidence(filters) {
  return filters
    .filter((filter) =>
      filter.selection &&
      !/^(all|select all)$/i.test(normalize(filter.selection)),
    )
    .map((filter) => ({
      name: filter.filterName,
      value: filter.selection,
    }));
}

function scenarioId(dashboardName, pageName, sequence) {
  const slug = (value) => normalize(value).replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  return `${slug(dashboardName)}_${slug(pageName)}_${String(sequence).padStart(3, "0")}`;
}

async function visualStates(page) {
  return page.evaluate(() => {
    const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
    const selector = ".visualContainer,[data-visual-id],[data-visual-type]";
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 &&
        style.display !== "none" && style.visibility !== "hidden" &&
        element.getAttribute("aria-hidden") !== "true";
    };
    const candidates = [...document.querySelectorAll(selector)];
    const elements = candidates
      .filter((element) => {
        return visible(element) && !element.parentElement?.closest(selector);
      });
    const states = elements.map((element, index) => {
      const visibleDescendants = (query) =>
        [...element.querySelectorAll(query)].filter(visible);
      const titleElement = visibleDescendants(
        "[data-visual-title],[role='heading'],[class*='visualTitle' i]",
      )[0];
      const title = clean(
        element.getAttribute("aria-label") ||
        element.getAttribute("data-visual-title") ||
        titleElement?.getAttribute("data-visual-title") ||
        titleElement?.innerText ||
        titleElement?.textContent ||
        element.getAttribute("title"),
      );
      const dataVisualId = clean(
        element.getAttribute("data-visual-id") ||
        element.querySelector("[data-visual-id]")?.getAttribute("data-visual-id"),
      );
      const identity = dataVisualId
        ? { value: dataVisualId, source: "data-visual-id" }
        : element.id
          ? { value: element.id, source: "element id" }
          : title
            ? { value: title, source: "visible title" }
            : null;
      const rect = element.getBoundingClientRect();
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
      const controls = visibleDescendants("button,[role='button'],[role='menuitem']");
      const hierarchyControls = controls.filter((control) =>
        /\b(?:expanded|collapsed|expand|collapse)\b/i.test(
          `${control.getAttribute("aria-label") || ""} ${control.getAttribute("title") || ""}`,
        ),
      );
      const drillControls = controls.filter((control) =>
        /\b(?:drill up|drill down|go to (?:the )?next level)\b/i.test(
          `${control.getAttribute("aria-label") || ""} ${control.getAttribute("title") || ""} ${clean(control.innerText || control.textContent)}`,
        ),
      );
      const columnHeaderLabels = columnHeaders
        .map((cell) => clean(cell.innerText || cell.textContent))
        .filter(Boolean);
      const hasGrid = Boolean(element.querySelector("[role='grid'],table,[role='table']"));
      const hasHierarchySemantics =
        Boolean(element.querySelector(
          "[role='treegrid'],[aria-level],[role='rowheader'][aria-expanded]",
        )) ||
        expandableRows.length > 0 ||
        hierarchyControls.length > 0;
      const visualIdentity = identity || (
        hasGrid &&
        rowHeaders.length > 0 &&
        columnHeaderLabels.length >= 2 &&
        hasHierarchySemantics
          ? {
            value: columnHeaderLabels.join("|"),
            source: "hierarchy column headers",
          }
          : null
      );
      const cells = visibleDescendants(
        "[role='gridcell'],[role='cell'],td,th,[role='rowheader'],[role='columnheader']",
      );
      const dataCells = visibleDescendants(
        "[role='gridcell'],[role='cell'],td",
      ).filter((cell) => !cell.matches("[role='columnheader']"));
      const errorMarkers = visibleDescendants(
        "[aria-label*='error' i],[aria-label*='failed' i],[aria-label*='unable' i]," +
        "[title*='error' i],[title*='failed' i],[title*='unable' i]," +
        "[alt*='error' i],[alt*='failed' i],[alt*='unable' i]," +
        "[class*='error-message' i],[class*='errormessage' i]," +
        "[class*='erroricon' i],[class*='error-icon' i],[role='alert']",
      ).map((marker) => ({
        role: marker.getAttribute("role") || "",
        ariaLabel: marker.getAttribute("aria-label") || "",
        title: marker.getAttribute("title") || "",
        alt: marker.getAttribute("alt") || "",
        className: typeof marker.className === "string" ? marker.className : "",
        text: clean(marker.innerText || marker.textContent).slice(0, 300),
      }));
      const clone = element.cloneNode(true);
      clone.querySelectorAll(
        "button,[role='button'],[role='toolbar'],[role='menuitem']",
      ).forEach((control) => control.remove());
      const hierarchySignature = visibleDescendants(
        "[role='rowheader'],[class*='expandableCell' i]",
      ).map((row) => [
        row.getAttribute("aria-level") || "",
        row.getAttribute("aria-expanded") || "",
        typeof row.className === "string" ? row.className : "",
      ].join(":")).join("|");
      const headerSignature = [...columnHeaders, ...rowHeaders]
        .map((cell) => clean(cell.innerText || cell.textContent))
        .filter(Boolean)
        .join("|");
      const cellSignature = cells
        .map((cell) => clean(cell.innerText || cell.textContent))
        .filter(Boolean)
        .join("|");
      const textSignature = clean(clone.innerText || clone.textContent).slice(0, 4000);
      return {
        index,
        domIndex: candidates.indexOf(element),
        id: dataVisualId || element.id || "",
        identity: visualIdentity?.value || "",
        identitySource: visualIdentity?.source || "",
        identityKey: visualIdentity
          ? `${visualIdentity.source}:${clean(visualIdentity.value).toLocaleLowerCase()}`
          : null,
        title,
        ariaLabel: element.getAttribute("aria-label") || "",
        dataVisualType: element.getAttribute("data-visual-type") || "",
        className: typeof element.className === "string" ? element.className : "",
        bounds: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        containsTreeGrid: Boolean(element.querySelector("[role='treegrid']")),
        containsHierarchicalRows:
          Boolean(element.querySelector("[aria-level],[role='rowheader'][aria-expanded]")) ||
          expandableRows.length > 0,
        containsExpandableRows: expandableRows.length > 0,
        containsHierarchyControls: hierarchyControls.length > 0,
        containsDrillControls: drillControls.length > 0,
        containsGrid: Boolean(element.querySelector("[role='grid']")),
        containsTable: Boolean(element.querySelector("table,[role='table']")),
        containsSlicer: Boolean(element.querySelector(
          "[class*='slicer' i],[role='combobox'],[role='listbox'],[aria-haspopup='listbox']," +
          "[role='checkbox'],input[type='checkbox'],[role='radio'],input[type='radio']",
        )),
        rowHeaderCount: rowHeaders.length,
        columnHeaderCount: columnHeaders.length,
        dataCellCount: dataCells.length,
        errorMarkers,
        contentSignature: [
          headerSignature,
          hierarchySignature,
          cellSignature,
          textSignature,
        ].join("||"),
      };
    });
    const identityCounts = new Map();
    for (const state of states) {
      if (state.identityKey) {
        identityCounts.set(
          state.identityKey,
          (identityCounts.get(state.identityKey) || 0) + 1,
        );
      }
    }
    return states.map((state) => ({
      ...state,
      stableIdentity: Boolean(
        state.identityKey && identityCounts.get(state.identityKey) === 1,
      ),
      identityKey: state.identityKey && identityCounts.get(state.identityKey) === 1
        ? state.identityKey
        : null,
    }));
  });
}

const NO_DATA_MESSAGE_PATTERNS = [
  /\bno\s+(?:data|records?|rows?)\s+(?:to\s+(?:display|show|report)|available|found|returned|present)\b/i,
  /\bno\s+(?:data|records?|rows?)\s+(?:for|in)\s+(?:this|the|current|selected)\s+(?:visual|chart|report|page|selection|query|period|filter|date\s+range)\b/i,
  /\bno\s+(?:data|records?|rows?)\s+(?:is|are|was|were)\s+(?:available|found|present|returned)\b/i,
  /\bno\s+(?:data|records?|rows?)(?=$|[.!?;])/i,
  /\bthere\s+(?:is|are|was|were)\s+no\s+(?:data|records?|rows?)(?=$|[.!?;])/i,
  /\bnothing\s+to\s+(?:show|display)\b/i,
];

export function isExplicitNoDataMessage(text) {
  const normalized = String(text ?? "")
    .replace(/\|+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (/\bno\s+data\s+issues?\s+to\s+report\b/i.test(normalized)) return false;
  return NO_DATA_MESSAGE_PATTERNS.some((pattern) => pattern.test(normalized));
}

async function inspectFilterDataState(page) {
  const visuals = await visualStates(page);
  const issues = [];
  const errorMessage = /query\s+has\s+exceeded\s+(?:the\s+)?available\s+resources?\b|(?:could(?:n't| not)|unable to|failed to|cannot|can't)\s+(?:load|retrieve|render|display)\s+(?:the\s+)?(?:data|visual)|(?:something went wrong|there (?:was|is) an error)\s+(?:with|loading|retrieving|rendering|displaying)?|error\s+(?:loading|retrieving|fetching|rendering|displaying)\s+(?:the\s+)?(?:data|visual|query)/i;
  const errorMarker = /\b(?:visual[-_ ]?error|error[-_ ]?(?:visual|message|icon)|failed[-_ ]?visual)\b/i;
  for (const visual of visuals) {
    const text = [
      visual.ariaLabel,
      visual.title,
      visual.contentSignature,
      ...(visual.errorMarkers || []).flatMap((marker) => [
        marker.ariaLabel,
        marker.title,
        marker.alt,
        marker.className,
        marker.text,
      ]),
    ].filter(Boolean).join(" ");
    const identity = visual.title || visual.identity || `visual ${visual.index + 1}`;
    if (errorMessage.test(text) || (visual.errorMarkers || []).some((marker) =>
      errorMarker.test(`${marker.ariaLabel} ${marker.title} ${marker.alt} ${marker.className}`),
    )) {
      issues.push(`${identity} displays a visual error: ${text.slice(0, 240)}`);
      continue;
    }
    if (visual.containsSlicer) continue;
    if (isExplicitNoDataMessage(text)) {
      issues.push(`${identity} reports no data: ${text.slice(0, 240)}`);
      continue;
    }
    if (
      (visual.containsGrid || visual.containsTable) &&
      visual.columnHeaderCount > 0 &&
      visual.dataCellCount === 0
    ) {
      issues.push(`${identity} is a table with headers but no visible data cells.`);
    }
  }
  return {
    usable: issues.length === 0,
    issues,
    inspectedVisualCount: visuals.filter((visual) => !visual.containsSlicer).length,
  };
}

async function loadingState(page) {
  return page.evaluate(() => {
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 &&
        style.display !== "none" && style.visibility !== "hidden" &&
        style.opacity !== "0" && element.getAttribute("aria-hidden") !== "true";
    };
    const indicators = [...document.querySelectorAll(
      "[aria-busy='true'],[role='progressbar'],[aria-label*='loading' i]," +
      "[title*='loading' i],[class*='spinner' i],[class*='loading' i]," +
      "[data-testid*='loading' i]",
    )].filter(visible);
    const bodyText = document.body?.innerText || "";
    return {
      indicatorCount: indicators.length,
      loadingText: /\bloading\s+your\s+report\b|\bloading\s+visuals?\b/i.test(bodyText),
    };
  });
}

export async function waitForReportRender(
  page,
  settleMs = 5_000,
  timeoutMs = Math.max(60_000, settleMs * 6),
) {
  const deadline = Date.now() + timeoutMs;
  let previous = "";
  let stableSince = 0;
  let stableSamples = 0;
  let lastVisualCount = 0;
  let lastLoadingState = { indicatorCount: 0, loadingText: false };

  while (Date.now() < deadline) {
    const [visuals, loading] = await Promise.all([
      visualStates(page),
      loadingState(page),
    ]);
    lastVisualCount = visuals.length;
    lastLoadingState = loading;
    const current = JSON.stringify(visuals);
    if (!loading.indicatorCount && !loading.loadingText && visuals.length > 0) {
      if (current === previous) {
        stableSamples += 1;
      } else {
        previous = current;
        stableSince = Date.now();
        stableSamples = 1;
      }
      if (stableSamples >= 3 && Date.now() - stableSince >= settleMs) {
        return {
          ready: true,
          visibleVisualCount: visuals.length,
          stableForMs: Date.now() - stableSince,
          loadingIndicatorCount: 0,
          loadingText: false,
        };
      }
    } else {
      previous = "";
      stableSince = 0;
      stableSamples = 0;
    }
    await page.waitForTimeout(500);
  }

  return {
    ready: false,
    visibleVisualCount: lastVisualCount,
    loadingIndicatorCount: lastLoadingState.indicatorCount,
    loadingText: lastLoadingState.loadingText,
    detail: `Dashboard did not finish rendering within ${timeoutMs} ms ` +
      `(visible visuals: ${lastVisualCount}, loading indicators: ` +
      `${lastLoadingState.indicatorCount}, loading text: ${lastLoadingState.loadingText}).`,
  };
}

async function waitForStableVisuals(page, settleMs, onRetry = () => {}) {
  let retryEvent = null;
  for (let attempt = 0; attempt <= workflowContract.limits.renderRetries; attempt += 1) {
    const readiness = await waitForReportRender(page, settleMs);
    if (readiness.ready) {
      if (retryEvent) retryEvent.status = "recovered";
      return true;
    }
    if (attempt < workflowContract.limits.renderRetries) {
      retryEvent = onRetry({ attempt: attempt + 1, detail: readiness.detail });
    }
  }
  if (retryEvent) retryEvent.status = "exhausted";
  return false;
}

function changedVisual(before, after, identityKey) {
  const previous = identityKey
    ? before.find((visual) => visual.identityKey === identityKey)
    : before.length === 1
      ? before[0]
      : null;
  if (!previous) return null;
  let current = identityKey
    ? after.find((visual) => visual.identityKey === identityKey)
    : null;
  if (!current && previous?.bounds) {
    const boundsMatches = after.filter((visual) =>
      sameHierarchyBounds(visual.bounds, previous.bounds) &&
      visual.rowHeaderCount > 0 &&
      visual.columnHeaderCount > 0 &&
      (visual.containsGrid || visual.containsTable),
    );
    if (boundsMatches.length === 1) current = boundsMatches[0];
  }
  if (!current && previous?.identitySource === "hierarchy column headers") {
    const matches = after.filter((visual) =>
      visual.identitySource === "hierarchy column headers" &&
      sameHierarchyBounds(visual.bounds, previous.bounds),
    );
    if (matches.length === 1) current = matches[0];
  }
  if (!current || previous.contentSignature === current.contentSignature) return null;
  return current;
}

function classifyHierarchyVisual(visual) {
  return classifyVisualType({
    ...visual,
    visualTitle: visual.title,
    title: visual.title,
    ariaLabel: visual.ariaLabel,
  });
}

function isHierarchyCandidate(visual) {
  if (!visual.stableIdentity || visual.containsSlicer) return false;
  const hasAssociatedHeaders =
    visual.rowHeaderCount > 0 && visual.columnHeaderCount > 0;
  const hierarchySemantics = visual.containsTreeGrid ||
    visual.containsHierarchicalRows ||
    visual.containsExpandableRows ||
    visual.containsHierarchyControls;
  const hasGridEvidence = visual.containsGrid || visual.containsTable;
  const hasHierarchyEvidence = hasAssociatedHeaders && (
    (hasGridEvidence && hierarchySemantics) ||
    visual.containsDrillControls
  );
  const type = classifyHierarchyVisual(visual).type;
  return hasHierarchyEvidence && (type === "Matrix" || visual.containsDrillControls);
}

function hierarchyTarget(visual) {
  return {
    identityKey: visual.identityKey,
    identity: visual.identity,
    identitySource: visual.identitySource,
    title: visual.title,
    visualType: classifyHierarchyVisual(visual).type,
    bounds: visual.bounds,
  };
}

function hierarchySelectionKey(target) {
  if (
    target?.identitySource === "hierarchy column headers" &&
    target.bounds
  ) {
    return `bounds:${target.visualType}:` +
      `${target.bounds.x},${target.bounds.y},` +
      `${target.bounds.width},${target.bounds.height}`;
  }
  return target?.identityKey || null;
}

function sameHierarchyBounds(left, right) {
  if (!left || !right) return false;
  return ["x", "y", "width", "height"].every((key) =>
    Number.isFinite(left[key]) &&
    Number.isFinite(right[key]) &&
    Math.abs(left[key] - right[key]) <= 8,
  );
}

async function resolveHierarchyTarget(page, requestedTarget = null) {
  const states = await visualStates(page);
  const candidates = states.filter(isHierarchyCandidate);
  if (requestedTarget) {
    let matches = candidates.filter(
      (visual) => visual.identityKey === requestedTarget.identityKey,
    );
    if (
      matches.length === 0 &&
      requestedTarget.identitySource === "hierarchy column headers"
    ) {
      matches = candidates.filter((visual) =>
        visual.identitySource === "hierarchy column headers" &&
        classifyHierarchyVisual(visual).type === requestedTarget.visualType &&
        sameHierarchyBounds(visual.bounds, requestedTarget.bounds),
      );
    }
    if (
      matches.length === 0 &&
      requestedTarget.bounds &&
      (requestedTarget.visualType === "Matrix" ||
        requestedTarget.visualType === "Table")
    ) {
      matches = candidates.filter((visual) =>
        classifyHierarchyVisual(visual).type === requestedTarget.visualType &&
        sameHierarchyBounds(visual.bounds, requestedTarget.bounds),
      );
    }
    if (matches.length === 0 && requestedTarget.bounds) {
      const boundsMatches = states.filter((visual) =>
        sameHierarchyBounds(visual.bounds, requestedTarget.bounds) &&
        visual.rowHeaderCount > 0 &&
        visual.columnHeaderCount > 0 &&
        (visual.containsGrid || visual.containsTable),
      );
      if (boundsMatches.length === 1) {
        matches = [boundsMatches[0]];
      }
    }
    if (matches.length !== 1) {
      return {
        status: "unverified",
        detail: matches.length
          ? `Hierarchy visual '${requestedTarget.title || requestedTarget.identity}' is ambiguous in the current DOM.`
          : `Hierarchy visual '${requestedTarget.title || requestedTarget.identity}' is stale or no longer has hierarchy evidence.`,
      };
    }
    return {
      status: "resolved",
      state: matches[0],
      target: hierarchyTarget(matches[0]),
      locator: page.locator(
        ".visualContainer,[data-visual-id],[data-visual-type]",
      ).nth(matches[0].domIndex),
    };
  }
  if (candidates.length !== 1) {
    return {
      status: "unverified",
      detail: candidates.length
        ? `Found ${candidates.length} hierarchy visuals; a unique stable visual target could not be established.`
        : "No visible hierarchy visual with associated row and column headers and corroborating hierarchy controls was found.",
    };
  }
  const candidate = candidates[0];
  return {
    status: "resolved",
    state: candidate,
    target: hierarchyTarget(candidate),
    locator: page.locator(
      ".visualContainer,[data-visual-id],[data-visual-type]",
    ).nth(candidate.domIndex),
  };
}

async function slicerRoots(page) {
  const visualRoots = page.locator(
    ".visualContainer[class*='slicer' i]," +
    ".visualContainer:has([class*='slicer' i])," +
    ".visualContainer[data-visual-type*='slicer' i]," +
    ".visualContainer:has([data-visual-type*='slicer' i])",
  ).filter({ has: page.locator(supportedSlicerControlSelector) });
  if (await visualRoots.count()) return visualRoots;
  return page.locator("[class*='slicer' i]")
    .filter({ hasNot: page.locator("[class*='slicer' i]") })
    .filter({ has: page.locator(supportedSlicerControlSelector) });
}

function assertWorkflowActionGuidance(guidance, action, target) {
  if (!guidance) return;
  if (
    guidance.action !== action ||
    guidance.target !== target ||
    !Array.isArray(guidance.requiredEvidence) ||
    !guidance.instruction ||
    !Array.isArray(guidance.guardrails) ||
    !guidance.safeFallback
  ) {
    throw new Error(`Watchdog guidance is missing or mismatched for '${action}'.`);
  }
}

async function clearSlicerSelection(page, slicerIndex, guidance = null) {
  assertWorkflowActionGuidance(guidance, "clear_slicer_selection", "filter");
  const root = (await slicerRoots(page)).nth(slicerIndex);
  if (!(await root.count()) || !(await root.isVisible().catch(() => false))) return false;
  await root.hover({ timeout: 1_000 }).catch(() => null);
  const clearControls = root.locator(
    "button[aria-label*='clear selection' i]," +
    "[role='button'][aria-label*='clear selection' i]," +
    "button[title*='clear selection' i]," +
    "[role='button'][title*='clear selection' i]",
  ).filter({ visible: true });
  for (let index = 0; index < await clearControls.count(); index += 1) {
    const control = clearControls.nth(index);
    if (
      !(await control.isEnabled().catch(() => false)) ||
      await control.getAttribute("aria-disabled").catch(() => null) === "true"
    ) continue;
    await control.evaluate((element) => element.click());
    return true;
  }
  return false;
}

async function prepareSlicerForPlannedValue(
  page,
  slicerIndex,
  slicerCapture,
  requestedValue,
  guidance = null,
) {
  assertWorkflowActionGuidance(guidance, "clear_slicer_selection", "filter");
  if (!slicerCapture?.complete || !Array.isArray(slicerCapture.options)) {
    throw new Error(
      `A complete option inventory is required to safely prepare '${slicerCapture?.name || "the requested"}' slicer.`,
    );
  }
  if (await clearSlicerSelection(page, slicerIndex, guidance)) {
    return { cleared: true, alreadySelected: false, method: "clear control clicked" };
  }

  const selection = slicerOptionSelectionState(slicerCapture, requestedValue);
  if (!selection.selectionKnown) {
    throw new Error(
      `The '${slicerCapture.name}' slicer's current option selections could not be confirmed, and no clear control is available.`,
    );
  }
  if (selection.noneSelected) {
    return { cleared: false, alreadySelected: false, method: "no existing selections" };
  }
  if (selection.requestedOnlySelected) {
    return {
      cleared: false,
      alreadySelected: true,
      method: "requested value already selected",
    };
  }
  if (selection.allSelected) {
    await clickSlicerOption(
      page,
      slicerIndex,
      selection.selectAllOption.text,
      guidance,
      { action: "clear_slicer_selection", target: "filter" },
    );
    return { cleared: true, alreadySelected: false, method: "Select all toggled off" };
  }

  const selectedValues = selection.selectedOptions
    .map((option) => option.text)
    .slice(0, 5)
    .join(", ");
  throw new Error(
    `The '${slicerCapture.name}' slicer has existing selections that cannot be safely cleared without a clear control` +
    (selectedValues ? `: ${selectedValues}.` : "."),
  );
}

function hasActiveSlicerSelection(slicer) {
  const selection = normalize(slicer.selection);
  return Boolean(selection) && !/^(all|select all|all values|none|no selection)$/i.test(selection);
}

function slicerClearIdentity(slicer) {
  return `${normalize(slicer.filterName)}:${slicer.x}:${slicer.y}`;
}

async function clearSelectedSlicersWithMidscene(page, agent, settleMs, timeoutMs) {
  let slicers = (await collectFilterDescriptors(page))
    .filter((descriptor) => descriptor.filterType === "slicer");
  const maximumClears = slicers.length;
  const attempted = new Set();
  const clearedSlicerNames = [];

  while (true) {
    const slicer = slicers.find((item) =>
      hasActiveSlicerSelection(item) && !attempted.has(slicerClearIdentity(item)),
    );
    if (!slicer) {
      const uncleared = slicers.find(hasActiveSlicerSelection);
      if (uncleared) {
        throw new Error(
          `Midscene did not clear the selected value from slicer '${uncleared.filterName}'.`,
        );
      }
      break;
    }
    if (clearedSlicerNames.length >= maximumClears) {
      throw new Error("Midscene exceeded the number of slicers discovered before initial capture.");
    }

    const identity = slicerClearIdentity(slicer);
    attempted.add(identity);
    await agent.ai(
      `On the current Power BI report page, find only the slicer titled ` +
      `${JSON.stringify(slicer.filterName)} showing ${JSON.stringify(slicer.selection)}. ` +
      "Hover that slicer if needed and click its Clear selections control. " +
      "Do not choose a value, reset the whole report, or change any other control. " +
      "If that exact slicer or its clear control is unavailable, do not click elsewhere.",
    );
    const readiness = await waitForReportRender(page, settleMs, timeoutMs);
    if (!readiness.ready) {
      throw new Error(
        `Report did not finish rendering after Midscene cleared slicer ` +
        `'${slicer.filterName}': ${readiness.detail}`,
      );
    }

    slicers = (await collectFilterDescriptors(page))
      .filter((descriptor) => descriptor.filterType === "slicer");
    const clearedSlicer = slicers.find(
      (item) => slicerClearIdentity(item) === identity,
    );
    if (!clearedSlicer) {
      throw new Error(
        `Could not verify the state of slicer '${slicer.filterName}' after Midscene cleared it.`,
      );
    }
    if (hasActiveSlicerSelection(clearedSlicer)) {
      throw new Error(
        `Midscene did not clear the selected value from slicer '${slicer.filterName}'.`,
      );
    }
    clearedSlicerNames.push(slicer.filterName);
  }

  return {
    clearSelectionClicks: clearedSlicerNames.length,
    clearedSlicerIndices: [],
    clearedSlicerNames,
    renderSettled: true,
  };
}

function isMissingMidsceneCredentials(error) {
  const detail = error instanceof Error ? error.message : String(error);
  return /missing credentials|OPENAI_API_KEY/i.test(detail);
}

async function clearSelectedSlicersWithPlaywright(page, settleMs, timeoutMs) {
  const slicerCount = await (await slicerRoots(page)).count();
  const clearedSlicerIndices = [];
  for (let index = 0; index < slicerCount; index += 1) {
    if (!(await clearSlicerSelection(page, index))) continue;
    clearedSlicerIndices.push(index);
    const readiness = await waitForReportRender(page, settleMs, timeoutMs);
    if (!readiness.ready) {
      throw new Error(
        `Report did not finish rendering after clearing slicer ${index + 1}: ${readiness.detail}`,
      );
    }
  }
  return {
    clearSelectionClicks: clearedSlicerIndices.length,
    clearedSlicerIndices,
    clearedSlicerNames: [],
    renderSettled: true,
  };
}

export async function clearAvailableSlicerSelections(
  page,
  settleMs = 5_000,
  timeoutMs = Math.max(60_000, settleMs * 6),
  agent = null,
) {
  if (agent) {
    try {
      return await clearSelectedSlicersWithMidscene(page, agent, settleMs, timeoutMs);
    } catch (error) {
      if (!isMissingMidsceneCredentials(error)) throw error;
      const result = await clearSelectedSlicersWithPlaywright(page, settleMs, timeoutMs);
      return {
        ...result,
        fallback: {
          from: "midscene",
          to: "playwright",
          reason: "Midscene model credentials are unavailable.",
        },
      };
    }
  }
  return clearSelectedSlicersWithPlaywright(page, settleMs, timeoutMs);
}

async function captureEvidence({
  page,
  captureDom,
  requirements,
  screenshotDirectory,
  relativeDirectory,
  sequence,
  state,
  scenario,
  dashboardName,
  pageName,
  visualName,
  action,
  selectedFilters,
  status,
  detail,
  filterResult,
  captureScreenshot = true,
  captureDomBeforeScreenshot = false,
}) {
  const filename = `workflow-${String(sequence).padStart(3, "0")}-${state}.png`;
  const shouldCaptureScreenshot = captureScreenshot &&
    state !== "initial" && state !== "final-interaction-state";
  const screenshotPath = shouldCaptureScreenshot
    ? path.join(screenshotDirectory, filename)
    : "";
  const relativePath = path.join(relativeDirectory, filename);
  let dom;
  if (captureDomBeforeScreenshot) {
    dom = await captureDom(page, requirements);
  }
  if (shouldCaptureScreenshot) {
    if (captureDomBeforeScreenshot) {
      await page.evaluate(() => new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ));
    }
    await page.mouse.move(-1, -1);
    await page.waitForTimeout(350);
    await page.screenshot({
      path: screenshotPath,
      fullPage: false,
      style: workflowScreenshotStyle,
    });
  }
  if (!captureDomBeforeScreenshot) {
    dom = await captureDom(page, requirements);
  }
  const snapshot = {
    state: `workflow-${state}`,
    action,
    stepIndex: sequence,
    capturedAt: new Date().toISOString(),
    dom,
    screenshot: shouldCaptureScreenshot ? { path: relativePath } : null,
  };
  const evidence = {
    scenarioId: scenarioId(dashboardName, pageName, sequence),
    scenarioName: scenario,
    dashboardName,
    pageName,
    visualName: visualName || "Not identified",
    action,
    selectedFilters: selectedFilters || [],
    screenshotPath: shouldCaptureScreenshot ? relativePath : "",
    executionStatus: status,
    detail,
    ...(filterResult ? { filterResult } : {}),
  };
  return { snapshot, evidence };
}

async function runWorkflowAction(actionGate, action, target, operation, evidenceForResult) {
  if (!actionGate) return operation(null);
  const token = await actionGate.authorizeWorkflowAction(action, target);
  const guidance = actionGate.getWorkflowActionGuidance?.(token) || null;
  let result;
  try {
    assertWorkflowActionGuidance(guidance, action, target);
    result = await operation(guidance);
  } catch (error) {
    actionGate.recordWorkflowAction(token, "failed", {}, String(error));
    throw error;
  }
  const evidence = await evidenceForResult(result);
  const filterSelectionUnverified =
    action === "verify_filter_selection" &&
    evidence?.render_ready === true &&
    (evidence?.filter_selection_observed === false ||
      evidence?.other_filters_unchanged === false);
  if (filterSelectionUnverified) {
    const detail = evidence.filter_selection_observed
      ? "The selected filter value was observed, but one or more other filters also changed."
      : "The report settled, but the selected filter value could not be verified.";
    if (!actionGate.recordWorkflowAction(token, "unverified", evidence, detail)) {
      throw new Error(`Workflow action '${action}' could not be safely recorded as unverified.`);
    }
    result.workflowActionUnverified = true;
    result.workflowActionDetail = detail;
    return result;
  }
  const filterSelectionAttemptUnverified =
    action === "select_filter_value" &&
    result?.renderReady === true &&
    result?.selected === false;
  if (filterSelectionAttemptUnverified) {
    const detail =
      "The report settled after the filter selection attempt, but the selected value was not observed.";
    if (!actionGate.recordWorkflowAction(token, "unverified", evidence, detail)) {
      throw new Error(`Workflow action '${action}' could not be safely recorded as unverified.`);
    }
    result.workflowActionUnverified = true;
    result.workflowActionDetail = detail;
    return result;
  }
  const hierarchyActionUnverified =
    ["drill_down", "expand_hierarchy"].includes(action) &&
    result?.stable === true &&
    (result.action?.unstable === true ||
      (Boolean(result.action?.response) && !result.changed));
  if (hierarchyActionUnverified) {
    const detail = result.action?.detail ||
      "The hierarchy control was activated, but no visual state change was confirmed; further state-changing actions were stopped.";
    if (!actionGate.recordWorkflowAction(token, "unverified", evidence, detail)) {
      throw new Error(`Workflow action '${action}' could not be safely recorded as unverified.`);
    }
    result.workflowActionUnverified = true;
    result.workflowActionDetail = detail;
    return result;
  }
  const completionDetail = evidence?.visual_state_verified === false
    ? result?.detail || "The visual hierarchy state was not verified."
    : "";
  if (!actionGate.recordWorkflowAction(token, "completed", evidence, completionDetail)) {
    throw new Error(
      `Workflow action '${action}' did not satisfy its evidence contract.` +
        (completionDetail ? ` ${completionDetail}` : ""),
    );
  }
  return result;
}

async function clickSlicerOption(
  page,
  slicerIndex,
  value,
  guidance = null,
  { action = "select_filter_value", target = "filter_option" } = {},
) {
  assertWorkflowActionGuidance(guidance, action, target);
  if (isBlankFilterOption(value)) {
    throw new Error('Refusing to select the "(Blank)" filter option.');
  }
  const roots = await slicerRoots(page);
  const root = roots.nth(slicerIndex);
  if (!(await root.count())) throw new Error("The discovered slicer is no longer available.");
  const radioOption = root.getByRole("radio", { name: value, exact: true })
    .filter({ visible: true }).last();
  if (await radioOption.count()) {
    await radioOption.click();
  } else {
    const radioLabels = root.locator("label:has(input[type='radio'])")
      .filter({ visible: true });
    let clickedLabel = false;
    for (let index = 0; index < await radioLabels.count(); index += 1) {
      const label = radioLabels.nth(index);
      if (normalize(await label.innerText()) === normalize(value)) {
        await label.click();
        clickedLabel = true;
        break;
      }
    }
    if (clickedLabel) {
      const apply = page.getByRole("button", { name: /^apply$/i }).filter({ visible: true }).last();
      if (await apply.count()) await apply.click();
      return;
    }
    const checkboxOption = root.getByRole("checkbox", { name: value, exact: true })
      .filter({ visible: true }).last();
    if (await checkboxOption.count()) {
      await checkboxOption.click();
    } else {
      const checkboxLabels = root.locator("label:has(input[type='checkbox'])")
        .filter({ visible: true });
      for (let index = 0; index < await checkboxLabels.count(); index += 1) {
        const label = checkboxLabels.nth(index);
        if (normalize(await label.innerText()) === normalize(value)) {
          await label.click();
          clickedLabel = true;
          break;
        }
      }
      if (!clickedLabel) {
        const triggerCandidates = [
          root.getByRole("combobox").filter({ visible: true }),
          root.locator("[aria-haspopup='listbox']").filter({ visible: true }),
          root.locator("[aria-expanded]").filter({ visible: true }),
          root.locator("[class*='slicer-dropdown' i],[class*='dropdown' i]")
            .filter({ visible: true }),
        ];
        let trigger = null;
        for (const candidate of triggerCandidates) {
          if (await candidate.count()) {
            trigger = candidate.first();
            break;
          }
        }
        if (!trigger) {
          throw new Error("No visible checkbox, radio, or dropdown control was found for this slicer.");
        }
        await trigger.click();
        const optionSelector =
          "[role='option'],[role='checkbox'],[role='radio'],[role='listitem']," +
          "[role='treeitem'],[role='menuitemcheckbox']," +
          "[class*='slicerItemContainer' i]," +
          "label:has(input[type='checkbox']),label:has(input[type='radio'])," +
          "input[type='checkbox'],input[type='radio']";
        const popupSelector =
          ".slicer-dropdown-popup:visible,[role='listbox']:visible," +
          "[class*='dropdown-list' i]:visible";
        const popupIds = [];
        for (const attribute of ["aria-controls", "aria-owns"]) {
          popupIds.push(...(await trigger.getAttribute(attribute) || "").split(/\s+/));
        }
        let dropdownReady = false;
        for (let attempt = 0; attempt < 60; attempt += 1) {
          const expanded = await trigger.getAttribute("aria-expanded")
            .then((value) => value === "true")
            .catch(() => false);
          const localOptionCount = await root.locator(optionSelector)
            .filter({ visible: true }).count();
          const visiblePopups = page.locator(popupSelector);
          let popupHasOptions = false;
          for (let index = 0; index < await visiblePopups.count(); index += 1) {
            if (await visiblePopups.nth(index).locator(optionSelector)
              .filter({ visible: true }).count()) {
              popupHasOptions = true;
              break;
            }
          }
          const popupVisible = await visiblePopups.count() > 0;
          const loading = await page.locator(
            "[class*='dropdown-loader' i]:visible,[aria-busy='true']:visible",
          ).count() > 0;
          if (
            !loading &&
            (expanded || popupVisible) &&
            (localOptionCount > 0 || popupHasOptions || popupVisible && attempt >= 2)
          ) {
            dropdownReady = true;
            break;
          }
          if (attempt < 59) {
            await page.evaluate(() => new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            ));
            await page.waitForTimeout(100);
          }
        }
        if (!dropdownReady) {
          const triggerInfo = await trigger.evaluate((element) => ({
            tag: element.tagName.toLowerCase(),
            role: element.getAttribute("role") || "",
            className: String(element.className || "").slice(0, 120),
            ariaLabel: element.getAttribute("aria-label") || "",
            ariaExpanded: element.getAttribute("aria-expanded"),
            text: String(element.innerText || element.textContent || "")
              .replace(/\s+/g, " ").trim().slice(0, 100),
          }));
          const rootInfo = await root.evaluate((element) => ({
            tag: element.tagName.toLowerCase(),
            className: String(element.className || "").slice(0, 120),
            text: String(element.innerText || "").replace(/\s+/g, " ").trim().slice(0, 150),
          }));
          throw new Error(
            `The '${value}' slicer dropdown did not render an associated option list after opening. ` +
            `Trigger: ${JSON.stringify(triggerInfo)}; slicer: ${JSON.stringify(rootInfo)}.`,
          );
        }
        let optionContainer = null;
        for (const popupId of popupIds) {
          if (!popupId) continue;
          const popup = page.locator(`[id="${popupId}"]`).first();
          if (await popup.count()) {
            try {
              await popup.waitFor({ state: "visible", timeout: 2_000 });
              if (await popup.locator(optionSelector).filter({ visible: true }).count()) {
                optionContainer = popup;
                break;
              }
            } catch {
              // Power BI may leave a stale controlled popup in the DOM.
            }
          }
        }
        if (!optionContainer) {
          const visiblePopups = page.locator(popupSelector);
          const triggerBox = await trigger.boundingBox();
          const popupIndex = await visiblePopups.evaluateAll((elements, box) => {
            if (!box) return -1;
            return elements
              .map((element, index) => {
                const rect = element.getBoundingClientRect();
                return {
                  index,
                  distance: Math.hypot(
                    rect.left + rect.width / 2 - (box.x + box.width / 2),
                    rect.top + rect.height / 2 - (box.y + box.height / 2),
                  ),
                };
              })
              .sort((left, right) => left.distance - right.distance)[0]?.index ?? -1;
          }, triggerBox);
          if (popupIndex >= 0) optionContainer = visiblePopups.nth(popupIndex);
        }
        optionContainer ||= root;
        let optionElements = optionContainer.locator(optionSelector)
          .filter({ visible: true });
        if (!(await optionElements.count())) {
          const globalOptions = page.locator(optionSelector)
            .filter({ visible: true });
          const exactGlobalOption = page.getByText(value, { exact: true })
            .filter({ visible: true });
          if (await exactGlobalOption.count()) {
            optionContainer = page.locator("body");
            optionElements = globalOptions;
          }
        }
        if (!(await optionElements.count())) {
          throw new Error(
            `No visible options were rendered for filter '${value}' after opening its slicer.`,
          );
        }
        const dropdownLoaders = optionContainer.locator("[class*='dropdown-loader' i]");
        for (let index = 0; index < await dropdownLoaders.count(); index += 1) {
          await dropdownLoaders.nth(index).waitFor({ state: "hidden", timeout: 10_000 });
        }
        let option = optionContainer.getByRole("option", { name: value, exact: true })
          .filter({ visible: true }).last();
        if (!(await option.count())) {
          option = optionContainer.getByRole("checkbox", { name: value, exact: true })
            .filter({ visible: true }).last();
        }
        if (!(await option.count())) {
          option = optionContainer.getByRole("radio", { name: value, exact: true })
            .filter({ visible: true }).last();
        }
        if (!(await option.count())) {
          option = optionContainer.getByRole("treeitem", { name: value, exact: true })
            .filter({ visible: true }).last();
        }
        if (!(await option.count())) {
          option = optionContainer.getByRole("listitem", { name: value, exact: true })
            .filter({ visible: true }).last();
        }
        if (!(await option.count())) {
          option = optionContainer.getByRole("menuitemcheckbox", { name: value, exact: true })
            .filter({ visible: true }).last();
        }
        if (!(await option.count())) {
          option = optionContainer.getByText(value, { exact: true })
            .filter({ visible: true }).last();
        }
        if (!(await option.count())) {
          const triggerBox = await trigger.boundingBox();
          const scrollTargetIndex = await optionContainer.evaluate((root, args) => {
            const nodes = [root, ...root.querySelectorAll("*")];
            const candidates = nodes
              .map((element, index) => ({
                element,
                index,
                distance: element.scrollHeight - element.clientHeight,
                overflow: getComputedStyle(element).overflowY,
                optionCount: element.querySelectorAll(args.optionSelector).length,
                semantic: /listbox|slicer|dropdown|list/i.test(
                  `${element.getAttribute("role") || ""} ${element.className || ""}`,
                ),
                centerDistance: args.triggerBox
                  ? Math.hypot(
                      element.getBoundingClientRect().left +
                        element.getBoundingClientRect().width / 2 -
                        (args.triggerBox.x + args.triggerBox.width / 2),
                      element.getBoundingClientRect().top +
                        element.getBoundingClientRect().height / 2 -
                        (args.triggerBox.y + args.triggerBox.height / 2),
                    )
                  : Number.POSITIVE_INFINITY,
              }))
              .filter(({ element, distance, overflow }) =>
                element.clientHeight > 0 &&
                distance > 0 &&
                /^(auto|scroll|overlay|hidden)$/.test(overflow),
              )
              .sort((left, right) =>
                Number(right.optionCount > 0) - Number(left.optionCount > 0) ||
                Number(right.semantic) - Number(left.semantic) ||
                left.centerDistance - right.centerDistance ||
                right.distance - left.distance,
              );
            return candidates[0]?.index ?? -1;
          }, { optionSelector, triggerBox });
          if (scrollTargetIndex < 0) {
            throw new Error(
              `The discovered option '${value}' is not visible and the dropdown has no scrollable option list.`,
            );
          }
          const scrollTarget = scrollTargetIndex === 0
            ? optionContainer
            : optionContainer.locator("*").nth(scrollTargetIndex - 1);
          const originalScrollTop = await scrollTarget.evaluate((element) => element.scrollTop);
          let found = false;
          let scrollDiagnostic = null;
          try {
            await scrollTarget.evaluate((element) => {
              element.scrollTop = 0;
            });
            for (let attempt = 0; attempt < 100; attempt += 1) {
              await page.evaluate(() => new Promise((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(resolve)),
              ));
              option = optionContainer.getByRole("option", { name: value, exact: true })
                .filter({ visible: true }).last();
              if (!(await option.count())) {
                option = optionContainer.getByRole("checkbox", { name: value, exact: true })
                  .filter({ visible: true }).last();
              }
              if (!(await option.count())) {
                option = optionContainer.getByRole("radio", { name: value, exact: true })
                  .filter({ visible: true }).last();
              }
              if (!(await option.count())) {
                option = optionContainer.getByRole("treeitem", { name: value, exact: true })
                  .filter({ visible: true }).last();
              }
              if (!(await option.count())) {
                option = optionContainer.getByRole("listitem", { name: value, exact: true })
                  .filter({ visible: true }).last();
              }
              if (!(await option.count())) {
                option = optionContainer.getByRole("menuitemcheckbox", { name: value, exact: true })
                  .filter({ visible: true }).last();
              }
              if (!(await option.count())) {
                option = optionContainer.getByText(value, { exact: true })
                  .filter({ visible: true }).last();
              }
              if (await option.count()) {
                found = true;
                break;
              }
              const scrollState = await scrollTarget.evaluate((element) => ({
                top: element.scrollTop,
                maxTop: element.scrollHeight - element.clientHeight,
                clientHeight: element.clientHeight,
              }));
              if (scrollState.top >= scrollState.maxTop - 1) break;
              const nextTop = Math.min(
                scrollState.maxTop,
                scrollState.top + Math.max(24, Math.floor(scrollState.clientHeight * 0.8)),
              );
              if (nextTop <= scrollState.top) break;
              await scrollTarget.evaluate((element, top) => {
                element.scrollTop = top;
              }, nextTop);
            }
            if (!found) {
              scrollDiagnostic = await scrollTarget.evaluate((element, selector) => {
                const visible = (candidate) => {
                  const rect = candidate.getBoundingClientRect();
                  const style = getComputedStyle(candidate);
                  return rect.width > 0 && rect.height > 0 &&
                    style.display !== "none" && style.visibility !== "hidden";
                };
                return {
                  tag: element.tagName.toLowerCase(),
                  role: element.getAttribute("role") || "",
                  className: String(element.className || "").slice(0, 120),
                  overflowY: getComputedStyle(element).overflowY,
                  scrollTop: element.scrollTop,
                  maxScrollTop: element.scrollHeight - element.clientHeight,
                  clientHeight: element.clientHeight,
                  visibleOptions: [...element.querySelectorAll(selector)]
                    .filter(visible)
                    .slice(0, 8)
                    .map((option) => String(
                      option.getAttribute("aria-label") ||
                      option.innerText ||
                      option.textContent ||
                      "",
                    ).replace(/\s+/g, " ").trim()),
                };
              }, optionSelector);
            }
          } finally {
            if (!found) {
              await scrollTarget.evaluate((element, top) => {
                element.scrollTop = top;
              }, originalScrollTop);
            }
          }
          if (!found) {
            const containerInfo = await optionContainer.evaluate((element) => ({
              tag: element.tagName.toLowerCase(),
              role: element.getAttribute("role") || "",
              className: String(element.className || "").slice(0, 120),
            }));
            throw new Error(
              `The discovered option '${value}' was not present after scrolling the active dropdown. ` +
              `Container: ${JSON.stringify(containerInfo)}; scroll: ${JSON.stringify(scrollDiagnostic)}.`,
            );
          }
        }
        await option.scrollIntoViewIfNeeded();
        await option.click();
        if (
          trigger &&
          await trigger.count() &&
          await trigger.getAttribute("aria-expanded") === "true"
        ) {
          await trigger.click();
        }
      }
    }
  }
  const apply = page.getByRole("button", { name: /^apply$/i }).filter({ visible: true }).last();
  if (await apply.count()) await apply.click();
}

function hierarchyControlSelectors(kind) {
  if (kind === "expand") {
    return [
      "[aria-label*='At the lowest level of data' i]",
      "[title*='At the lowest level of data' i]",
      "button:has-text('At the lowest level of data')",
      "[aria-label*='Expand all down one level' i]",
      "[title*='Expand all down one level' i]",
      "[aria-label*='Expand one level' i]",
      "[title*='Expand one level' i]",
      "button:has-text('Expand all down one level')",
      "[role='menuitem']:has-text('Expand all down one level')",
    ];
  }
  if (kind === "reset") {
    return [
      "[aria-label*='Drill up' i]",
      "[title*='Drill up' i]",
      "[aria-label*='Go to previous level in the hierarchy' i]",
      "[title*='Go to previous level in the hierarchy' i]",
      "[aria-label*='Go to previous level' i]",
      "[title*='Go to previous level' i]",
      "button:has-text('Drill up')",
      "[role='menuitem']:has-text('Drill up')",
    ];
  }
  return [
    "[aria-label*='At the lowest level of data' i]",
    "[title*='At the lowest level of data' i]",
    "button:has-text('At the lowest level of data')",
    "[aria-label*='Go to the next level in the hierarchy' i]",
    "[title*='Go to the next level in the hierarchy' i]",
    "[aria-label*='Go to next level' i]",
    "[title*='Go to next level' i]",
    "[aria-label*='Drill down' i]",
    "[title*='Drill down' i]",
    "button:has-text('Drill down')",
    "[role='menuitem']:has-text('Drill down')",
  ];
}

async function clickHierarchyControl(page, visual, kind) {
  for (const selector of hierarchyControlSelectors(kind)) {
    const locator = visual.locator(selector);
    for (let index = 0; index < await locator.count(); index += 1) {
      const control = locator.nth(index);
      if (!(await control.isVisible().catch(() => false))) continue;
      const label = normalize(
        await control.getAttribute("aria-label") ||
        await control.getAttribute("title") ||
        await control.innerText().catch(() => ""),
      );
      const ariaDisabled = await control.getAttribute("aria-disabled").catch(() => null);
      const enabled = await control.isEnabled().catch(() => false);
      if (/\bat the lowest level of data\b/i.test(label)) {
        return ariaDisabled === "true" || !enabled
          ? {
            status: "unavailable",
            disabled: true,
            terminal: true,
            detail: "Power BI explicitly reports that the visual is at the lowest level of data.",
          }
          : {
            status: "unstable",
            terminal: true,
            detail: "Power BI reported the lowest data level, but its hierarchy control was enabled; no action was attempted.",
          };
      }
      if (ariaDisabled === "true" || !enabled) {
        return {
          status: "unavailable",
          disabled: true,
          terminal: kind === "expand",
          detail: kind === "expand"
            ? "The hierarchy expansion control is disabled; no further expansion is available."
            : "The hierarchy control is present but disabled; no action was taken.",
        };
      }
      if (!(await waitForStableHierarchyControl(
        page,
        control,
        hierarchyControlStabilityTimeoutMs,
      ))) {
        return {
          status: "unstable",
          detail: "The target-scoped hierarchy control did not remain stable; it was not clicked.",
        };
      }
      await control.scrollIntoViewIfNeeded();
      const hitTest = await control.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const x = bounds.left + bounds.width / 2;
        const y = bounds.top + bounds.height / 2;
        const hit = document.elementFromPoint(x, y);
        const describe = (target) => target ? {
          tag: target.tagName.toLowerCase(),
          role: target.getAttribute("role") || "",
          id: target.id || "",
          className: typeof target.className === "string"
            ? target.className.slice(0, 160)
            : "",
          ariaLabel: target.getAttribute("aria-label") || "",
          title: target.getAttribute("title") || "",
        } : null;
        return {
          reachable: hit === element || element.contains(hit),
          target: describe(element),
          interceptedBy: hit === element || element.contains(hit) ? null : describe(hit),
        };
      });
      if (!hitTest.reachable) {
        return {
          status: "intercepted",
          detail: `The ${label || kind} control is intercepted by ${JSON.stringify(hitTest.interceptedBy)}; no click was attempted.`,
          interceptedBy: hitTest.interceptedBy,
        };
      }
      try {
        await control.click({ timeout: hierarchyControlClickTimeoutMs });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (!/intercepts pointer events|not receiving pointer events|another element.*intercept/i
          .test(detail)) throw error;
        return {
          status: "intercepted",
          detail: `The ${label || kind} control was intercepted during a normal click: ${detail}`,
        };
      }
      return {
        status: "clicked",
        response: `Clicked hierarchy control: ${label || kind}.`,
        label,
      };
    }
  }
  return { status: "missing", response: "" };
}

async function waitForStableHierarchyControl(page, control, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let previousSignature = null;
  let stableSamples = 0;
  while (Date.now() < deadline) {
    const signature = await control.evaluate((element) => {
      if (!element.isConnected || element.disabled ||
        element.getAttribute("aria-disabled") === "true") return null;
      const bounds = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      if (
        bounds.width <= 0 ||
        bounds.height <= 0 ||
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.opacity === "0"
      ) return null;
      return [
        Math.round(bounds.left * 10) / 10,
        Math.round(bounds.top * 10) / 10,
        Math.round(bounds.width * 10) / 10,
        Math.round(bounds.height * 10) / 10,
        element.getAttribute("aria-label") || "",
        element.getAttribute("title") || "",
        element.innerText || element.textContent || "",
      ].join("|");
    }).catch(() => null);
    if (signature && signature === previousSignature) {
      stableSamples += 1;
      if (stableSamples >= 3) return true;
    } else {
      previousSignature = signature;
      stableSamples = signature ? 1 : 0;
    }
    await page.waitForTimeout(60);
  }
  return false;
}

async function clickCellIfAccessible(cell) {
  const hitTest = await cell.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) {
      return { reachable: false, interceptedBy: null };
    }
    const hit = document.elementFromPoint(
      bounds.left + bounds.width / 2,
      bounds.top + bounds.height / 2,
    );
    const describe = (target) => target ? {
      tag: target.tagName.toLowerCase(),
      role: target.getAttribute("role") || "",
      id: target.id || "",
      className: typeof target.className === "string"
        ? target.className.slice(0, 160)
        : "",
      ariaLabel: target.getAttribute("aria-label") || "",
      title: target.getAttribute("title") || "",
    } : null;
    return {
      reachable: hit === element || element.contains(hit),
      interceptedBy: hit === element || element.contains(hit) ? null : describe(hit),
    };
  });
  if (!hitTest.reachable) {
    return {
      clicked: false,
      detail: hitTest.interceptedBy
        ? `The target data cell is intercepted by ${JSON.stringify(hitTest.interceptedBy)}; no click was attempted.`
        : "The target data cell has no visible hit-testable area.",
      interceptedBy: hitTest.interceptedBy,
    };
  }
  try {
    await cell.click({ timeout: hierarchyControlClickTimeoutMs });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (!/intercepts pointer events|not receiving pointer events|another element.*intercept/i
      .test(detail)) throw error;
    return {
      clicked: false,
      detail: `The target data cell was intercepted during a normal click: ${detail}`,
    };
  }
  return { clicked: true, detail: "" };
}

async function clickValueCell(
  visual,
  preferLastHierarchyRow = false,
  refreshHierarchySelection = false,
) {
  const hierarchyRows = visual.locator("[role='rowheader']").filter({ visible: true });
  const cells = visual.locator(
    "[role='gridcell'],[role='cell'],td,[role='graphics-symbol']",
  ).filter({ visible: true });
  const selectedCells = visual.locator(
    "[role='gridcell'][aria-selected='true'],[role='cell'][aria-selected='true']," +
    "td[aria-selected='true'],[role='gridcell'][aria-current='true']," +
    "[role='rowheader'][aria-selected='true'],[role='rowheader'][aria-current='true']",
  ).filter({ visible: true });
  let interception = null;
  let unconfirmedRowHeader = null;
  const hierarchyCandidates = [];
  for (let index = 0; index < await hierarchyRows.count(); index += 1) {
    const cell = hierarchyRows.nth(index);
    const label = normalize(await cell.innerText().catch(() => ""));
    if (label && !/^(?:grand\s+)?total$/i.test(label)) {
      hierarchyCandidates.push({ cell, label, hierarchyRow: true });
    }
  }
  if (preferLastHierarchyRow) hierarchyCandidates.reverse();
  const candidates = [...hierarchyCandidates];
  for (let index = 0; index < await cells.count(); index += 1) {
    const cell = cells.nth(index);
    candidates.push({
      cell,
      label: normalize(await cell.innerText().catch(() => "")),
      hierarchyRow: false,
    });
  }
  if (await selectedCells.count()) {
    const selectedCellText = normalize(
      await selectedCells.first().innerText().catch(() => ""),
    );
    if (
      (!refreshHierarchySelection &&
        (!preferLastHierarchyRow ||
          (hierarchyCandidates.length > 0 &&
            hierarchyCandidates[0].label === selectedCellText))) ||
      (preferLastHierarchyRow &&
        refreshHierarchySelection &&
        hierarchyCandidates.length > 0 &&
        hierarchyCandidates[0].label === selectedCellText)
    ) {
      return { clicked: true, alreadySelected: true, selectedCellText, detail: "" };
    }
  }
  for (const { cell, label, hierarchyRow } of candidates) {
    if (!(await cell.isEnabled().catch(() => true))) continue;
    const expandedBefore = hierarchyRow
      ? await cell.getAttribute("aria-expanded").catch(() => null)
      : null;
    const result = await clickCellIfAccessible(cell);
    if (result.clicked) {
      if (hierarchyRow) {
        const expandedAfter = await cell.getAttribute("aria-expanded").catch(() => null);
        if (expandedBefore !== expandedAfter && expandedAfter !== null) {
          return {
            clicked: false,
            stateChanged: true,
            detail: `Selecting hierarchy row '${label}' changed its expansion state; no further mutation was attempted.`,
          };
        }
        const ariaSelected = await cell.getAttribute("aria-selected").catch(() => null);
        const ariaCurrent = await cell.getAttribute("aria-current").catch(() => null);
        const className = await cell.getAttribute("class").catch(() => "");
        if (
          ariaSelected === "true" ||
          ariaCurrent === "true" ||
          /(?:^|\s)(?:selected|active|is-selected)(?:\s|$)/i.test(className || "")
        ) {
          return { ...result, selectedCellText: label };
        }
        unconfirmedRowHeader = { ...result, selectedCellText: label };
        continue;
      }
      return { ...result, selectedCellText: label };
    }
    if (result.interceptedBy || result.detail.includes("intercepted")) {
      interception = result;
    }
  }
  return unconfirmedRowHeader || interception || {
    clicked: false,
    detail: "No visible, safely hit-testable data cell was available in the identified visual.",
  };
}

async function performHierarchyAction(
  page,
  kind,
  settleMs,
  visualTarget = null,
  waitForStable = null,
  guidance = null,
  allowCellSelection = true,
  preparedHierarchyVisuals = null,
  allowDisabledCompletion = false,
  hierarchySelectionPreference = null,
) {
  const action =
    kind === "expand"
      ? "expand_hierarchy"
      : kind === "reset"
        ? "reset_hierarchy"
        : "drill_down";
  assertWorkflowActionGuidance(guidance, action, "visual_container");
  const waitStable = waitForStable || (() => waitForStableVisuals(page, settleMs));
  let resolved = await resolveHierarchyTarget(page, visualTarget);
  if (resolved.status !== "resolved") {
    return {
      response: "",
      visualIndex: null,
      unstable: true,
      detail: resolved.detail,
    };
  }
  let cellSelectionPrepared = Boolean(
    kind !== "expand" &&
    allowCellSelection &&
    preparedHierarchyVisuals?.has(hierarchySelectionKey(resolved.target)),
  );
  let selectedCellText = "";
  const clickResolvedControl = async () => {
    const { state, target, locator } = resolved;
    await locator.hover({ timeout: visualHoverTimeoutMs });
    const control = await clickHierarchyControl(page, locator, kind);
    if (control.status === "clicked") {
      return {
        ...control,
        response: selectedCellText
          ? `${control.response} Selected hierarchy row: ${selectedCellText}.`
          : control.response,
        visualIndex: state.index,
        target,
        beforeState: state,
        selectedCellText,
      };
    }
    if (control.status === "unavailable" && kind === "reset") {
      return {
        response: "",
        visualIndex: state.index,
        target,
        beforeState: state,
        selectedCellText,
        controlUnavailable: true,
        controlDisabled: control.disabled === true,
        detail: control.detail,
      };
    }
    if (
      control.status === "unavailable" &&
      control.terminal === true &&
      (kind === "expand" || kind === "nextLevel")
    ) {
      return {
        response: "",
        visualIndex: state.index,
        target,
        beforeState: state,
        controlUnavailable: true,
        controlDisabled: control.disabled === true,
        controlTerminal: true,
        detail: control.detail,
      };
    }
    if (control.status === "unstable" || control.status === "unavailable") {
      return {
        response: "",
        visualIndex: state.index,
        target,
        beforeState: state,
        selectedCellText,
        unstable: true,
        detail: control.detail,
      };
    }
    return control;
  };

  if (kind !== "expand" && allowCellSelection && !cellSelectionPrepared) {
    const selection = await clickValueCell(
      resolved.locator,
      hierarchySelectionPreference === "last" ||
        (hierarchySelectionPreference === null &&
          kind === "nextLevel" &&
          allowDisabledCompletion),
      hierarchySelectionPreference === "first" ||
        hierarchySelectionPreference === "last",
    );
    if (selection.clicked) {
      selectedCellText = selection.selectedCellText || "";
      cellSelectionPrepared = true;
      if (!selection.alreadySelected && !(await waitStable())) {
        return {
          response: "",
          visualIndex: resolved.state.index,
          target: resolved.target,
          beforeState: resolved.state,
          unstable: true,
          detail: "The report did not settle after selecting a data cell; the toolbar was not re-used.",
        };
      }
      resolved = await resolveHierarchyTarget(page, resolved.target);
      if (resolved.status !== "resolved") {
        return {
          response: "",
          visualIndex: null,
          target: visualTarget,
          unstable: true,
          detail: `The selected visual could not be re-resolved before the hierarchy action: ${resolved.detail}`,
        };
      }
      preparedHierarchyVisuals?.add(hierarchySelectionKey(resolved.target));
    } else if (selection.interceptedBy || selection.stateChanged) {
      return {
        response: "",
        visualIndex: resolved.state.index,
        target: resolved.target,
        beforeState: resolved.state,
        unstable: true,
        detail: selection.detail,
      };
    }
  }

  const controlResult = await clickResolvedControl();
  if (
    controlResult.response ||
    controlResult.unstable ||
    controlResult.controlUnavailable
  ) return controlResult;
  if (kind === "reset" && !allowCellSelection) {
    return {
      response: "",
      visualIndex: resolved.state.index,
      target: resolved.target,
      beforeState: resolved.state,
      controlUnavailable: controlResult.controlUnavailable ||
        controlResult.status === "unavailable",
      controlDisabled: controlResult.controlDisabled === true,
      detail: controlResult.status === "unavailable" ||
        controlResult.controlUnavailable
        ? controlResult.detail
        : "No enabled Drill up control was visible on the identified visual.",
    };
  }
  return {
    response: "",
    visualIndex: resolved.state.index,
    target: resolved.target,
    beforeState: resolved.state,
    unstable: true,
    detail: controlResult.status === "intercepted"
      ? `The scoped hierarchy control remained intercepted after selecting a data cell. ${controlResult.detail}`
      : controlResult.status === "unavailable"
        ? controlResult.detail
        : cellSelectionPrepared
          ? "No enabled hierarchy control was available after selecting a data cell; the action could not be verified."
          : "No enabled hierarchy control or safely selectable data cell was available; the action could not be verified.",
  };
}

const hierarchyExportDownloadTimeoutMs = 600_000;
const hierarchyExportMenuTimeoutMs = 5_000;

function hierarchyExportResult(finalLevel, status, detail, fileName = "", relativePath = "") {
  return {
    status,
    format: "Data with current layout",
    finalLevel,
    fileName,
    relativePath,
    detail,
  };
}

async function captureHierarchyExportDialogEvidence({
  page,
  screenshotDirectory,
  relativeDirectory,
  finalLevel,
}) {
  const fileName = `hierarchy-export-dialog-level-${finalLevel}.png`;
  const screenshotPath = path.join(screenshotDirectory, fileName);
  const visibleDialogTexts = await page
    .getByRole("dialog")
    .filter({ visible: true })
    .allInnerTexts();
  const visibleDialogText = visibleDialogTexts
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" | ");
  const visibleExportStatusTexts = await page
    .locator("[role='status'], [role='alert']")
    .filter({ visible: true })
    .allInnerTexts();
  const visibleExportStatusText = visibleExportStatusTexts
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter((text) => text && /export|download/i.test(text))
    .join(" | ");
  await page.screenshot({ path: screenshotPath });
  const normalizedRelativeDirectory = String(relativeDirectory || "")
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  return {
    evidenceScreenshot: path.posix.join(normalizedRelativeDirectory, fileName),
    visibleDialogText,
    visibleExportStatusText,
  };
}

function describeHierarchyExportEvidence(evidence) {
  const details = [];
  if (evidence.visibleDialogText) {
    details.push(`Visible dialog text: ${evidence.visibleDialogText}`);
  }
  if (evidence.visibleExportStatusText) {
    details.push(`Visible export status: ${evidence.visibleExportStatusText}`);
  }
  return details.length
    ? ` ${details.join(". ")}.`
    : " No visible accessible export or dialog status text was found.";
}

async function exportHierarchyData({
  page,
  visualTarget,
  finalLevel,
  screenshotDirectory,
  relativeDirectory,
  guidance,
}) {
  assertWorkflowActionGuidance(guidance, "export_hierarchy_data", "visual_container");
  const unavailable = (detail, evidence = {}) => ({
    ...hierarchyExportResult(finalLevel, "unavailable", detail),
    ...evidence,
  });
  if (!Number.isInteger(finalLevel) || finalLevel < 1) {
    return unavailable("A verified final hierarchy level was not available.");
  }
  const resolved = await resolveHierarchyTarget(page, visualTarget);
  if (resolved.status !== "resolved") {
    return unavailable(`The final hierarchy visual could not be re-identified: ${resolved.detail}`);
  }

  let moreOptions = resolved.locator
    .getByRole("button", { name: /^More options$/i })
    .filter({ visible: true })
    .first();
  if (!(await moreOptions.count())) {
    try {
      await resolved.locator.hover({ timeout: visualHoverTimeoutMs });
    } catch (error) {
      if (error?.name === "TimeoutError") {
        return unavailable(`The target visual's More options control could not be revealed: ${error.message}`);
      }
      throw error;
    }
    moreOptions = resolved.locator
      .getByRole("button", { name: /^More options$/i })
      .filter({ visible: true })
      .first();
  }
  if (
    !(await moreOptions.count()) ||
    !(await moreOptions.isVisible()) ||
    !(await moreOptions.isEnabled())
  ) {
    return unavailable("The target visual does not expose an enabled More options control.");
  }
  await moreOptions.click({ timeout: hierarchyControlClickTimeoutMs });

  const exportOption = page
    .getByRole("menuitem", { name: /^Export data$/i })
    .filter({ visible: true })
    .first();
  try {
    await exportOption.waitFor({
      state: "visible",
      timeout: hierarchyExportMenuTimeoutMs,
    });
  } catch (error) {
    if (error?.name === "TimeoutError") {
      await page.keyboard.press("Escape");
      return unavailable(
        "Power BI did not show a visible Export data menu item after opening More options.",
      );
    }
    throw error;
  }
  if (!(await exportOption.isEnabled())) {
    await page.keyboard.press("Escape");
    return unavailable("Power BI's Export data menu item is visible but disabled for the target visual.");
  }
  await exportOption.click();

  const dialog = page
    .getByRole("dialog")
    .filter({ visible: true })
    .filter({ hasText: /Data with current layout/i })
    .first();
  const currentLayout = dialog
    .getByText("Data with current layout")
    .filter({ visible: true })
    .first();
  try {
    await currentLayout.waitFor({ state: "visible", timeout: 5_000 });
  } catch (error) {
    if (error?.name === "TimeoutError") {
      const evidence = await captureHierarchyExportDialogEvidence({
        page,
        screenshotDirectory,
        relativeDirectory,
        finalLevel,
      });
      await page.keyboard.press("Escape");
      return unavailable(
        `After selecting Export data, the workflow could not find a visible option labeled Data with current layout. No other export format was selected.${describeHierarchyExportEvidence(evidence)} Screenshot: ${evidence.evidenceScreenshot}.`,
        evidence,
      );
    }
    throw error;
  }
  if (!(await currentLayout.isEnabled())) {
    await page.keyboard.press("Escape");
    return unavailable("Data with current layout is disabled for the target visual.");
  }
  await currentLayout.click();

  const exportButton = dialog
    .getByRole("button", { name: /^Export$/i })
    .filter({ visible: true })
    .first();
  if (
    !(await exportButton.count()) ||
    !(await exportButton.isVisible()) ||
    !(await exportButton.isEnabled())
  ) {
    await page.keyboard.press("Escape");
    return unavailable("The Export data dialog did not expose an enabled Export button.");
  }

  let download;
  try {
    [download] = await Promise.all([
      page.waitForEvent("download", { timeout: hierarchyExportDownloadTimeoutMs }),
      exportButton.click(),
    ]);
  } catch (error) {
    if (error?.name === "TimeoutError") {
      const evidence = await captureHierarchyExportDialogEvidence({
        page,
        screenshotDirectory,
        relativeDirectory,
        finalLevel,
      });
      if (await dialog.isVisible()) {
        await page.keyboard.press("Escape");
      }
      return {
        ...hierarchyExportResult(
          finalLevel,
          "failed",
          `Power BI did not provide the current-layout download within ${hierarchyExportDownloadTimeoutMs}ms: ${error.message}.${describeHierarchyExportEvidence(evidence)} Screenshot: ${evidence.evidenceScreenshot}.`,
        ),
        ...evidence,
      };
    }
    await page.keyboard.press("Escape");
    throw error;
  }
  const downloadFailure = await download.failure();
  if (downloadFailure) {
    await page.keyboard.press("Escape");
    return hierarchyExportResult(
      finalLevel,
      "failed",
      `Power BI's current-layout download failed: ${downloadFailure}`,
    );
  }

  const extension = path.extname(download.suggestedFilename()).toLowerCase();
  const fileName = `hierarchy-final-current-layout${extension || ".download"}`;
  const exportPath = path.join(screenshotDirectory, fileName);
  await download.saveAs(exportPath);
  const fileStat = fs.statSync(exportPath);
  const relativePath = path.posix.join(
    String(relativeDirectory || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""),
    fileName,
  );
  if (await dialog.isVisible()) {
    await page.keyboard.press("Escape");
  }
  if (!fileStat.isFile() || fileStat.size === 0) {
    return hierarchyExportResult(
      finalLevel,
      "failed",
      "Power BI returned an empty current-layout export file.",
      fileName,
      relativePath,
    );
  }
  if (extension !== ".xlsx") {
    return hierarchyExportResult(
      finalLevel,
      "unavailable",
      `Power BI returned '${extension || "an unnamed format"}' instead of the required Excel .xlsx current-layout export.`,
      fileName,
      relativePath,
    );
  }
  return hierarchyExportResult(
    finalLevel,
    "exported",
    `Exported the terminal hierarchy state using Data with current layout to ${relativePath}.`,
    fileName,
    relativePath,
  );
}

async function resetHierarchyToTop(
  page,
  settleMs,
  visualTarget,
  required,
  waitForStable = null,
  guidance = null,
  preparedHierarchyVisuals = null,
) {
  assertWorkflowActionGuidance(guidance, "reset_hierarchy", "visual_container");
  const waitStable = waitForStable || (() => waitForStableVisuals(page, settleMs));
  if (!(await waitStable())) {
    return {
      status: "Unable to Verify",
      successfulSteps: 0,
      visualTarget,
      detail: "Visuals did not settle before resetting the hierarchy.",
    };
  }
  let successfulSteps = 0;
  let visualIndex = null;
  for (let level = 1; ; level += 1) {
    const action = await performHierarchyAction(
      page,
      "reset",
      settleMs,
      visualTarget,
      waitStable,
      guidance,
      false,
      preparedHierarchyVisuals,
    );
    visualIndex = action.visualIndex;
    visualTarget = action.target || visualTarget;
    if (action.unstable) {
      return {
        status: "Unable to Verify",
        successfulSteps,
        visualIndex,
        visualTarget,
        detail: action.detail ||
          "The target hierarchy action could not be verified; no further mutation was attempted.",
      };
    }
    if (action.controlUnavailable) {
      return {
        status: action.controlDisabled || !required
          ? "completed"
          : "Unable to Verify",
        successfulSteps,
        visualIndex,
        visualTarget,
        detail: action.controlDisabled
          ? "The identified visual's Drill up control is disabled, confirming its top hierarchy level."
          : !required
            ? "No enabled Drill up or previous-level control was available; the visual was already at its top level."
            : action.detail,
      };
    }
    if (!action.response) {
      const verifiedTop = successfulSteps > 0 || !required;
      return {
        status: verifiedTop ? "completed" : "Unable to Verify",
        successfulSteps,
        visualIndex,
        visualTarget,
        detail: successfulSteps
          ? `Clicked Drill up ${successfulSteps} time(s) until no further previous hierarchy level was available.`
          : verifiedTop
            ? "No enabled Drill up or previous-level control was available; the visual was already at its top level."
            : "No enabled Drill up or previous-level control was available, so returning this visual to its top level could not be verified.",
      };
    }
    const stable = await waitStable();
    const after = await visualStates(page);
    if (!stable || !changedVisual(
      action.beforeState ? [action.beforeState] : [],
      after,
      action.target?.identityKey,
    )) {
      if (stable && !required) {
        const stillIdentified = await resolveHierarchyTarget(page, action.target);
        if (stillIdentified.status === "resolved") {
          return {
            status: "completed",
            successfulSteps,
            visualIndex,
            visualTarget,
            detail: action.selectedCellText
              ? `Drill up produced no change on '${action.selectedCellText}'; the visual is already at its initial top level.`
              : "Drill up produced no change; the visual is already at its initial top level.",
          };
        }
      }
      return {
        status: "Unable to Verify",
        successfulSteps,
        visualIndex,
        visualTarget,
        detail: stable
          ? "Drill up was clicked, but no state change was confirmed in the same identified visual."
          : "Visuals did not settle after clicking Drill up.",
      };
    }
    successfulSteps += 1;
  }
  return {
    status: "incomplete",
    successfulSteps,
    visualIndex,
    visualTarget,
    detail: "The hierarchy reset loop ended unexpectedly.",
  };
}

async function executeInteractiveWorkflowInternal({
  page,
  tab,
  dashboardName,
  requirements,
  screenshotDirectory,
  relativeDirectory,
  captureDom,
  settleMs,
  workflowPhases,
  filterScenarioCoordinator,
  dashboardIndex,
  filterPlan = null,
  hierarchyReset = null,
  actionGate: suppliedActionGate,
}) {
  const nestedWorkflowFailure = { occurred: false, detail: "" };
  const preparedHierarchyVisuals = new Set();
  const notifyFilterCoordinatorFailure = (detail) => {
    if (
      !filterScenarioCoordinator ||
      typeof filterScenarioCoordinator.fail !== "function" ||
      !Number.isInteger(dashboardIndex)
    ) return;
    const phases = Array.isArray(filterPlan) && filterPlan.length
      ? filterPlan.map((_, index) => `plan-step-${index + 1}`)
      : ["initial", "filter2"];
    for (const phase of phases) {
      filterScenarioCoordinator.fail({
        pageName: tab.name,
        dashboardIndex,
        phase,
        detail,
      });
    }
  };
  const actionGate = suppliedActionGate
    ? {
      authorizeWorkflowAction: (...args) =>
        suppliedActionGate.authorizeWorkflowAction(...args),
      getWorkflowActionGuidance: (...args) =>
        suppliedActionGate.getWorkflowActionGuidance?.(...args),
      recordWorkflowAction: (...args) => {
        try {
          const recorded = suppliedActionGate.recordWorkflowAction(...args);
          if (!recorded) {
            nestedWorkflowFailure.occurred = true;
            nestedWorkflowFailure.detail = args[3] || "A nested workflow action failed.";
          }
          return recorded;
        } catch (error) {
          nestedWorkflowFailure.occurred = true;
          nestedWorkflowFailure.detail = error instanceof Error ? error.message : String(error);
          throw error;
        }
      },
    }
    : null;
  const defaultPhases = ["drillDown", "hierarchyExpansion", "filterScenarios"];
  const enabledPhases = new Set(workflowPhases ?? defaultPhases);
  const hierarchyResetConfirmed = !hierarchyReset ||
    ["reset", "already_default"].includes(hierarchyReset.status);
  const result = {
    status: "incomplete",
    executionCompleted: false,
    stateSnapshots: [],
    workflowEvidence: [],
    stages: [],
    renderRetries: 0,
    filterScenarioScreenshots: 0,
    workflowPhases: [...enabledPhases],
  };
  if (hierarchyReset) {
    result.stages.push({
      stage: "report_view_reset_before_hierarchy",
      status: hierarchyResetConfirmed ? "completed" : "Unable to Verify",
      detail: hierarchyReset.detail ||
        `Power BI report-wide reset status: ${hierarchyReset.status || "not reported"}.`,
    });
  }
  const waitForStable = () => waitForStableVisuals(page, settleMs, (retry) => {
    result.renderRetries += 1;
    const event = {
      stage: "render_retry",
      status: "retrying",
      attempt: retry.attempt,
      detail: retry.detail,
    };
    result.stages.push(event);
    return event;
  });
  fs.mkdirSync(screenshotDirectory, { recursive: true });
  let sequence = 0;
  const record = async (options) => {
    const requestedRequirements = options.requirements || requirements;
    const hierarchyCapture = /^(drill_down|hierarchy_expansion)-\d+$/.test(options.state);
    const filterCapture = ["filter-1-only", "filter-1-plus-filter-2"].includes(options.state) ||
      /^filter-plan-step-\d+$/.test(options.state);
    const snapshotRequirements = options.state === "final-interaction-state" || hierarchyCapture
      ? requestedRequirements
      : filterCapture
        ? [...new Set([
          ...requestedRequirements.filter((requirement) => requirement !== "rowHeaders"),
          // Filter rendering needs headers even when header comparison was skipped.
          "columnHeaders",
        ])]
        : requestedRequirements.filter((requirement) => requirement !== "rowHeaders");
    const gateAction = hierarchyCapture
      ? "capture_hierarchy_state"
      : filterCapture
        ? "capture_filter_state"
        : "capture_state";
    const gateTarget = hierarchyCapture
      ? "visual_container"
      : filterCapture
        ? "filter"
        : "report_page";
    const capture = () => captureEvidence({
      page,
      captureDom,
      screenshotDirectory,
      relativeDirectory,
      sequence: ++sequence,
      dashboardName,
      pageName: tab.name,
      ...options,
      requirements: snapshotRequirements,
      captureDomBeforeScreenshot: filterCapture,
    });
    const captured = await runWorkflowAction(
      actionGate,
      gateAction,
      gateTarget,
      capture,
      (value) => ({
        dom_snapshot: value.snapshot.dom,
        ...(hierarchyCapture ? {
          columnHeaders: value.snapshot.dom?.columnHeaders || [],
          rowHeaders: value.snapshot.dom?.rowHeaders,
        } : {}),
        ...(filterCapture ? { screenshot: value.snapshot.screenshot } : {}),
      }),
    );
    result.stateSnapshots.push(captured.snapshot);
    result.workflowEvidence.push(captured.evidence);
    return captured;
  };
  const recordStatus = (scenarioName, action, status, detail, selectedFilters = []) => {
    const id = ++sequence;
    result.workflowEvidence.push({
      scenarioId: scenarioId(dashboardName, tab.name, id),
      scenarioName,
      dashboardName,
      pageName: tab.name,
      visualName: "Not identified",
      action,
      selectedFilters,
      screenshotPath: "",
      executionStatus: status,
      detail,
    });
  };
  const recordSkippedPhase = (
    stage,
    action,
    detail = "This optional phase was not selected in Requirement filters.",
  ) => {
    result.stages.push({ stage, status: "skipped", detail });
    recordStatus(stage, action, "skipped", detail);
  };
  const recordUnverifiedPhase = (stage, action, detail) => {
    result.stages.push({ stage, status: "Unable to Verify", detail });
    recordStatus(stage, action, "Unable to Verify", detail);
  };
  const executeOrderedFilterPlan = async (
    plan,
    baselineFilterState,
    randomPlan = null,
  ) => {
    const randomMode = randomPlan !== null;
    const plannedFilterCount = randomMode ? randomPlan.targetCount : plan.length;
    let completedSelections = [];
    const selectedNames = [];
    let screenshotCount = 0;
    let overallStatus = "completed";
    let overallDetail = "";

    const captureFilterOptions = async (filterName = null) => {
      try {
        const stable = await waitForStable();
        if (!stable) {
          return {
            stable: false,
            capture: {
              slicers: [],
              complete: false,
              note: "Dashboard visuals did not finish rendering.",
            },
          };
        }
        const capture = await runWorkflowAction(
          actionGate,
          "read_filter_options",
          "all_filters",
          () => filterName
            ? collectSlicerOptionScrolls(page, { filterNames: [filterName] })
            : collectSlicerOptionScrolls(page),
          (value) => ({ filter_options: value }),
        );
        return { stable: true, capture };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          stable: false,
          capture: {
            slicers: [],
            complete: false,
            note: `Slicer options could not be captured: ${detail}`,
          },
        };
      }
    };
    const changedOutside = (currentState, changedFilterNames) => {
      const changedNames = new Set(changedFilterNames.map(normalize));
      const slicersOnly = (filters) =>
        filters.filter((filter) => filter.filterType === "slicer");
      const baseline = new Map(slicersOnly(baselineFilterState).map((filter) => [
        normalize(filter.filterName),
        filter,
      ]));
      const current = new Map(slicersOnly(currentState).map((filter) => [
        normalize(filter.filterName),
        filter,
      ]));
      const isPlanned = (filter) => filter &&
        [...changedNames].some((name) => matchesPlannedFilterName(filter, name));
      const changedSlicers = new Set();
      for (const [name, baselineFilter] of baseline) {
        const currentFilter = current.get(name);
        if (
          isPlanned(baselineFilter) ||
          isPlanned(currentFilter)
        ) continue;
        if (
          !currentFilter ||
          normalize(currentFilter.selection) !== normalize(baselineFilter.selection)
        ) {
          changedSlicers.add(baselineFilter.filterName);
        }
      }
      for (const [name, currentFilter] of current) {
        if (!baseline.has(name) && !isPlanned(currentFilter)) {
          changedSlicers.add(currentFilter.filterName);
        }
      }
      return [...changedSlicers];
    };
    const resolvePlanStep = async (
      stepNumber,
      eligibleFilters,
      inventoryComplete,
    ) => {
      if (randomMode) {
        const filters = eligibleFilters.map((filter) => ({
          index: filter.index,
          name: filter.name,
          options: filter.eligibleOptions.map((option) => option.text),
        }));
        if (filterScenarioCoordinator) {
          return filterScenarioCoordinator.resolve({
            pageName: tab.name,
            dashboardIndex,
            phase: "filter2",
            filters,
            inventoryComplete,
          });
        }
        if (!eligibleFilters.length) {
          return {
            status: inventoryComplete ? "exhausted" : "unavailable",
            detail: inventoryComplete
              ? "No distinct eligible filter remained in the complete current inventory."
              : "The current filter inventory was incomplete.",
            filters: [],
          };
        }
        const filter = eligibleFilters[Math.floor(Math.random() * eligibleFilters.length)];
        const option = filter.eligibleOptions[
          Math.floor(Math.random() * filter.eligibleOptions.length)
        ];
        return {
          status: "ready",
          detail: "",
          filters: [{ index: filter.index, name: filter.name, value: option.text }],
        };
      }

      const requested = plan[stepNumber - 1];
      const filters = eligibleFilters.map((filter) => ({
        index: filter.index,
        name: filter.name,
        options: filter.eligibleOptions.map((option) => option.text),
      }));
      if (filterScenarioCoordinator) {
        return filterScenarioCoordinator.resolve({
          pageName: tab.name,
          dashboardIndex,
          phase: `plan-step-${stepNumber}`,
          filters,
        });
      }
      const matchingFilters = eligibleFilters.filter(
        (filter) => normalize(filter.name) === normalize(requested.name),
      );
      if (matchingFilters.length === 1) {
        const filter = matchingFilters[0];
        const option = filter.eligibleOptions.find(
          (candidate) => normalize(candidate.text) === normalize(requested.value),
        );
        if (option) {
          return {
            status: "ready",
            detail: "",
            filters: [{ index: filter.index, name: filter.name, value: option.text }],
          };
        }
      }
      return {
        status: "unavailable",
        detail: `Requested filter plan step ${stepNumber} (${requested.name} = ${requested.value}) ` +
          "was not available as one unambiguous selectable value.",
        filters: [],
      };
    };
    const scenarioNameFor = (stepNumber, hasSelection = true) => stepNumber === 1
      ? "Filter 1 only"
      : randomMode && stepNumber === 2
        ? hasSelection ? "Filter 1 plus Filter 2" : "Filter 2"
        : `Filter ${stepNumber} (cumulative)`;
    const markRemainingStepsSkipped = (firstStepNumber, detail) => {
      for (let stepNumber = firstStepNumber;
        stepNumber <= plannedFilterCount;
        stepNumber += 1) {
        const skippedDetail = `Filter ${stepNumber} was not attempted because an earlier cumulative step could not be verified. ${detail}`;
        result.stages.push({
          stage: `filter_${stepNumber}`,
          status: "skipped",
          detail: skippedDetail,
        });
        recordStatus(
          scenarioNameFor(stepNumber, false),
          `Apply cumulative filter plan step ${stepNumber}`,
          "skipped",
          skippedDetail,
          completedSelections,
        );
      }
    };
    const failNextPlanStep = (stepNumber, detail) => {
      if (
        stepNumber <= plannedFilterCount &&
        filterScenarioCoordinator &&
        typeof filterScenarioCoordinator.fail === "function"
      ) {
        filterScenarioCoordinator.fail({
          pageName: tab.name,
          dashboardIndex,
          phase: randomMode ? "filter2" : `plan-step-${stepNumber}`,
          detail,
        });
      }
    };
    const failFilterAttempt = (stepNumber, attemptNumber, phase, detail) => {
      if (
        !filterScenarioCoordinator ||
        typeof filterScenarioCoordinator.fail !== "function" ||
        !Number.isInteger(dashboardIndex)
      ) return;
      filterScenarioCoordinator.fail({
        pageName: tab.name,
        dashboardIndex,
        phase: `filter-${phase}-step-${stepNumber}-attempt-${attemptNumber}`,
        detail,
      });
    };
    const chooseLocalRetryValue = (filter, inventory, attemptedValues) => {
      if (!inventory.stable || inventory.capture.complete !== true) {
        return {
          status: "unavailable",
          detail: inventory.capture.note ||
            `The current options for '${filter.name}' were incomplete.`,
        };
      }
      const matchingFilters = eligibleFilterPlans(
        inventory.capture.slicers,
        [],
        true,
      ).filter((slicer) => normalize(slicer.name) === normalize(filter.name));
      if (matchingFilters.length !== 1) {
        return {
          status: "unavailable",
          detail: `The current options for '${filter.name}' were missing or ambiguous.`,
        };
      }
      const candidateOptions = matchingFilters[0].eligibleOptions.filter(
        (option) => !attemptedValues.has(normalize(option.text)),
      );
      if (!candidateOptions.length) {
        return {
          status: "exhausted",
          detail: `Every available nonblank value for '${filter.name}' was tried without a usable visual result.`,
        };
      }
      const option = candidateOptions[
        Math.floor(Math.random() * candidateOptions.length)
      ];
      return {
        status: "ready",
        filter: {
          index: matchingFilters[0].index,
          name: matchingFilters[0].name,
          value: option.text,
        },
      };
    };
    const applyFilterSelection = async (filter, nextSelections, plannedNames) => {
      const slicerCapture = optionCapture.capture.slicers.find((slicer) =>
        slicer.index === filter.index &&
        normalize(slicer.name) === normalize(filter.name),
      );
      const selectionPreparation = await runWorkflowAction(
        actionGate,
        "clear_slicer_selection",
        "filter",
        (guidance) => prepareSlicerForPlannedValue(
          page,
          filter.index,
          slicerCapture,
          filter.value,
          guidance,
        ),
        async () => ({ slicer_state: await collectFilterDescriptors(page) }),
      );
      const preparationStable = !selectionPreparation.cleared || await waitForStable();
      let selectionAttempt = {
        selected: selectionPreparation.alreadySelected,
        renderReady: !selectionPreparation.cleared,
      };
      if (preparationStable && !selectionPreparation.alreadySelected) {
        selectionAttempt = await runWorkflowAction(
          actionGate,
          "select_filter_value",
          "filter_option",
          async (guidance) => {
            await clickSlicerOption(page, filter.index, filter.value, guidance);
            const matchesSelectedValue = (state) => state.some((item) =>
              matchesPlannedFilterName(item, filter.name) &&
              normalize(item.selection) === normalize(filter.value),
            );
            const readSelectedState = async () => {
              const state = await collectFilterDescriptors(page);
              return { state, selected: matchesSelectedValue(state) };
            };
            const hasExplicitVisualError = (assessment) =>
              assessment.issues.some((issue) => /displays a visual error/i.test(issue));
            let { state, selected } = await readSelectedState();
            let resultAssessment = await inspectFilterDataState(page);
            let renderReady = false;
            if (hasExplicitVisualError(resultAssessment)) {
              for (let attempt = 0; !selected && attempt < 10; attempt += 1) {
                await page.waitForTimeout(100);
                ({ state, selected } = await readSelectedState());
              }
              resultAssessment = await inspectFilterDataState(page);
              if (hasExplicitVisualError(resultAssessment)) {
                renderReady = selected;
              } else {
                renderReady = await waitForStable();
                ({ state, selected } = await readSelectedState());
                resultAssessment = await inspectFilterDataState(page);
              }
            } else {
              renderReady = await waitForStable();
              ({ state, selected } = await readSelectedState());
              resultAssessment = await inspectFilterDataState(page);
              if (hasExplicitVisualError(resultAssessment)) {
                for (let attempt = 0; !selected && attempt < 10; attempt += 1) {
                  await page.waitForTimeout(100);
                  ({ state, selected } = await readSelectedState());
                }
                resultAssessment = await inspectFilterDataState(page);
                if (hasExplicitVisualError(resultAssessment)) {
                  renderReady = selected;
                }
              }
            }
            if (!renderReady) {
              renderReady = await waitForStable();
              ({ state, selected } = await readSelectedState());
              resultAssessment = await inspectFilterDataState(page);
              if (hasExplicitVisualError(resultAssessment)) {
                for (let attempt = 0; !selected && attempt < 50; attempt += 1) {
                  await page.waitForTimeout(100);
                  ({ state, selected } = await readSelectedState());
                }
                resultAssessment = await inspectFilterDataState(page);
                if (selected) {
                  renderReady = true;
                }
              }
            }
            return {
              state,
              selected,
              renderReady,
              filterResultUnusable: !resultAssessment.usable && selected,
            };
          },
          (value) => ({
            selected_filter_value: value.selected
              ? { name: filter.name, value: filter.value }
              : null,
            render_ready: value.renderReady,
            filter_result_unusable: value.filterResultUnusable,
          }),
        );
      }
      const stageStable = preparationStable && (
        selectionAttempt.renderReady === true || await waitForStable()
      );
      const currentState = stageStable ? await collectFilterDescriptors(page) : [];
      const selectionsObserved = stageStable && nextSelections.every((selection) =>
        currentState.some((item) =>
          matchesPlannedFilterName(item, selection.name) &&
          normalize(item.selection) === normalize(selection.value),
        ),
      );
      const changedSlicers = stageStable
        ? changedOutside(currentState, plannedNames)
        : [];
      const otherSlicersUnchanged = stageStable && changedSlicers.length === 0;
      let verificationUnverified = selectionAttempt.workflowActionUnverified === true;
      if (!verificationUnverified && stageStable) {
        const verification = await runWorkflowAction(
          actionGate,
          "verify_filter_selection",
          "filter",
          async () => ({
            selectionsObserved,
            otherSlicersUnchanged,
            renderReady: stageStable,
          }),
          (value) => ({
            selected_filter_value: value.selectionsObserved ? nextSelections : null,
            filter_selection_observed: value.selectionsObserved,
            other_filters_unchanged: value.otherSlicersUnchanged,
            render_ready: value.renderReady,
          }),
        );
        verificationUnverified = verification.workflowActionUnverified === true;
      }
      return {
        stageStable,
        verified: stageStable && selectionsObserved &&
          otherSlicersUnchanged && !verificationUnverified,
        detail:
          `selection preparation: ${selectionPreparation.method}; ` +
          `render settled after preparation: ${preparationStable}; ` +
          `requested selections observed: ${selectionsObserved}; ` +
          `other slicers unchanged: ${otherSlicersUnchanged}; ` +
          (changedSlicers.length ? `changed slicers: ${changedSlicers.join(", ")}.` : ""),
      };
    };

    let optionCapture = randomMode && randomPlan.initialCapture
      ? { stable: true, capture: randomPlan.initialCapture }
      : await captureFilterOptions(randomMode ? null : plan[0].name);
    result.filterOptionCapture = optionCapture.capture;
    result.postFilter1OptionCapture = null;
    for (let stepNumber = 1;
      stepNumber <= plannedFilterCount;
      stepNumber += 1) {
      const requested = randomMode ? null : plan[stepNumber - 1];
      const optionsComplete = optionCapture.stable &&
        optionCapture.capture.complete === true;
      const eligibleFilters = optionsComplete
        ? eligibleFilterPlans(optionCapture.capture.slicers, selectedNames, true)
        : [];
      let coordinatedPlan;
      try {
        coordinatedPlan = randomMode && stepNumber === 1
          ? {
            status: "ready",
            detail: "",
            filters: [randomPlan.initialSelection],
          }
          : await resolvePlanStep(
            stepNumber,
            eligibleFilters,
            optionCapture.capture.complete === true,
          );
      } catch (error) {
        coordinatedPlan = {
          status: "unavailable",
          detail: error instanceof Error ? error.message : String(error),
          filters: [],
        };
      }
      const filter = coordinatedPlan.filters?.length === 1
        ? coordinatedPlan.filters[0]
        : null;
      if (
        randomMode &&
        stepNumber > 1 &&
        coordinatedPlan.status === "exhausted" &&
        optionsComplete
      ) {
        const detail = coordinatedPlan.detail ||
          "No additional distinct common filter remained after the prior cumulative selections.";
        result.stages.push({
          stage: `filter_${stepNumber}`,
          status: "skipped",
          detail,
        });
        recordStatus(
          scenarioNameFor(stepNumber, false),
          `Apply cumulative filter plan step ${stepNumber}`,
          "skipped",
          detail,
          completedSelections,
        );
        markRemainingStepsSkipped(stepNumber + 1, detail);
        break;
      }
      if (!optionsComplete || coordinatedPlan.status !== "ready" || !filter) {
        const detail = !optionCapture.stable
          ? optionCapture.capture.note || "Dashboard visuals did not finish rendering."
          : !optionCapture.capture.complete
            ? optionCapture.capture.note ||
              "The current slicer option inventory was incomplete."
            : coordinatedPlan.detail ||
              (requested
                ? `Requested filter plan step ${stepNumber} could not be coordinated on both dashboards.`
                : `Random filter step ${stepNumber} could not be coordinated on both dashboards.`);
        result.stages.push({
          stage: `filter_${stepNumber}`,
          status: "Unable to Verify",
          ...(requested
            ? { requestedFilter: { name: requested.name, value: requested.value } }
            : {}),
          detail,
        });
        recordStatus(
          scenarioNameFor(stepNumber, Boolean(filter)),
          `Apply cumulative filter plan step ${stepNumber}`,
          "Unable to Verify",
          detail,
          completedSelections,
        );
        overallStatus = "Unable to Verify";
        overallDetail = detail;
        failNextPlanStep(stepNumber + 1, detail);
        markRemainingStepsSkipped(stepNumber + 1, detail);
        break;
      }

      let currentFilter = filter;
      let attemptNumber = 1;
      const attemptedValues = new Set();
      const retryHistory = [];
      let finalStatus = "Unable to Verify";
      let finalDetail = "";
      let finalSelections = completedSelections;
      let finalStageStable = false;
      const scenarioName = scenarioNameFor(stepNumber);
      const stateName = randomMode && stepNumber === 1
        ? "filter-1-only"
        : randomMode && stepNumber === 2
          ? "filter-1-plus-filter-2"
          : `filter-plan-step-${stepNumber}`;
      const action = stepNumber === 1
        ? `Apply ${currentFilter.name}`
        : `Keep prior selections and apply ${currentFilter.name}`;
      while (true) {
        const nextSelections = [
          ...completedSelections,
          { name: currentFilter.name, value: currentFilter.value },
        ];
        const plannedNames = nextSelections.map((selection) => selection.name);
        let waitingPhase = "result";
        try {
          const selection = await applyFilterSelection(
            currentFilter,
            nextSelections,
            plannedNames,
          );
          const selectionDescription = randomMode
            ? `Randomly selected ${currentFilter.name} = ${currentFilter.value}; `
            : `Requested ${requested.name} = ${requested.value}; selected ` +
              `${currentFilter.name} = ${currentFilter.value}; `;
          const selectionDetail = `${selectionDescription}${selection.detail}`;
          const assessment = selection.verified
            ? await inspectFilterDataState(page)
            : { usable: false, issues: ["The filter selection could not be verified."] };

          if (!selection.verified) {
            const detail = `${selectionDetail} Filter data validation was not attempted ` +
              "because the selected state could not be verified.";
            failFilterAttempt(stepNumber, attemptNumber, "result", detail);
            finalStatus = "Unable to Verify";
            finalDetail = detail;
            finalSelections = nextSelections;
            finalStageStable = selection.stageStable;
            await record({
              state: stateName,
              scenario: scenarioName,
              visualName: plannedNames.join(" + "),
              action,
              selectedFilters: nextSelections,
              status: finalStatus,
              detail,
              captureScreenshot: selection.stageStable,
            });
            if (selection.stageStable) {
              screenshotCount += 1;
              result.filterScenarioScreenshots += 1;
            }
            break;
          }

          let compareDifference = false;
          let compareDifferenceDetail = "";
          if (randomMode) {
            attemptedValues.add(normalize(currentFilter.value));
            let resultDecision;
            if (
              filterScenarioCoordinator &&
              typeof filterScenarioCoordinator.resolveFilterResult === "function"
            ) {
              resultDecision = await filterScenarioCoordinator.resolveFilterResult({
                pageName: tab.name,
                dashboardIndex,
                stepNumber,
                attemptNumber,
                filterName: currentFilter.name,
                value: currentFilter.value,
                usable: assessment.usable,
                detail: assessment.issues.join("; "),
              });
            } else if (filterScenarioCoordinator) {
              resultDecision = assessment.usable
                ? { status: "accepted", detail: "" }
                : {
                  status: "unavailable",
                  detail: "The paired coordinator cannot coordinate visual-result validation.",
                };
            } else {
              resultDecision = assessment.usable
                ? { status: "accepted", detail: "" }
                : {
                  status: "retry",
                  detail: assessment.issues.join("; "),
                };
            }
            compareDifference = resultDecision.status === "compare_difference";
            compareDifferenceDetail = resultDecision.detail;

            if (resultDecision.status === "retry") {
              waitingPhase = "retry";
              const retryInventory = await captureFilterOptions(currentFilter.name);
              let retrySelection;
              if (
                filterScenarioCoordinator &&
                typeof filterScenarioCoordinator.resolve === "function"
              ) {
                const retryFilters = eligibleFilterPlans(
                  retryInventory.capture.slicers,
                  [],
                  true,
                )
                  .filter((slicer) =>
                    normalize(slicer.name) === normalize(currentFilter.name),
                  )
                  .map((slicer) => ({
                    index: slicer.index,
                    name: slicer.name,
                    selectedValue: currentFilter.value,
                    options: slicer.eligibleOptions.map((option) => option.text),
                  }));
                const retryPlan = await filterScenarioCoordinator.resolve({
                  pageName: tab.name,
                  dashboardIndex,
                  phase: `filter-retry-step-${stepNumber}-attempt-${attemptNumber}`,
                  filters: retryFilters,
                  inventoryComplete: retryInventory.stable &&
                    retryInventory.capture.complete === true,
                });
                retrySelection = {
                  status: retryPlan.status,
                  detail: retryPlan.detail,
                  filter: retryPlan.filters?.length === 1
                    ? retryPlan.filters[0]
                    : null,
                };
              } else if (filterScenarioCoordinator) {
                retrySelection = {
                  status: "unavailable",
                  detail: "The paired coordinator cannot select an alternate filter value.",
                };
              } else {
                retrySelection = chooseLocalRetryValue(
                  currentFilter,
                  retryInventory,
                  attemptedValues,
                );
              }
              const rejectionDetail = assessment.issues.join("; ") ||
                resultDecision.detail ||
                "The paired dashboards did not both produce usable visual data.";
              retryHistory.push({
                value: currentFilter.value,
                detail: rejectionDetail,
              });
              if (retrySelection.status === "ready" && retrySelection.filter) {
                currentFilter = retrySelection.filter;
                optionCapture = retryInventory;
                attemptNumber += 1;
                continue;
              }
              const attempts = retryHistory
                .map((attempt) => `${attempt.value}: ${attempt.detail}`)
                .join("; ");
              const detail = `${rejectionDetail} ${retrySelection.detail || ""} ` +
                `Tried values: ${attempts || currentFilter.value}.`.trim();
              finalStatus = "Unable to Verify";
              finalDetail = detail;
              finalSelections = nextSelections;
              finalStageStable = selection.stageStable;
              await record({
                state: stateName,
                scenario: scenarioName,
                visualName: plannedNames.join(" + "),
                action,
                selectedFilters: nextSelections,
                status: finalStatus,
                detail,
                captureScreenshot: selection.stageStable,
              });
              if (selection.stageStable) {
                screenshotCount += 1;
                result.filterScenarioScreenshots += 1;
              }
              break;
            }

            if (resultDecision.status !== "accepted" && !compareDifference) {
              const detail = `${selectionDetail} ${assessment.issues.join("; ")} ` +
                `${resultDecision.detail || "The paired visual result could not be verified. " +
                  "No alternate value was selected."}`;
              finalStatus = "Unable to Verify";
              finalDetail = detail.trim();
              finalSelections = nextSelections;
              finalStageStable = selection.stageStable;
              await record({
                state: stateName,
                scenario: scenarioName,
                visualName: plannedNames.join(" + "),
                action,
                selectedFilters: nextSelections,
                status: finalStatus,
                detail: finalDetail,
                captureScreenshot: selection.stageStable,
              });
              if (selection.stageStable) {
                screenshotCount += 1;
                result.filterScenarioScreenshots += 1;
              }
              break;
            }
          } else if (!assessment.usable) {
            const detail = `${selectionDetail} ${assessment.issues.join("; ")} ` +
              "The explicit filter plan was not changed.";
            finalStatus = "Unable to Verify";
            finalDetail = detail;
            finalSelections = nextSelections;
            finalStageStable = selection.stageStable;
            await record({
              state: stateName,
              scenario: scenarioName,
              visualName: plannedNames.join(" + "),
              action,
              selectedFilters: nextSelections,
              status: finalStatus,
              detail,
              captureScreenshot: selection.stageStable,
            });
            if (selection.stageStable) {
              screenshotCount += 1;
              result.filterScenarioScreenshots += 1;
            }
            break;
          }

          const retrySummary = retryHistory.length
            ? ` Retried after unusable values: ${retryHistory
              .map((attempt) => `${attempt.value} (${attempt.detail})`)
              .join("; ")}.`
            : "";
          finalStatus = "completed";
          finalDetail = compareDifference
            ? `${selectionDetail} ${compareDifferenceDetail}${retrySummary}`
            : `${selectionDetail} Data-state validation found no recognized ` +
              `error or empty-table state.${retrySummary}`;
          finalSelections = nextSelections;
          finalStageStable = selection.stageStable;
          await record({
            state: stateName,
            scenario: scenarioName,
            visualName: plannedNames.join(" + "),
            action,
            selectedFilters: nextSelections,
            status: finalStatus,
            detail: finalDetail,
            filterResult: randomMode
              ? {
                status: assessment.usable ? "Pass" : "Fail",
                detail: assessment.issues.join("; "),
              }
              : null,
            captureScreenshot: selection.stageStable,
          });
          if (selection.stageStable) {
            screenshotCount += 1;
            result.filterScenarioScreenshots += 1;
          }
          break;
        } catch (error) {
          let detail = error instanceof Error ? error.message : String(error);
          failFilterAttempt(stepNumber, attemptNumber, waitingPhase, detail);
          let stageStable = false;
          try {
            stageStable = await waitForStable();
            if (stageStable) {
              const nextSelections = [
                ...completedSelections,
                { name: currentFilter.name, value: currentFilter.value },
              ];
              await record({
                state: stateName,
                scenario: scenarioName,
                visualName: nextSelections.map((selection) => selection.name).join(" + "),
                action,
                selectedFilters: nextSelections,
                status: "Unable to Verify",
                detail: `Filter plan step ${stepNumber} failed: ${detail}`,
                captureScreenshot: true,
              });
              screenshotCount += 1;
              result.filterScenarioScreenshots += 1;
              finalSelections = nextSelections;
            }
          } catch (captureError) {
            detail += ` Read-only capture failed: ${
              captureError instanceof Error ? captureError.message : String(captureError)
            }`;
          }
          finalStatus = "Unable to Verify";
          finalDetail = detail;
          finalStageStable = stageStable;
          if (!stageStable) {
            recordStatus(scenarioName, action, "Unable to Verify", detail, completedSelections);
          }
          break;
        }
      }

      if (randomMode && plannedFilterCount === 1) {
        const filterOneWasCaptured = finalStageStable && finalSelections.length === 1;
        const detail = finalStatus === "completed"
          ? "Filter 2 was skipped because the random target contains one cumulative filter; Filter 1 was captured."
          : filterOneWasCaptured
            ? "Filter 2 was not attempted because the random target contains one cumulative filter; Filter 1 was captured but could not be verified."
            : "Filter 2 was not attempted because the random target contains one cumulative filter; Filter 1 was not captured.";
        result.stages.push({
          stage: "filter_2",
          status: "skipped",
          detail,
        });
        recordStatus(
          "Filter 2",
          "Add the next cumulative filter value",
          "skipped",
          detail,
          [{ name: "Not Available", value: "Not Available" }],
        );
      }
      result.stages.push({
        stage: `filter_${stepNumber}`,
        status: finalStatus,
        screenshotCount: finalStageStable ? 1 : 0,
        filter: { name: currentFilter.name, value: currentFilter.value },
        detail: finalDetail,
      });
      if (finalStatus !== "completed") {
        overallStatus = "Unable to Verify";
        overallDetail = finalDetail;
        failNextPlanStep(stepNumber + 1, finalDetail);
        markRemainingStepsSkipped(stepNumber + 1, finalDetail);
        break;
      }
      completedSelections = finalSelections;
      selectedNames.push(currentFilter.name);
      if (stepNumber < plannedFilterCount) {
        optionCapture = await captureFilterOptions(
          randomMode ? null : plan[stepNumber].name,
        );
        if (!randomMode || stepNumber === 1) {
          result.postFilter1OptionCapture = optionCapture.capture;
        }
      }
    }

    result.stages.push({
      stage: "cumulative_filter_scenarios",
      status: overallStatus,
      screenshotCount,
      plannedFilterCount,
      completedFilterCount: completedSelections.length,
      ...(randomMode ? {
        selectionMode: "random",
        eligibleFilterCount: randomPlan.eligibleFilterCount,
      } : { selectionMode: "ordered" }),
      filters: completedSelections,
      ...(overallDetail ? { detail: overallDetail } : {}),
    });
  };

  const initialStable = await waitForStable();
  const initialFilterState = initialStable
    ? await collectFilterDescriptors(page)
    : [];
  const initialCaptureStatus = initialStable ? "completed" : "Unable to Verify";
  result.stages.push({
    stage: "capture_initial_state",
    status: initialCaptureStatus,
    stable: initialStable,
  });
  await record({
    state: "initial",
    scenario: "Initial dashboard state",
    visualName: "All visible visuals",
    action: "Record the starting state without changing slicers",
    selectedFilters: selectedFilterEvidence(initialFilterState),
    status: initialCaptureStatus,
    detail: initialStable
      ? "Starting slicer selections were preserved; no slicer was cleared before capture. Its duplicate workflow screenshot was skipped."
      : "Dashboard visuals did not finish rendering; the starting state and interactions were not captured.",
  });
  if (!initialStable) {
    const renderFailure = "Dashboard visuals did not finish rendering; later interactions were skipped.";
    const phases = [
      ["drillDown", "drill_down", "Run drill-down steps"],
      ["hierarchyExpansion", "hierarchy_expansion", "Expand hierarchy levels"],
      ["filterScenarios", "cumulative_filter_scenarios", "Run filter scenarios"],
    ];
    for (const [phase, stage, action] of phases) {
      if (enabledPhases.has(phase)) recordUnverifiedPhase(stage, action, renderFailure);
      else recordSkippedPhase(stage, action);
    }
    result.stages.push({
      stage: "capture_final_state",
      status: "Unable to Verify",
      stable: false,
      clearSelectionClicks: 0,
      detail: renderFailure,
    });
    await record({
      state: "final-interaction-state",
      scenario: "Final interaction state",
      visualName: "All visible visuals",
      action: "Record final state without further interaction",
      selectedFilters: [],
      status: "Unable to Verify",
      detail: `${renderFailure} Its duplicate workflow screenshot was skipped.`,
      captureScreenshot: false,
    });
    result.status = "incomplete";
    return result;
  }

  const runHierarchy = async (kind, {
    visualIndex = null,
    visualTarget = null,
    requireReset = false,
  } = {}) => {
    const stage = kind === "expand" ? "hierarchy_expansion" : "drill_down";
    if (!hierarchyResetConfirmed) {
      const detail = [
        `Report-wide reset was not confirmed (${hierarchyReset.status || "status unavailable"}).`,
        hierarchyReset.detail,
        "Hierarchy actions and row-header captures were skipped to avoid using a changed report view.",
      ].filter(Boolean).join(" ");
      result.stages.push({
        stage,
        status: "Unable to Verify",
        successfulSteps: 0,
        stopReason: "report_reset_not_confirmed",
        detail,
      });
      recordStatus(
        `${stage} row headers`,
        "Capture hierarchy row headers after report-wide reset",
        "Unable to Verify",
        detail,
      );
      return {
        visualIndex,
        visualTarget,
        successfulSteps: 0,
        status: "Unable to Verify",
      };
    }
    if (!requireReset && !nestedWorkflowFailure.occurred) {
      const preflight = await resolveHierarchyTarget(page, visualTarget);
      if (preflight.status !== "resolved") {
        const detail = [
          preflight.detail || "No supported hierarchy visual was found.",
          "No hierarchy action was attempted; independent workflow phases may continue.",
        ].join(" ");
        result.stages.push({
          stage: `${stage}_reset`,
          status: "skipped",
          successfulSteps: 0,
          stopReason: "no_hierarchy_target",
          detail,
        });
        recordStatus(
          `${stage} visual reset`,
          "Use Drill up until the visual returns to its top hierarchy level",
          "skipped",
          detail,
        );
        result.stages.push({
          stage,
          status: "skipped",
          successfulSteps: 0,
          stopReason: "no_hierarchy_target",
          detail,
        });
        return {
          visualIndex,
          visualTarget,
          successfulSteps: 0,
          status: "skipped",
        };
      }
      visualIndex = preflight.state.index;
      visualTarget = preflight.target;
    }
    let reset;
    try {
      reset = await runWorkflowAction(
        actionGate,
        "reset_hierarchy",
        "visual_container",
        (guidance) =>
          resetHierarchyToTop(
            page,
            settleMs,
            visualTarget,
            requireReset,
            waitForStable,
            guidance,
            preparedHierarchyVisuals,
          ),
        (value) => ({ visual_state_verified: value.status === "completed" }),
      );
    } catch (error) {
      reset = {
        status: "failed",
        successfulSteps: 0,
        visualIndex,
        visualTarget,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    visualIndex = reset.visualIndex;
    visualTarget = reset.visualTarget || visualTarget;
    result.stages.push({
      stage: `${stage}_reset`,
      status: reset.status,
      successfulSteps: reset.successfulSteps,
      detail: reset.detail,
    });
    recordStatus(
      `${stage} visual reset`,
      "Use Drill up until the visual returns to its top hierarchy level",
      reset.status,
      reset.detail,
    );
    if (reset.status !== "completed") {
      nestedWorkflowFailure.occurred = true;
      nestedWorkflowFailure.detail = reset.detail ||
        "The visual hierarchy reset could not be verified; further mutations were stopped.";
      result.stages.push({
        stage,
        status: reset.status,
        successfulSteps: 0,
        stopReason: "reset_not_confirmed",
      });
      return {
        visualIndex,
        visualTarget,
        successfulSteps: 0,
        status: reset.status,
      };
    }
    if (kind === "expand" && drillResult?.status === "unverified_action") {
      nestedWorkflowFailure.occurred = false;
      nestedWorkflowFailure.detail = "";
    }
    const stableAtStart = await waitForStable();
    if (!stableAtStart) {
      const detail = "Visuals did not settle before the hierarchy action.";
      result.stages.push({ stage, status: "Unable to Verify", detail });
      recordStatus(stage, "Wait for visuals", "Unable to Verify", detail);
      return {
        visualIndex,
        visualTarget,
        successfulSteps: 0,
        status: "Unable to Verify",
      };
    }
    let successfulSteps = 0;
    let headerCaptureFailures = 0;
    let stopReason = null;
    let terminalDetail = "";
    let lastConfirmedExpansion = null;
    let finalExpansionCaptureComplete = false;
    for (let level = 1; ; level += 1) {
      const before = await visualStates(page);
      const task = kind === "expand"
        ? "On one visible visual with a hierarchy, activate a value cell if required and click " +
          "'Expand all down one level in the hierarchy' exactly once. Do not repeat the action in this call. " +
          "If no such enabled control exists, make no changes."
        : "On one visible visual with a hierarchy, activate a value cell if required and click " +
          "'Go to the next level in the hierarchy' exactly once. Do not repeat the action in this call. " +
          "If no such enabled control exists, make no changes.";
      let actionResponse = "";
      let actionResult;
      try {
        const workflowAction = kind === "expand" ? "expand_hierarchy" : "drill_down";
        if (kind === "nextLevel" && successfulSteps > 0 && visualTarget) {
          preparedHierarchyVisuals.delete(hierarchySelectionKey(visualTarget));
        }
        actionResult = await runWorkflowAction(
          actionGate,
          workflowAction,
          "visual_container",
          async (guidance) => {
            let action = await performHierarchyAction(
              page,
              kind,
              settleMs,
              visualTarget,
              waitForStable,
              guidance,
              true,
              preparedHierarchyVisuals,
              successfulSteps > 0,
              successfulSteps > 0 ? "last" : null,
            );
            let stable = await waitForStable();
            let after = await visualStates(page);
            let changed = changedVisual(
              action.beforeState ? [action.beforeState] : before,
              after,
              action.target?.identityKey,
            );
            if (
              kind === "nextLevel" &&
              successfulSteps > 0 &&
              stable &&
              action.response &&
              !changed
            ) {
              const branchCount = await page
                .locator("[role='rowheader']")
                .filter({ visible: true })
                .count();
              if (branchCount > 1) {
                const alternate = await performHierarchyAction(
                  page,
                  kind,
                  settleMs,
                  action.target || visualTarget,
                  waitForStable,
                  guidance,
                  true,
                  preparedHierarchyVisuals,
                  false,
                  "first",
                );
                stable = await waitForStable();
                after = await visualStates(page);
                changed = changedVisual(
                  action.beforeState ? [action.beforeState] : before,
                  after,
                  alternate.target?.identityKey ||
                    action.target?.identityKey,
                );
                if (alternate.response || alternate.unstable || alternate.controlUnavailable) {
                  action = alternate;
                }
              }
            }
            return {
              action,
              stable,
              changed,
            };
          },
          (value) => ({
            visual_state_verified: value.stable &&
              !value.action.unstable &&
              (Boolean(value.changed) || !value.action.response),
            render_ready: value.stable,
          }),
        );
        actionResponse = actionResult.action.response;
        visualIndex = actionResult.action.visualIndex;
        visualTarget = actionResult.action.target || visualTarget;
        if (
          actionResult.workflowActionUnverified ||
          (actionResult.stable &&
            (actionResult.action.unstable ||
              (actionResponse && !actionResult.changed)))
        ) {
          const detail = actionResult.workflowActionDetail ||
            actionResult.action.detail ||
            "The hierarchy action did not produce a verified visual state change; further state-changing actions were stopped.";
          result.stages.push({
            stage,
            level,
            status: "Unable to Verify",
            detail,
          });
          recordStatus(`${stage} level ${level}`, task, "Unable to Verify", detail);
          nestedWorkflowFailure.occurred = true;
          nestedWorkflowFailure.detail = detail;
          stopReason = "unverified_action";
          break;
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        nestedWorkflowFailure.occurred = true;
        nestedWorkflowFailure.detail = detail;
        result.stages.push({
          stage,
          level,
          status: "failed",
          detail,
        });
        recordStatus(`${stage} level ${level}`, task, "failed", detail);
        stopReason = "action_failed";
        break;
      }
      if (!actionResponse) {
        const reachedTerminalControl = actionResult.action.controlTerminal === true;
        const reachedLowestLevel = reachedTerminalControl &&
          (kind === "nextLevel" || (kind === "expand" && successfulSteps > 0));
        const noInitialActionAvailable = successfulSteps === 0 &&
          reachedTerminalControl &&
          !reachedLowestLevel;
        const detail = reachedTerminalControl
          ? actionResult.action.detail
          : successfulSteps > 0
            ? actionResult.action.detail ||
              "No explicit lowest-level signal was available; hierarchy completion could not be verified."
            : "No supported hierarchy control or value cell was available.";
        result.stages.push({
          stage,
          level,
          status: reachedLowestLevel
            ? "completed"
            : successfulSteps > 0
              ? "Unable to Verify"
              : "unsupported",
          detail,
        });
        if (reachedLowestLevel) {
          stopReason = "no_more_levels";
          terminalDetail = detail;
        } else if (noInitialActionAvailable) {
          recordStatus(`${stage} level ${level}`, task, "unsupported", detail);
          stopReason = "no_supported_control";
        } else if (successfulSteps > 0) {
          recordStatus(`${stage} level ${level}`, task, "Unable to Verify", detail);
          nestedWorkflowFailure.occurred = true;
          nestedWorkflowFailure.detail = detail;
          stopReason = "unverified_action";
        } else {
          recordStatus(`${stage} level ${level}`, task, "unsupported", detail);
          stopReason = "no_supported_control";
        }
        break;
      }
      const stable = actionResult.stable;
      const changed = actionResult.changed;
      if (!stable || !changed) {
        const detail = stable
          ? "No visual state change confirmed; no further level was captured."
          : "Visuals did not settle.";
        result.stages.push({
          stage,
          level,
          status: "Unable to Verify",
          detail,
        });
        recordStatus(`${stage} level ${level}`, task, "Unable to Verify", detail);
        if (stable) {
          nestedWorkflowFailure.occurred = true;
          nestedWorkflowFailure.detail = detail;
          stopReason = "unverified_action";
        } else {
          stopReason = "render_timeout";
        }
        break;
      }
      successfulSteps += 1;
      const visualName = changed.title || changed.identity || changed.id ||
        "Identified hierarchy visual";
      if (kind === "expand") {
        lastConfirmedExpansion = { level, visualName };
        result.stages.push({ stage, level, status: "completed" });
        continue;
      }
      const capture = await record({
        state: `${stage}-${level}`,
        scenario: `${stage === "drill_down" ? "Drill-down" : "Hierarchy expansion"} level ${level}`,
        visualName,
        action: kind === "expand"
          ? "Expand all down one level in the hierarchy"
          : "Go to the next level in the hierarchy",
        selectedFilters: [],
        status: "completed",
        detail: `${kind === "expand" ? "Captured hierarchy expansion" : "Captured drill-down"} ` +
          `level ${level}. ${actionResponse.slice(0, 1000)}`,
        requirements: ["columnHeaders", "rowHeaders"],
      });
      const columnHeaders = Array.isArray(capture.snapshot.dom?.columnHeaders)
        ? capture.snapshot.dom.columnHeaders
        : [];
      const rowHeaders = Array.isArray(capture.snapshot.dom?.rowHeaders)
        ? capture.snapshot.dom.rowHeaders
        : null;
      const headersComplete = columnHeaders.length > 0 && rowHeaders !== null;
      const headerDetail =
        `Captured ${columnHeaders.length} column-level headers and ` +
        `${rowHeaders?.length ?? 0} row-level headers after visuals settled.`;
      capture.evidence.executionStatus = headersComplete ? "completed" : "Unable to Verify";
      capture.evidence.detail = `${capture.evidence.detail} ${headerDetail}`;
      if (!headersComplete) headerCaptureFailures += 1;
      result.stages.push({
        stage,
        level,
        status: headersComplete ? "completed" : "Unable to Verify",
        columnHeaderCount: columnHeaders.length,
        rowHeaderCount: rowHeaders?.length ?? null,
      });
    }
    if (
      kind === "expand" &&
      lastConfirmedExpansion &&
      stopReason === "no_more_levels"
    ) {
      const stableAtFinalLevel = await waitForStable();
      if (!stableAtFinalLevel) {
        const detail =
          `The final confirmed hierarchy expansion at level ` +
          `${lastConfirmedExpansion.level} did not settle for capture.`;
        headerCaptureFailures += 1;
        result.stages.push({
          stage: `${stage}_final_capture`,
          level: lastConfirmedExpansion.level,
          status: "Unable to Verify",
          detail,
        });
        recordStatus(
          `${stage} final level`,
          "Capture only the final expanded hierarchy state",
          "Unable to Verify",
          detail,
        );
      } else {
        const capture = await record({
          state: `${stage}-${lastConfirmedExpansion.level}`,
          scenario: `Hierarchy expansion final level ${lastConfirmedExpansion.level}`,
          visualName: lastConfirmedExpansion.visualName,
          action: "Capture the final confirmed expanded hierarchy level",
          selectedFilters: [],
          status: "completed",
          detail:
            `Captured only the final confirmed hierarchy expansion at level ` +
            `${lastConfirmedExpansion.level}. ${terminalDetail}`,
          requirements: ["columnHeaders", "rowHeaders"],
        });
        capture.snapshot.visualName = lastConfirmedExpansion.visualName;
        const columnHeaders = Array.isArray(capture.snapshot.dom?.columnHeaders)
          ? capture.snapshot.dom.columnHeaders
          : [];
        const rowHeaders = Array.isArray(capture.snapshot.dom?.rowHeaders)
          ? capture.snapshot.dom.rowHeaders
          : null;
        const headersComplete = columnHeaders.length > 0 && rowHeaders !== null;
        const headerDetail =
          `Captured ${columnHeaders.length} column-level headers and ` +
          `${rowHeaders?.length ?? 0} row-level headers after visuals settled.`;
        capture.evidence.executionStatus = headersComplete
          ? "completed"
          : "Unable to Verify";
        capture.evidence.detail = `${capture.evidence.detail} ${headerDetail}`;
        if (headersComplete) {
          finalExpansionCaptureComplete = true;
        } else {
          headerCaptureFailures += 1;
        }
        const dataExport = headersComplete
          ? await runWorkflowAction(
            actionGate,
            "export_hierarchy_data",
            "visual_container",
            (guidance) => exportHierarchyData({
              page,
              visualTarget,
              finalLevel: lastConfirmedExpansion.level,
              screenshotDirectory,
              relativeDirectory,
              guidance,
            }),
            (value) => ({
              export_status: value.status,
              requested_format: value.format,
              final_level: value.finalLevel,
              file_path: value.relativePath || "Not captured",
            }),
          )
          : hierarchyExportResult(
            lastConfirmedExpansion.level,
            "skipped",
            "The current-layout export was skipped because final-level column or row-header evidence was incomplete.",
          );
        capture.snapshot.dataExport = dataExport;
        capture.evidence.dataExport = dataExport;
        const exportStageStatus = dataExport.status === "exported"
          ? "completed"
          : "Unable to Verify";
        result.stages.push({
          stage: `${stage}_final_data_export`,
          level: lastConfirmedExpansion.level,
          status: exportStageStatus,
          detail: dataExport.detail,
        });
        recordStatus(
          "Final hierarchy data export",
          "Export the terminal hierarchy using Data with current layout",
          exportStageStatus,
          dataExport.detail,
        );
        result.stages.push({
          stage: `${stage}_final_capture`,
          level: lastConfirmedExpansion.level,
          status: headersComplete ? "completed" : "Unable to Verify",
          columnHeaderCount: columnHeaders.length,
          rowHeaderCount: rowHeaders?.length ?? null,
        });
      }
    }
    if (successfulSteps) {
      const completed = stopReason === "no_more_levels" &&
        (kind !== "expand" || finalExpansionCaptureComplete);
      result.stages.push({
        stage,
        status: completed
          ? "completed"
          : stopReason === "unverified_action" ||
              (kind === "expand" && stopReason === "no_more_levels")
            ? "Unable to Verify"
            : "incomplete",
        successfulSteps,
        headerCaptureFailures,
        stopReason,
      });
    }
    return { visualIndex, visualTarget, successfulSteps, status: stopReason };
  };

  let hierarchyVisualIndex = null;
  let hierarchyVisualTarget = null;
  let drillResult = null;
  if (enabledPhases.has("drillDown")) {
    drillResult = await runHierarchy("nextLevel");
    hierarchyVisualIndex = drillResult.visualIndex;
    hierarchyVisualTarget = drillResult.visualTarget;
  } else {
    recordSkippedPhase("drill_down", "Run drill-down steps");
  }
  const canRecoverAfterUnverifiedDrillDown =
    nestedWorkflowFailure.occurred &&
    drillResult?.status === "unverified_action" &&
    enabledPhases.has("hierarchyExpansion");
  if (canRecoverAfterUnverifiedDrillDown) {
    await runHierarchy("expand", {
      visualIndex: hierarchyVisualIndex,
      visualTarget: hierarchyVisualTarget,
      requireReset: drillResult.successfulSteps > 0,
    });
  } else if (nestedWorkflowFailure.occurred) {
    recordSkippedPhase(
      "hierarchy_expansion",
      "Expand hierarchy levels",
      `Skipped after a nested workflow action could not be verified or failed: ${nestedWorkflowFailure.detail} Only the final read-only capture was allowed.`,
    );
  } else if (enabledPhases.has("hierarchyExpansion")) {
    await runHierarchy("expand", {
      visualIndex: hierarchyVisualIndex,
      visualTarget: hierarchyVisualTarget,
      requireReset: drillResult?.successfulSteps > 0,
    });
  } else {
    recordSkippedPhase("hierarchy_expansion", "Expand hierarchy levels");
  }

  if (enabledPhases.has("filterScenarios") && !nestedWorkflowFailure.occurred) {
    if (Array.isArray(filterPlan) && filterPlan.length) {
      await executeOrderedFilterPlan(filterPlan, initialFilterState);
    } else {
  const optionsReady = await waitForStable();
  const optionCapture = optionsReady
    ? await runWorkflowAction(
      actionGate,
      "read_filter_options",
      "all_filters",
      () => collectSlicerOptionScrolls(page),
      (value) => ({ filter_options: value }),
    )
    : { slicers: [], complete: false, note: "Dashboard visuals did not finish rendering." };
  result.filterOptionCapture = optionCapture;
  result.postFilter1OptionCapture = null;
  const optionsStable = optionsReady && await waitForStable();
  const baselineFilterState = initialFilterState;
  const changedOutside = (currentState, changedFilterNames) => {
    const changed = new Set(changedFilterNames.map(normalize));
    const slicersOnly = (filters) =>
      filters.filter((filter) => filter.filterType === "slicer");
    const baseline = new Map(slicersOnly(baselineFilterState).map((filter) => [
      normalize(filter.filterName),
      normalize(filter.selection),
    ]));
    const current = new Map(slicersOnly(currentState).map((filter) => [
      normalize(filter.filterName),
      normalize(filter.selection),
    ]));
    const changedNames = new Set();
    for (const [name, selection] of baseline) {
      if (!changed.has(name) && current.get(name) !== selection) changedNames.add(name);
    }
    for (const [name, selection] of current) {
      if (!changed.has(name) && baseline.get(name) !== selection) changedNames.add(name);
    }
    return [...changedNames];
  };
  const eligibleFilters = optionsStable
    ? eligibleFilterPlans(optionCapture.slicers)
    : [];
  const localRandomSelection = eligibleFilters.length
    ? (() => {
      const filter = eligibleFilters[Math.floor(Math.random() * eligibleFilters.length)];
      const option = filter.eligibleOptions[
        Math.floor(Math.random() * filter.eligibleOptions.length)
      ];
      return { index: filter.index, name: filter.name, value: option.text };
    })()
    : null;
  const filterScenarioPlan = Array.isArray(filterPlan) && filterPlan.length
    ? null
    : filterScenarioCoordinator
      ? await filterScenarioCoordinator.resolve({
        pageName: tab.name,
        dashboardIndex,
        filters: eligibleFilters.map((filter) => ({
          index: filter.index,
          name: filter.name,
          options: filter.eligibleOptions.map((option) => option.text),
        })),
        inventoryComplete: optionCapture.complete === true,
      })
      : localRandomSelection
        ? {
          status: "ready",
          detail: "",
          filters: [localRandomSelection],
          eligibleFilterCount: eligibleFilters.length,
          targetCount: getDefaultRandomFilterCount(eligibleFilters.length),
        }
        : {
          status: "unsupported",
          detail: "No eligible checkbox, dropdown, or radio filter with selectable options was discovered.",
          filters: [],
          eligibleFilterCount: 0,
          targetCount: 0,
        };
  if (!optionsStable) {
    if (filterScenarioCoordinator) {
      await filterScenarioCoordinator.resolve({
        pageName: tab.name,
        dashboardIndex,
        phase: "filter2",
        filters: [],
        inventoryComplete: optionCapture.complete === true,
      });
    }
    const detail = "Dashboard visuals did not finish rendering; slicer options were not changed.";
    result.stages.push({
      stage: "cumulative_filter_scenarios",
      status: "Unable to Verify",
      screenshotCount: result.filterScenarioScreenshots,
      detail,
    });
    const firstName = optionCapture.slicers?.[0]?.name || "Not Available";
    const secondName = optionCapture.slicers?.[1]?.name || "Not Available";
    recordStatus(
      "Filter 1 only",
      "Apply the first filter value",
      "Unable to Verify",
      detail,
      [{ name: firstName, value: "Not Available" }],
    );
    recordStatus(
      "Filter 2",
      "Add a second cumulative filter value",
      "Unable to Verify",
      detail,
      [{ name: secondName, value: "Not Available" }],
    );
  } else if (
    filterScenarioPlan.status !== "ready" &&
    filterScenarioPlan.status !== "unsupported"
  ) {
    const detail = `${filterScenarioPlan.detail} No filter changes were applied.`;
    const firstName = eligibleFilters[0]?.name || "Not Available";
    const secondName = eligibleFilters[1]?.name || "Not Available";
    result.stages.push({
      stage: "cumulative_filter_scenarios",
      status: "Unable to Verify",
      screenshotCount: result.filterScenarioScreenshots,
      detail,
    });
    result.stages.push({
      stage: "filter_1",
      status: "Unable to Verify",
      detail,
    });
    result.stages.push({
      stage: "filter_2",
      status: "skipped",
      detail: "Filter 2 was skipped because matching Filter 1 selections were unavailable.",
    });
    recordStatus(
      "Filter 1 only",
      "Apply the same filter value on both dashboards",
      "Unable to Verify",
      detail,
      [{ name: firstName, value: "Not Available" }],
    );
    recordStatus(
      "Filter 2",
      "Add the same cumulative filter value on both dashboards",
      "skipped",
      "Filter 2 was skipped because matching Filter 1 selections were unavailable.",
      [{ name: secondName, value: "Not Available" }],
    );
  } else if (eligibleFilters.length === 0) {
    const discovered = (optionCapture.slicers || []).map((slicer) => {
      const state = slicer.complete
        ? "complete"
        : slicer.error || "options incomplete";
      return `${slicer.name} (${slicer.selectionControl || "unsupported"}; ` +
        `${(slicer.options || []).length} options; ${state})`;
    }).join("; ");
    const detail = "No eligible checkbox, dropdown, or radio filter with selectable options was discovered." +
      (discovered ? ` Discovered: ${discovered}.` : "");
    result.stages.push({
      stage: "cumulative_filter_scenarios",
      status: "unsupported",
      detail,
      discoveredFilterCount: eligibleFilters.length,
    });
    result.stages.push({
      stage: "filter_1",
      status: "unsupported",
      detail,
    });
    result.stages.push({
      stage: "filter_2",
      status: "skipped",
      detail: "Filter 2 was skipped because no eligible Filter 1 was available.",
    });
    recordStatus(
      "Filter 1 only",
      "Select one valid filter value",
      "unsupported",
      detail,
      [{ name: "Not Available", value: "Not Available" }],
    );
    recordStatus(
      "Filter 2",
      "Add a second cumulative filter value",
      "skipped",
      "Filter 2 was skipped because no eligible Filter 1 was available.",
      [{ name: "Not Available", value: "Not Available" }],
    );
  } else if (filterScenarioPlan.status === "unsupported") {
    const detail = `${filterScenarioPlan.detail} No filter changes were applied.`;
    result.stages.push({
      stage: "cumulative_filter_scenarios",
      status: "unsupported",
      screenshotCount: result.filterScenarioScreenshots,
      discoveredFilterCount: eligibleFilters.length,
      detail,
    });
    result.stages.push({
      stage: "filter_1",
      status: "unsupported",
      detail,
    });
    result.stages.push({
      stage: "filter_2",
      status: "skipped",
      detail: "Filter 2 was skipped because no shared eligible Filter 1 was available.",
    });
    recordStatus(
      "Filter 1 only",
      "Apply the first shared random filter",
      "unsupported",
      detail,
      [{ name: "Not Available", value: "Not Available" }],
    );
    recordStatus(
      "Filter 2",
      "Add a second cumulative filter value",
      "skipped",
      "Filter 2 was skipped because no shared eligible Filter 1 was available.",
      [{ name: "Not Available", value: "Not Available" }],
    );
  } else {
    const initialSelection = filterScenarioPlan.filters?.[0];
    const targetCount = filterScenarioPlan.targetCount;
    if (!initialSelection || !Number.isInteger(targetCount) || targetCount < 1) {
      const detail =
        "The random cumulative filter plan did not include a valid first selection and target count.";
      result.stages.push({
        stage: "cumulative_filter_scenarios",
        status: "Unable to Verify",
        screenshotCount: result.filterScenarioScreenshots,
        detail,
      });
      result.stages.push({
        stage: "filter_1",
        status: "Unable to Verify",
        detail,
      });
      recordStatus(
        "Filter 1 only",
        "Apply the first shared random filter",
        "Unable to Verify",
        detail,
        [{ name: "Not Available", value: "Not Available" }],
      );
    } else {
      await executeOrderedFilterPlan(
        [initialSelection],
        initialFilterState,
        {
          targetCount,
          eligibleFilterCount: filterScenarioPlan.eligibleFilterCount,
          initialSelection,
          initialCapture: optionCapture,
        },
      );
    }
  }
  }
  } else if (!enabledPhases.has("filterScenarios")) {
    recordSkippedPhase(
      "cumulative_filter_scenarios",
      "Run filter scenarios",
    );
  } else {
    notifyFilterCoordinatorFailure(
      `Dashboard workflow stopped before filter planning: ${nestedWorkflowFailure.detail}`,
    );
    recordSkippedPhase(
      "cumulative_filter_scenarios",
      "Run filter scenarios",
      `Skipped after a nested workflow action could not be verified or failed: ${nestedWorkflowFailure.detail} Only the final read-only capture was allowed.`,
    );
  }

  const finalStable = await waitForStable();
  const finalFilterState = finalStable
    ? await collectFilterDescriptors(page)
    : [];
  const finalCaptureStatus = finalStable ? "completed" : "Unable to Verify";
  result.stages.push({
    stage: "capture_final_state",
    status: finalCaptureStatus,
    stable: finalStable,
  });
  await record({
    state: "final-interaction-state",
    scenario: "Final interaction state",
    visualName: "All visible visuals",
    action: "Record the final state without changing slicers",
    selectedFilters: selectedFilterEvidence(finalFilterState),
    status: finalCaptureStatus,
    detail: finalStable
    ? "Final slicer selections were preserved without clearing or resetting other slicers."
      : "Dashboard visuals did not finish rendering; the final state was not captured.",
    captureScreenshot: false,
  });
  result.status = result.stages.every((stage) =>
    stage.status === "completed" || stage.status === "skipped" ||
    stage.status === "recovered" || stage.verified === true,
  )
    ? "completed"
    : "incomplete";
  result.executionCompleted = finalStable && result.stages.every((stage) =>
    stage.status === "completed" || stage.status === "skipped" ||
    stage.status === "recovered" || stage.status === "unsupported" ||
    stage.status === "Unable to Verify" || stage.verified === true,
  );
  return result;
}

export async function executeInteractiveWorkflow(options) {
  return executeInteractiveWorkflowInternal(options);
}
