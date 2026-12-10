import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import {
  clearAvailableSlicerSelections,
  executeInteractiveWorkflow,
  isExplicitNoDataMessage,
  waitForReportRender,
} from "../scenario_workflow.mjs";
import { createFilterScenarioCoordinator } from "../filter_scenario_coordinator.mjs";
import {
  createScenarioWatchdog,
  validateDomSnapshot,
} from "../scenario_watchdog.mjs";

test("recognizes explicit empty states without matching informational no-data notices", () => {
  assert.equal(
    isExplicitNoDataMessage(
      "Active Dashboard Alerts: No data issues to report at this time.",
    ),
    false,
  );
  assert.equal(
    isExplicitNoDataMessage("No data||issues to report at this time."),
    false,
  );
  assert.equal(isExplicitNoDataMessage("No data"), true);
  assert.equal(isExplicitNoDataMessage("No data available"), true);
  assert.equal(isExplicitNoDataMessage("No data is available for this period"), true);
  assert.equal(isExplicitNoDataMessage("There are no rows."), true);
});

const fixture = `
  <style>.slicerContainer input[type="radio"] { position: absolute; width: 0; height: 0; }</style>
  <div class="visualContainer">
    <div class="slicerContainer">
      <div class="slicerTitle">Facility</div>
      <button class="clear-slicer" aria-label="Clear selections"></button>
      <button aria-haspopup="listbox" aria-expanded="false">All</button>
      <div role="listbox" style="display:none;max-height:80px;overflow-y:auto">
        <div role="option" aria-selected="false">Grand Rapids</div>
        <div role="option" aria-selected="false">Sioux Falls</div>
      </div>
    </div>
  </div>
  <div class="visualContainer">
    <div class="slicerContainer">
      <div class="slicerTitle">Time Selection</div>
      <button class="clear-slicer" aria-label="Clear selections"></button>
      <label><input type="radio" name="time" value="Fiscal Week" checked>Fiscal Week</label>
      <label><input type="radio" name="time" value="Fiscal Period">Fiscal Period</label>
    </div>
  </div>
  <div class="visualContainer" id="hierarchy">
    <div id="level">Top</div>
    <div role="columnheader" id="column-header">Category level 1</div>
    <div role="rowheader" id="row-header">Row level 0</div>
    <button id="drill-up" aria-label="Drill up">Drill up</button>
    <button id="drill" aria-label="Go to the next level in the hierarchy">
      Go to the next level in the hierarchy
    </button>
    <button id="expand" aria-label="Expand all down one level in the hierarchy">
      Expand all down one level in the hierarchy
    </button>
  </div>
  <div class="visualContainer">
    <div class="slicerContainer">
      <div class="slicerTitle">Unsupported Range</div>
      <button class="clear-slicer" aria-label="Clear selections"></button>
      <input type="range" min="0" max="100">
    </div>
  </div>
  <script>
    window.clearClicks = 0;
    window.unsupportedClearClicks = 0;
    for (const container of document.querySelectorAll(".slicerContainer")) {
      container.querySelector(".clear-slicer").addEventListener("click", () => {
        window.clearClicks += 1;
        if (container.querySelector("input[type=range]")) {
          window.unsupportedClearClicks += 1;
        }
        const trigger = container.querySelector("[aria-haspopup='listbox']");
        if (trigger) {
          trigger.textContent = "All";
          trigger.setAttribute("aria-expanded", "false");
          container.querySelector("[role=listbox]").style.display = "none";
          container.querySelectorAll("[role=option]").forEach(option =>
            option.setAttribute("aria-selected", "false"));
        }
        container.querySelectorAll("input[type=radio]").forEach(option => {
          option.checked = false;
        });
      });
    }
    window.hierarchyActions = [];
    window.drillLevel = 2;
    window.expandLevel = 0;
    const drillUp = document.querySelector("#drill-up");
    const drill = document.querySelector("#drill");
    const expand = document.querySelector("#expand");
    const updateHierarchy = () => {
      document.querySelector("#level").textContent =
        "Drill level " + window.drillLevel + "; expand level " + window.expandLevel;
      document.querySelector("#column-header").textContent =
        "Category level " + window.drillLevel;
      document.querySelector("#row-header").textContent =
        "Row level " + window.expandLevel;
      drillUp.disabled = window.drillLevel <= 1;
      drill.disabled = window.drillLevel >= 3;
      drill.setAttribute(
        "aria-label",
        drill.disabled
          ? "At the lowest level of data"
          : "Go to the next level in the hierarchy",
      );
      drill.textContent = drill.getAttribute("aria-label");
      expand.disabled = window.expandLevel >= 2;
    };
    drillUp.addEventListener("click", () => {
      window.hierarchyActions.push("drill-up");
      window.drillLevel -= 1;
      updateHierarchy();
    });
    drill.addEventListener("click", () => {
      window.hierarchyActions.push("next-level");
      window.drillLevel += 1;
      updateHierarchy();
    });
    expand.addEventListener("click", () => {
      window.hierarchyActions.push("expand-all");
      window.expandLevel += 1;
      updateHierarchy();
    });
    updateHierarchy();
    for (const container of document.querySelectorAll(".slicerContainer")) {
      const trigger = container.querySelector("[aria-haspopup='listbox']");
      if (!trigger) continue;
      const list = container.querySelector("[role=listbox]");
      trigger.addEventListener("click", () => {
        const opening = trigger.getAttribute("aria-expanded") !== "true";
        trigger.setAttribute("aria-expanded", String(opening));
        list.style.display = opening ? "block" : "none";
      });
      list.addEventListener("click", event => {
        if (event.target.getAttribute("role") !== "option") return;
        trigger.textContent = event.target.textContent;
        list.querySelectorAll("[role=option]").forEach(option =>
          option.setAttribute("aria-selected", String(option === event.target)));
        trigger.setAttribute("aria-expanded", "false");
        list.style.display = "none";
      });
    }
  </script>
`;

function hierarchyExportPage({
  showExportMenu = true,
  showExportItem = true,
  showCurrentLayoutOption = true,
  exportMenuDelayMs = 0,
  terminalSignal = true,
  startDownload = true,
} = {}) {
  const exportItem = showExportItem
    ? '<button id="export-data" role="menuitem">Export data</button>'
    : "";
  const currentLayoutOption = showCurrentLayoutOption
    ? `
      <label>
        <input type="radio" name="export-format" value="current-layout" aria-hidden="true">
        Data with current layout
      </label>
    `
    : "";
  const exportControls = showExportMenu
    ? `
      <button id="more-options" aria-label="More options">More options</button>
      <div id="visual-menu" role="menu" hidden>
        ${exportItem}
      </div>
    `
    : "";
  return `
    <div class="visualContainer" data-visual-id="final-export-hierarchy">
      <div role="grid">
        <div id="level">Level 0</div>
        <div role="columnheader">Category 0</div>
        <div role="rowheader">Row 0</div>
      </div>
      <button id="drill-up" aria-label="Drill up" disabled>Drill up</button>
      <button id="expand" aria-label="Expand all down one level in the hierarchy">
        Expand
      </button>
      ${exportControls}
    </div>
    <div id="export-dialog" role="dialog" aria-label="Which data do you want to export?" hidden>
      ${currentLayoutOption}
      <label>
        <input type="radio" name="export-format" value="summarized">
        Summarized data
      </label>
      <button id="confirm-export">Export</button>
    </div>
    <script>
      let expansionLevel = 0;
      window.exportEvents = [];
      window.selectedExportFormats = [];
      const expand = document.querySelector("#expand");
      const updateHierarchy = () => {
        document.querySelector("#level").textContent = "Expanded level " + expansionLevel;
        document.querySelector("[role=columnheader]").textContent =
          "Expanded category " + expansionLevel;
        document.querySelector("[role=rowheader]").textContent =
          "Row " + expansionLevel;
      };
      expand.addEventListener("click", () => {
        expansionLevel += 1;
        window.exportEvents.push("expand-" + expansionLevel);
        updateHierarchy();
        if (expansionLevel === 2) {
          expand.remove();
          ${terminalSignal ? `
            const terminal = document.createElement("button");
            terminal.disabled = true;
            terminal.setAttribute("aria-label", "At the lowest level of data");
            terminal.textContent = "At the lowest level of data";
            document.querySelector(".visualContainer").appendChild(terminal);
          ` : ""}
        }
      });
      ${showExportMenu ? `
        document.querySelector("#more-options").addEventListener("click", () => {
          const openExportMenu = () => {
            document.querySelector("#visual-menu").hidden = false;
          };
          if (${exportMenuDelayMs} > 0) {
            setTimeout(openExportMenu, ${exportMenuDelayMs});
          } else {
            openExportMenu();
          }
        });
        document.querySelector("#export-data").addEventListener("click", () => {
          document.querySelector("#visual-menu").hidden = true;
          document.querySelector("#export-dialog").hidden = false;
        });
        document.querySelectorAll("[name=export-format]").forEach((radio) => {
          radio.addEventListener("change", () => {
            window.selectedExportFormats.push(radio.value);
          });
        });
        document.querySelector("#confirm-export").addEventListener("click", () => {
          const format = document.querySelector("[name=export-format]:checked")?.value;
          window.exportEvents.push("export-" + expansionLevel + "-" + format);
          ${startDownload ? `
            document.querySelector("#export-dialog").hidden = true;
            const link = document.createElement("a");
            link.href = URL.createObjectURL(new Blob(
              ["test export"],
              { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
            ));
            link.download = "PowerBI.xlsx";
            link.click();
            URL.revokeObjectURL(link.href);
          ` : `
            document.querySelector("#export-dialog").hidden = true;
            const status = document.createElement("div");
            status.setAttribute("role", "status");
            status.textContent =
              "Exporting data. You can still browse reports and dashboards while we export your data.";
            document.body.appendChild(status);
          `}
        });
      ` : ""}
      document.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          document.querySelector("#export-dialog").hidden = true;
        }
      });
    </script>
  `;
}

test("applies the same common Filter 1 and Filter 2 values on both dashboards", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-shared-filters-"));
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 5_000,
    random: () => 0,
  });
  const pageHtml = (divisionOptions, yearOptions) => `
    <div class="visualContainer">
      <div class="slicerContainer">
        <div class="slicerTitle">Division, Facility</div>
        <button aria-label="Clear selections"></button>
        ${divisionOptions.map((value) =>
          `<label><input type="checkbox" name="division" value="${value}">${value}</label>`,
        ).join("")}
      </div>
    </div>
    <div class="visualContainer">
      <div class="slicerContainer">
        <div class="slicerTitle">Time Hierarchy</div>
        <button aria-label="Clear selections"></button>
        ${yearOptions.map((value) =>
          `<label><input type="checkbox" name="year" value="${value}">${value}</label>`,
        ).join("")}
      </div>
    </div>
    <script>
      document.querySelectorAll(".slicerContainer").forEach(container => {
        container.querySelector("button").addEventListener("click", () => {
          container.querySelectorAll("input").forEach(input => input.checked = false);
        });
      });
    </script>
  `;

  try {
    const workflows = await Promise.all([
      {
        dashboardIndex: 0,
        divisionOptions: ["Food Distribution", "Military"],
        yearOptions: ["2023", "2024"],
      },
      {
        dashboardIndex: 1,
        divisionOptions: ["Military", "Food Distribution"],
        yearOptions: ["2024", "2027"],
      },
    ].map(async ({ dashboardIndex, divisionOptions, yearOptions }) => {
      const page = await browser.newPage();
      const screenshotDirectory = path.join(temporaryDirectory, `dashboard-${dashboardIndex}`);
      await page.setContent(pageHtml(divisionOptions, yearOptions));
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Fill Rate Trend", sourceIndex: -1, selector: null },
        dashboardName: `Dashboard ${dashboardIndex + 1}`,
        dashboardIndex,
        filterScenarioCoordinator: coordinator,
        requirements: ["filters"],
        workflowPhases: ["filterScenarios"],
        screenshotDirectory,
        relativeDirectory: `screenshots/dashboard-${dashboardIndex}/tab-0`,
        agent: { async ai() { throw new Error("Missing credentials"); } },
        captureDom: async () => ({}),
        settleMs: 1,
      });
      await page.close();
      return workflow;
    }));

    const selected = workflows.map((workflow) => {
      const filter1 = workflow.workflowEvidence.find(
        (item) => item.scenarioName === "Filter 1 only",
      );
      const filter2 = workflow.workflowEvidence.find(
        (item) => item.scenarioName === "Filter 1 plus Filter 2",
      );
      assert.equal(filter1.executionStatus, "completed");
      assert.equal(filter2.executionStatus, "completed");
      return filter2.selectedFilters;
    });
    assert.deepEqual(selected[0], selected[1]);
    assert.deepEqual(selected[0], [
      { name: "Division, Facility", value: "Food Distribution" },
      { name: "Time Hierarchy", value: "2024" },
    ]);
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("applies floor(n / 2) + 1 random filters as cumulative verified steps", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-random-filter-count-"));
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 5_000,
    random: () => 0,
  });
  const filterNames = ["Division", "Time", "Region", "Category", "Department"];
  const pageHtml = (order) => order.map((name, index) => `
    <div class="visualContainer">
      <div class="slicerContainer">
        <div class="slicerTitle">${name}</div>
        <button aria-label="Clear selections"></button>
        <label><input type="checkbox" name="filter-${index}" value="North">North</label>
        <label><input type="checkbox" name="filter-${index}" value="South">South</label>
      </div>
    </div>
  `).join("") + `
    <script>
      document.querySelectorAll(".slicerContainer").forEach(container => {
        container.querySelector("button").addEventListener("click", () => {
          container.querySelectorAll("input").forEach(input => input.checked = false);
        });
      });
    </script>
  `;

  try {
    const workflows = await Promise.all([
      filterNames,
      [...filterNames].reverse(),
    ].map(async (order, dashboardIndex) => {
      const page = await browser.newPage();
      const screenshotDirectory = path.join(
        temporaryDirectory,
        `dashboard-${dashboardIndex}`,
      );
      await page.setContent(pageHtml(order));
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Filter Count", sourceIndex: -1, selector: null },
        dashboardName: `Dashboard ${dashboardIndex + 1}`,
        dashboardIndex,
        filterScenarioCoordinator: coordinator,
        requirements: ["filters"],
        workflowPhases: ["filterScenarios"],
        screenshotDirectory,
        relativeDirectory: `screenshots/dashboard-${dashboardIndex}/tab-0`,
        agent: { async ai() { throw new Error("Missing credentials"); } },
        captureDom: async () => ({}),
        settleMs: 1,
      });
      await page.close();
      return workflow;
    }));

    const cumulativeSelections = workflows.map((workflow) => {
      const evidence = workflow.workflowEvidence.filter((item) =>
        item.scenarioName === "Filter 1 only" ||
        item.scenarioName === "Filter 1 plus Filter 2" ||
        /^Filter \d+ \(cumulative\)$/.test(item.scenarioName),
      );
      assert.equal(evidence.length, 3);
      assert.ok(evidence.every((item) => item.executionStatus === "completed"));
      assert.deepEqual(evidence.map((item) => item.selectedFilters.length), [1, 2, 3]);
      assert.equal(workflow.filterScenarioScreenshots, 3);
      const summary = workflow.stages.find(
        (stage) => stage.stage === "cumulative_filter_scenarios",
      );
      assert.equal(summary.eligibleFilterCount, 5);
      assert.equal(summary.plannedFilterCount, 3);
      assert.equal(summary.completedFilterCount, 3);
      return evidence.map((item) => item.selectedFilters);
    });

    assert.deepEqual(cumulativeSelections[0], cumulativeSelections[1]);
    for (const selections of cumulativeSelections[0]) {
      assert.equal(new Set(selections.map((filter) => filter.name)).size, selections.length);
    }
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("captures one shared random filter when only one slicer is eligible", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-one-shared-filter-"));
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 5_000,
    random: () => 0,
  });
  try {
    const workflows = await Promise.all([0, 1].map(async (dashboardIndex) => {
      const page = await browser.newPage();
      const screenshotDirectory = path.join(
        temporaryDirectory,
        `dashboard-${dashboardIndex}`,
      );
      await page.setContent(`
        <div class="visualContainer">
          <div class="slicerContainer">
            <div class="slicerTitle">Facility</div>
            <button aria-label="Clear selections"></button>
            <label><input type="checkbox" name="facility" value="North">North</label>
            <label><input type="checkbox" name="facility" value="South">South</label>
          </div>
        </div>
        <script>
          document.querySelector(".slicerContainer button").addEventListener("click", () => {
            document.querySelectorAll("input[name=facility]").forEach(input => {
              input.checked = false;
            });
          });
        </script>
      `);
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Single shared filter", sourceIndex: -1, selector: null },
        dashboardName: `Dashboard ${dashboardIndex + 1}`,
        dashboardIndex,
        filterScenarioCoordinator: coordinator,
        requirements: ["filters"],
        workflowPhases: ["filterScenarios"],
        screenshotDirectory,
        relativeDirectory: `screenshots/dashboard-${dashboardIndex}/tab-0`,
        agent: { async ai() { throw new Error("Missing credentials"); } },
        captureDom: async () => ({}),
        settleMs: 1,
      });
      await page.close();
      return { workflow, screenshotDirectory };
    }));

    for (const { workflow, screenshotDirectory } of workflows) {
      const filter1 = workflow.workflowEvidence.find(
        (item) => item.scenarioName === "Filter 1 only",
      );
      const filter2 = workflow.workflowEvidence.find(
        (item) => item.scenarioName === "Filter 2",
      );
      const summary = workflow.stages.find(
        (stage) => stage.stage === "cumulative_filter_scenarios",
      );

      assert.equal(filter1.executionStatus, "completed");
      assert.deepEqual(filter1.selectedFilters, [
        { name: "Facility", value: "North" },
      ]);
      assert.ok(fs.existsSync(path.join(
        screenshotDirectory,
        path.basename(filter1.screenshotPath),
      )));
      assert.equal(workflow.filterScenarioScreenshots, 1);
      assert.equal(summary.eligibleFilterCount, 1);
      assert.equal(summary.plannedFilterCount, 1);
      assert.equal(summary.completedFilterCount, 1);
      assert.equal(filter2.executionStatus, "skipped");
      assert.match(filter2.detail, /Filter 1 was captured/i);
    }
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("runs filter scenarios when no hierarchy target is available", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-filter-without-hierarchy-"));
  const workflowStep = { action: "execute_qa_workflow", target: "report_page" };
  const workflowPhases = ["drillDown", "hierarchyExpansion", "filterScenarios"];
  const watchdog = createScenarioWatchdog([workflowStep], { workflowPhases });
  assert.equal(watchdog.validateInitialDom({ valid: true }), true);
  watchdog.startExecution();
  watchdog.authorizeStep(0, workflowStep);
  const authorizedActions = [];
  const actionGate = {
    authorizeWorkflowAction(action, target) {
      authorizedActions.push(action);
      return watchdog.authorizeWorkflowAction(action, target);
    },
    getWorkflowActionGuidance(token) {
      return watchdog.getWorkflowActionGuidance(token);
    },
    recordWorkflowAction(token, outcome, evidence, detail) {
      return watchdog.recordWorkflowAction(token, outcome, evidence, detail);
    },
  };
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Facility</div>
          <button aria-label="Clear selections"></button>
          <label><input type="checkbox" name="facility" value="North">North</label>
          <label><input type="checkbox" name="facility" value="South">South</label>
        </div>
      </div>
      <script>
        document.querySelector(".slicerContainer button").addEventListener("click", () => {
          document.querySelectorAll("input[name=facility]").forEach(input => {
            input.checked = false;
          });
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Filter without hierarchy", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["filters"],
      workflowPhases,
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      captureDom: async () => ({}),
      settleMs: 1,
      actionGate,
    });

    const filter1 = workflow.workflowEvidence.find(
      (item) => item.scenarioName === "Filter 1 only",
    );
    assert.equal(workflow.status, "completed");
    assert.equal(workflow.executionCompleted, true);
    assert.equal(
      workflow.stages.find((stage) => stage.stage === "drill_down")?.status,
      "skipped",
    );
    assert.equal(
      workflow.stages.find((stage) => stage.stage === "hierarchy_expansion")?.status,
      "skipped",
    );
    assert.equal(filter1?.executionStatus, "completed");
    assert.equal(filter1?.selectedFilters?.length, 1);
    assert.equal(filter1?.selectedFilters?.[0]?.name, "Facility");
    assert.ok(["North", "South"].includes(filter1?.selectedFilters?.[0]?.value));
    assert.equal(workflow.filterScenarioScreenshots, 1);
    assert.ok(authorizedActions.includes("read_filter_options"));
    assert.ok(!authorizedActions.includes("reset_hierarchy"));
    assert.ok(fs.existsSync(path.join(
      temporaryDirectory,
      path.basename(filter1.screenshotPath),
    )));
    assert.equal(
      watchdog.recordStep(0, "completed", "Filter workflow completed.", {
        workflow_completed: workflow.executionCompleted,
      }),
      true,
    );
    const watchdogResult = watchdog.finish({ valid: true });
    assert.equal(watchdogResult.status, "completed");
    assert.ok(watchdogResult.workflowActions.some(
      (action) => action.action === "read_filter_options",
    ));
    assert.ok(!watchdogResult.workflowActions.some(
      (action) => action.action === "reset_hierarchy",
    ));
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("retries random filter values after resource errors and empty tables", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-filter-result-retry-"));
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 5_000,
    random: () => 0,
  });
  const pageHtml = (dashboardIndex) => `
    <div class="visualContainer">
      <div class="slicerContainer">
        <div class="slicerTitle">Region</div>
        <button id="clear-region" aria-label="Clear selections"></button>
        <label><input type="checkbox" name="region" value="East">East</label>
        <label><input type="checkbox" name="region" value="West">West</label>
        <label><input type="checkbox" name="region" value="North">North</label>
      </div>
    </div>
    <div class="visualContainer" id="result"></div>
    <script>
      const inputs = [...document.querySelectorAll("input[name=region]")];
      const result = document.querySelector("#result");
      window.filterAttempts = [];
      const renderResult = (value) => {
        if (value === "East" && ${dashboardIndex} === 0) {
          result.innerHTML =
            '<div role="alert">Query has exceeded the available resources</div>';
        } else if (value === "West" && ${dashboardIndex} === 0) {
          result.innerHTML =
            '<div role="grid"><div role="columnheader">Sales</div></div>';
        } else {
          result.innerHTML =
            '<div role="grid"><div role="columnheader">Sales</div>' +
            '<div role="gridcell">Populated</div></div>';
        }
      };
      inputs.forEach((input) => input.addEventListener("change", () => {
        if (input.checked) {
          inputs.filter((other) => other !== input).forEach((other) => {
            other.checked = false;
          });
          window.filterAttempts.push(input.value);
          if (input.value === "East" && ${dashboardIndex} === 0) {
            input.checked = false;
            setTimeout(() => { input.checked = true; }, 1500);
          }
        }
        renderResult(input.value);
      }));
      document.querySelector("#clear-region").addEventListener("click", () => {
        inputs.forEach((input) => { input.checked = false; });
        renderResult(null);
      });
      renderResult(null);
    </script>
  `;

  try {
    const workflows = await Promise.all([0, 1].map(async (dashboardIndex) => {
      const page = await browser.newPage();
      const screenshotDirectory = path.join(
        temporaryDirectory,
        `dashboard-${dashboardIndex}`,
      );
      const plannedSteps = [
        { action: "execute_qa_workflow", target: "report_page" },
      ];
      const watchdog = createScenarioWatchdog(plannedSteps, {
        workflowPhases: ["filterScenarios"],
      });
      assert.equal(watchdog.validateInitialDom({ valid: true }), true);
      watchdog.startExecution();
      watchdog.authorizeStep(0, plannedSteps[0]);
      const actionGate = {
        authorizeWorkflowAction: (...args) => watchdog.authorizeWorkflowAction(...args),
        getWorkflowActionGuidance: (...args) => watchdog.getWorkflowActionGuidance(...args),
        recordWorkflowAction: (...args) => watchdog.recordWorkflowAction(...args),
      };
      await page.setContent(pageHtml(dashboardIndex));
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Filter Result Retry", sourceIndex: -1, selector: null },
        dashboardName: `Dashboard ${dashboardIndex + 1}`,
        dashboardIndex,
        actionGate,
        filterScenarioCoordinator: coordinator,
        requirements: ["filters"],
        workflowPhases: ["filterScenarios"],
        screenshotDirectory,
        relativeDirectory: `screenshots/dashboard-${dashboardIndex}/tab-0`,
        agent: { async ai() { throw new Error("Missing credentials"); } },
        captureDom: async () => ({}),
        settleMs: 1,
      });
      const filterAttempts = await page.evaluate(() => window.filterAttempts);
      await page.close();
      return { workflow, filterAttempts };
    }));

    const finalSelections = workflows.map(({ workflow, filterAttempts }) => {
      const filter1 = workflow.workflowEvidence.find(
        (item) => item.scenarioName === "Filter 1 only",
      );
      assert.equal(workflow.status, "completed", JSON.stringify(workflow.stages));
      assert.equal(filter1.executionStatus, "completed");
      assert.deepEqual(filterAttempts, ["East", "West", "North"]);
      assert.equal(workflow.filterScenarioScreenshots, 1);
      assert.match(filter1.detail, /East.*(?:error|resource)/i);
      assert.match(filter1.detail, /West.*(?:empty|cells|data)/i);
      return filter1.selectedFilters;
    });

    assert.deepEqual(finalSelections[0], finalSelections[1]);
    assert.deepEqual(finalSelections[0], [{ name: "Region", value: "North" }]);
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("keeps a random value when Base is usable but Compare reports no data", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-filter-compare-error-"));
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 5_000,
    random: () => 0,
  });
  const pageHtml = (dashboardIndex) => `
    <div class="visualContainer">
      <div class="slicerContainer">
        <div class="slicerTitle">Region</div>
        <button id="clear-region" aria-label="Clear selections"></button>
        <label><input type="checkbox" name="region" value="East">East</label>
        <label><input type="checkbox" name="region" value="West">West</label>
      </div>
    </div>
    <div class="visualContainer" id="result"></div>
    <script>
      const inputs = [...document.querySelectorAll("input[name=region]")];
      const result = document.querySelector("#result");
      window.filterAttempts = [];
      const renderResult = (value) => {
        if (value === "East" && ${dashboardIndex} === 1) {
          result.innerHTML = '<div role="alert">No data available</div>';
        } else {
          result.innerHTML =
            '<div role="grid"><div role="columnheader">Sales</div>' +
            '<div role="gridcell">Populated</div></div>';
        }
      };
      inputs.forEach((input) => input.addEventListener("change", () => {
        if (input.checked) {
          inputs.filter((other) => other !== input).forEach((other) => {
            other.checked = false;
          });
          window.filterAttempts.push(input.value);
        }
        renderResult(input.value);
      }));
      document.querySelector("#clear-region").addEventListener("click", () => {
        inputs.forEach((input) => { input.checked = false; });
        renderResult(null);
      });
      renderResult(null);
    </script>
  `;

  try {
    const workflows = await Promise.all([0, 1].map(async (dashboardIndex) => {
      const page = await browser.newPage();
      const screenshotDirectory = path.join(
        temporaryDirectory,
        `dashboard-${dashboardIndex}`,
      );
      await page.setContent(pageHtml(dashboardIndex));
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Compare-only filter error", sourceIndex: -1, selector: null },
        dashboardName: `Dashboard ${dashboardIndex + 1}`,
        dashboardIndex,
        filterScenarioCoordinator: coordinator,
        requirements: ["filters"],
        workflowPhases: ["filterScenarios"],
        screenshotDirectory,
        relativeDirectory: `screenshots/dashboard-${dashboardIndex}/tab-0`,
        agent: { async ai() { throw new Error("Missing credentials"); } },
        captureDom: async () => ({}),
        settleMs: 1,
      });
      const filterAttempts = await page.evaluate(() => window.filterAttempts);
      await page.close();
      return { dashboardIndex, workflow, filterAttempts, screenshotDirectory };
    }));

    for (const { dashboardIndex, workflow, filterAttempts, screenshotDirectory } of workflows) {
      const filter1 = workflow.workflowEvidence.find(
        (item) => item.scenarioName === "Filter 1 only",
      );
      assert.equal(workflow.status, "completed", JSON.stringify(workflow.stages));
      assert.equal(filter1.executionStatus, "completed");
      assert.deepEqual(filterAttempts, ["East"]);
      assert.deepEqual(filter1.selectedFilters, [{ name: "Region", value: "East" }]);
      assert.equal(filter1.filterResult.status, dashboardIndex === 0 ? "Pass" : "Fail");
      assert.ok(filter1.screenshotPath);
      assert.ok(fs.existsSync(path.join(
        screenshotDirectory,
        path.basename(filter1.screenshotPath),
      )));
      if (dashboardIndex === 1) {
        assert.match(filter1.filterResult.detail, /reports no data/i);
        assert.match(filter1.detail, /Base Dashboard produced a usable visual state/i);
      }
      assert.equal(workflow.filterScenarioScreenshots, 1);
    }
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("records an unusable random filter as unverified when no alternate value remains", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-filter-retry-exhausted-"));
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 5_000,
    random: () => 0,
  });
  const pageHtml = `
    <div class="visualContainer">
      <div class="slicerContainer">
        <div class="slicerTitle">Region</div>
        <button id="clear-region" aria-label="Clear selections"></button>
        <label><input type="checkbox" name="region" value="Only">Only</label>
      </div>
    </div>
    <div class="visualContainer" id="result">No data</div>
    <script>
      window.filterAttempts = [];
      const input = document.querySelector("input[name=region]");
      input.addEventListener("change", () => {
        if (input.checked) window.filterAttempts.push(input.value);
      });
      document.querySelector("#clear-region").addEventListener("click", () => {
        input.checked = false;
      });
    </script>
  `;

  try {
    const workflows = await Promise.all([0, 1].map(async (dashboardIndex) => {
      const page = await browser.newPage();
      const screenshotDirectory = path.join(
        temporaryDirectory,
        `dashboard-${dashboardIndex}`,
      );
      await page.setContent(pageHtml);
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Retry Exhausted", sourceIndex: -1, selector: null },
        dashboardName: `Dashboard ${dashboardIndex + 1}`,
        dashboardIndex,
        filterScenarioCoordinator: coordinator,
        requirements: ["filters"],
        workflowPhases: ["filterScenarios"],
        screenshotDirectory,
        relativeDirectory: `screenshots/dashboard-${dashboardIndex}/tab-0`,
        agent: { async ai() { throw new Error("Missing credentials"); } },
        captureDom: async () => ({}),
        settleMs: 1,
      });
      const filterAttempts = await page.evaluate(() => window.filterAttempts);
      await page.close();
      return { workflow, filterAttempts };
    }));

    const finalSelections = workflows.map(({ workflow, filterAttempts }) => {
      const filter1 = workflow.workflowEvidence.find(
        (item) => item.scenarioName === "Filter 1 only",
      );
      assert.equal(workflow.status, "incomplete");
      assert.equal(workflow.executionCompleted, true);
      assert.equal(filter1.executionStatus, "Unable to Verify");
      assert.match(filter1.detail, /every common nonblank value/i);
      assert.deepEqual(filterAttempts, ["Only"]);
      assert.equal(workflow.filterScenarioScreenshots, 1);
      return filter1.selectedFilters;
    });

    assert.deepEqual(finalSelections[0], finalSelections[1]);
    assert.deepEqual(finalSelections[0], [{ name: "Region", value: "Only" }]);
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("does not substitute values in an explicit filter plan after a visual error", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-explicit-filter-error-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Region</div>
          <button aria-label="Clear selections"></button>
          <label><input type="checkbox" name="region" value="East">East</label>
          <label><input type="checkbox" name="region" value="West">West</label>
        </div>
      </div>
      <div class="visualContainer">
        <div role="alert">Query has exceeded the available resources</div>
      </div>
      <script>
        window.filterAttempts = [];
        document.querySelectorAll("input[name=region]").forEach((input) => {
          input.addEventListener("change", () => {
            if (input.checked) window.filterAttempts.push(input.value);
          });
        });
        document.querySelector(".slicerContainer button").addEventListener("click", () => {
          document.querySelectorAll("input[name=region]").forEach((input) => {
            input.checked = false;
          });
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Explicit Filter", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      filterPlan: [{ name: "Region", value: "East" }],
      requirements: ["filters"],
      workflowPhases: ["filterScenarios"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      captureDom: async () => ({}),
      settleMs: 1,
    });

    const filterEvidence = workflow.workflowEvidence.find(
      (item) => item.scenarioName === "Filter 1 only",
    );
    assert.equal(filterEvidence.executionStatus, "Unable to Verify");
    assert.deepEqual(filterEvidence.selectedFilters, [{ name: "Region", value: "East" }]);
    assert.match(filterEvidence.detail, /explicit filter plan was not changed/i);
    assert.deepEqual(await page.evaluate(() => window.filterAttempts), ["East"]);
    assert.equal(workflow.filterScenarioScreenshots, 1);
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("applies and captures every ordered cumulative filter-plan step", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-filter-plan-"));
  const filterPlan = [
    { name: "Relative Time", value: "Last 4 weeks" },
    { name: "Customer Type", value: "W-INDEPENDENT" },
    { name: "Representative Type", value: "ACCOUNT MANAGER" },
    { name: "Retail Representative", value: "BRIAN PEDERSON" },
  ];
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 5_000,
    filterPlan,
  });
  const pageHtml = () => `
    <div class="visualContainer" data-visual-type="slicer">
      <div class="visualHeader" role="toolbar">
        <button aria-label="More options">More options</button>
      </div>
      <div class="visualTitle">Unrelated incomplete slicer</div>
    </div>
    ${filterPlan.map((step, index) => `
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">${step.name}</div>
          <button aria-label="Clear selections"></button>
          <label><input type="checkbox" name="filter-${index}" value="${step.value}">${step.value}</label>
          <label><input type="checkbox" name="filter-${index}" value="Other ${index}">Other ${index}</label>
        </div>
      </div>
    `).join("")}
    <script>
      window.paintFrameCount = 0;
      const countPaintFrames = () => {
        window.paintFrameCount += 1;
        requestAnimationFrame(countPaintFrames);
      };
      requestAnimationFrame(countPaintFrames);
      document.querySelectorAll(".slicerContainer").forEach((container) => {
        container.querySelector("button").addEventListener("click", () => {
          container.querySelectorAll("input").forEach((input) => input.checked = false);
        });
      });
    </script>
  `;

  try {
    const workflowRuns = await Promise.all([0, 1].map(async (dashboardIndex) => {
      const page = await browser.newPage();
      await page.setContent(pageHtml());
      let domCaptureCount = 0;
      const screenshotDomCaptureCounts = [];
      const screenshot = page.screenshot.bind(page);
      page.screenshot = async (...args) => {
        const style = args[0]?.style || "";
        const styleTag = style
          ? await page.addStyleTag({ content: style })
          : null;
        const visualHeaderHidden = styleTag
          ? await page.locator(".visualContainer .visualHeader").evaluate(
            (element) => getComputedStyle(element).display === "none",
          )
          : false;
        if (styleTag) {
          await styleTag.evaluate((element) => element.remove());
        }
        const capture = {
          captureId: domCaptureCount,
          frameCount: await page.evaluate(() => window.paintFrameCount),
          visualHovered: await page.evaluate(() =>
            Boolean(document.querySelector(".visualContainer:hover")),
          ),
          visualHeaderHidden,
        };
        screenshotDomCaptureCounts.push(capture);
        const result = await screenshot(...args);
        capture.visualHeaderRestored = await page.locator(
          ".visualContainer .visualHeader",
        ).evaluate((element) => getComputedStyle(element).display !== "none");
        return result;
      };
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Retention", sourceIndex: -1, selector: null },
        dashboardName: `Dashboard ${dashboardIndex + 1}`,
        dashboardIndex,
        filterScenarioCoordinator: coordinator,
        filterPlan,
        requirements: ["filters"],
        workflowPhases: ["filterScenarios"],
        screenshotDirectory: path.join(temporaryDirectory, `dashboard-${dashboardIndex}`),
        relativeDirectory: `screenshots/dashboard-${dashboardIndex}/tab-0`,
        agent: { async ai() { throw new Error("Missing credentials"); } },
        captureDom: async () => ({
          captureId: ++domCaptureCount,
          frameCount: await page.evaluate(() => window.paintFrameCount),
        }),
        settleMs: 1,
      });
      await page.close();
      return { workflow, screenshotDomCaptureCounts };
    }));

    const workflows = workflowRuns.map((run) => run.workflow);
    for (const [dashboardIndex, { workflow, screenshotDomCaptureCounts }] of workflowRuns.entries()) {
      const filterEvidence = workflow.workflowEvidence.filter(
        (item) => item.scenarioName === "Filter 1 only" ||
          /^Filter \d+ \(cumulative\)$/.test(item.scenarioName),
      );
      assert.equal(filterEvidence.length, filterPlan.length);
      assert.ok(
        filterEvidence.every((item) => item.executionStatus === "completed"),
        JSON.stringify(workflow.stages),
      );
      assert.deepEqual(
        filterEvidence.map((item) => item.selectedFilters.map((filter) => filter.value)),
        [
          ["Last 4 weeks"],
          ["Last 4 weeks", "W-INDEPENDENT"],
          ["Last 4 weeks", "W-INDEPENDENT", "ACCOUNT MANAGER"],
          ["Last 4 weeks", "W-INDEPENDENT", "ACCOUNT MANAGER", "BRIAN PEDERSON"],
        ],
      );
      const filterSnapshots = workflow.stateSnapshots.filter(
        (snapshot) => /^workflow-filter-plan-step-\d+$/.test(snapshot.state),
      );
      assert.equal(filterSnapshots.length, filterPlan.length);
      assert.deepEqual(
        screenshotDomCaptureCounts.map((capture) => capture.captureId),
        filterSnapshots.map((snapshot) => snapshot.dom.captureId),
      );
      assert.ok(screenshotDomCaptureCounts.every((capture, index) =>
        capture.frameCount >= filterSnapshots[index].dom.frameCount + 2,
      ));
      assert.ok(screenshotDomCaptureCounts.every((capture) =>
        !capture.visualHovered,
      ));
      assert.ok(screenshotDomCaptureCounts.every((capture) =>
        capture.visualHeaderHidden && capture.visualHeaderRestored,
      ));
      assert.ok(filterSnapshots.every((snapshot) =>
        snapshot.screenshot?.path?.endsWith(".png") &&
        fs.existsSync(path.join(
          temporaryDirectory,
          `dashboard-${dashboardIndex}`,
          path.basename(snapshot.screenshot.path),
        )),
      ));
      assert.equal(workflow.filterScenarioScreenshots, filterPlan.length);
      assert.equal(workflow.filterOptionCapture.complete, true);
      assert.deepEqual(
        workflow.filterOptionCapture.slicers.map((slicer) => slicer.name),
        [filterPlan[0].name],
      );
      assert.equal(workflow.postFilter1OptionCapture.complete, true);
      assert.deepEqual(
        workflow.postFilter1OptionCapture.slicers.map((slicer) => slicer.name),
        [filterPlan[filterPlan.length - 1].name],
      );
    }
    assert.deepEqual(
      workflows[0].workflowEvidence
        .filter((item) => /^Filter \d+/.test(item.scenarioName))
        .map((item) => item.selectedFilters),
      workflows[1].workflowEvidence
        .filter((item) => /^Filter \d+/.test(item.scenarioName))
        .map((item) => item.selectedFilters),
    );
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("safely resets all-selected plan filters and preserves ambiguous partial selections", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-filter-plan-selection-"));
  const filterPlan = [
    { name: "Facility", value: "Grand Rapids" },
    { name: "Supply Planner Hierarchy", value: "Alona Florenz" },
  ];
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 5_000,
    filterPlan,
  });
  const pageHtml = (allSelected) => `
    <div class="visualContainer">
      <div class="slicerContainer" id="facility-slicer">
        <div class="slicerTitle">Facility</div>
        <button aria-label="Clear selections"></button>
        <label><input type="checkbox" name="facility" value="Grand Rapids">Grand Rapids</label>
        <label><input type="checkbox" name="facility" value="Sioux Falls">Sioux Falls</label>
      </div>
    </div>
    <div class="visualContainer" aria-label="Supply Planner Hierarchy">
      <div class="visualTitle">Supply Planner Hierarchy</div>
      <div class="slicerContainer">
        <div class="slicerTitle">2nd Lvl Mgr, Manager, Planner</div>
        <button id="planner-trigger" role="combobox" aria-haspopup="listbox"
          aria-expanded="false" aria-controls="planner-options">All</button>
      </div>
    </div>
    <div id="planner-options" class="slicer-dropdown-popup" role="listbox"
      style="display:none;max-height:100px;overflow-y:auto">
      <div role="checkbox" id="planner-select-all"
        aria-checked="${allSelected ? "true" : "false"}">Select all</div>
      <div role="checkbox" id="planner-alona"
        aria-checked="true">Alona Florenz</div>
      <div role="checkbox" id="planner-other"
        aria-checked="true">Other Planner</div>
      <div role="checkbox" id="planner-third"
        aria-checked="${allSelected ? "true" : "false"}">Third Planner</div>
    </div>
    <script>
      document.querySelector("#facility-slicer button").addEventListener("click", () => {
        document.querySelectorAll("#facility-slicer input").forEach((input) => {
          input.checked = false;
        });
      });
      const trigger = document.querySelector("#planner-trigger");
      const popup = document.querySelector("#planner-options");
      const options = [...popup.querySelectorAll("[role=checkbox]")];
      const selectAll = document.querySelector("#planner-select-all");
      const values = options.filter((option) => option !== selectAll);
      trigger.addEventListener("click", () => {
        const opening = trigger.getAttribute("aria-expanded") !== "true";
        trigger.setAttribute("aria-expanded", String(opening));
        popup.style.display = opening ? "block" : "none";
      });
      popup.addEventListener("click", (event) => {
        const option = event.target.closest("[role=checkbox]");
        if (!option) return;
        if (option === selectAll) {
          const checked = !values.every((value) =>
            value.getAttribute("aria-checked") === "true");
          values.forEach((value) =>
            value.setAttribute("aria-checked", String(checked)));
          selectAll.setAttribute("aria-checked", String(checked));
        } else {
          const checked = option.getAttribute("aria-checked") !== "true";
          option.setAttribute("aria-checked", String(checked));
          selectAll.setAttribute("aria-checked", String(values.every((value) =>
            value.getAttribute("aria-checked") === "true")));
        }
        const selected = values.filter((value) =>
          value.getAttribute("aria-checked") === "true");
        trigger.textContent = selected.length === 0
          ? "All"
          : selected.length === 1
            ? selected[0].textContent.trim()
            : "Multiple selections";
      });
    </script>
  `;
  const pages = [];

  try {
    const workflowRuns = await Promise.all([true, false].map(async (allSelected, dashboardIndex) => {
      const page = await browser.newPage();
      pages[dashboardIndex] = page;
      await page.setContent(pageHtml(allSelected));
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Retention", sourceIndex: -1, selector: null },
        dashboardName: `Dashboard ${dashboardIndex + 1}`,
        dashboardIndex,
        filterScenarioCoordinator: coordinator,
        filterPlan,
        requirements: ["filters"],
        workflowPhases: ["filterScenarios"],
        screenshotDirectory: path.join(temporaryDirectory, `dashboard-${dashboardIndex}`),
        relativeDirectory: `screenshots/dashboard-${dashboardIndex}/tab-0`,
        agent: { async ai() { throw new Error("Missing credentials"); } },
        captureDom: async () => ({}),
        settleMs: 1,
      });
      return workflow;
    }));

    const successfulStep = workflowRuns[0].stages.find((stage) => stage.stage === "filter_2");
    const unsafeStep = workflowRuns[1].stages.find((stage) => stage.stage === "filter_2");
    assert.equal(successfulStep.status, "completed", JSON.stringify(workflowRuns[0].stages));
    assert.match(successfulStep.detail, /selection preparation: Select all toggled off/);
    assert.equal(unsafeStep.status, "Unable to Verify");
    assert.match(unsafeStep.detail, /existing selections that cannot be safely cleared/);
    assert.equal(await pages[0].locator("#planner-select-all").getAttribute("aria-checked"), "false");
    assert.equal(await pages[0].locator("#planner-alona").getAttribute("aria-checked"), "true");
    assert.equal(await pages[0].locator("#planner-other").getAttribute("aria-checked"), "false");
    assert.equal(await pages[0].locator("#planner-third").getAttribute("aria-checked"), "false");
    assert.equal(await pages[0].locator("#planner-trigger").innerText(), "Alona Florenz");
    assert.equal(await pages[1].locator("#planner-select-all").getAttribute("aria-checked"), "false");
    assert.equal(await pages[1].locator("#planner-alona").getAttribute("aria-checked"), "true");
    assert.equal(await pages[1].locator("#planner-other").getAttribute("aria-checked"), "true");
    assert.equal(await pages[1].locator("#planner-third").getAttribute("aria-checked"), "false");
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("stops a cumulative filter plan when a requested shared value is unavailable", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-filter-plan-stop-"));
  const filterPlan = [
    { name: "Relative Time", value: "Last 4 weeks" },
    { name: "Customer Type", value: "W-INDEPENDENT" },
    { name: "Representative Type", value: "ACCOUNT MANAGER" },
  ];
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 5_000,
    filterPlan,
  });
  const pageHtml = (hasRequestedCustomerType) => `
    <div class="visualContainer">
      <div class="slicerContainer">
        <div class="slicerTitle">Relative Time</div>
        <button aria-label="Clear selections"></button>
        <label><input type="checkbox" name="relative-time" value="Last 4 weeks">Last 4 weeks</label>
      </div>
    </div>
    <div class="visualContainer">
      <div class="slicerContainer">
        <div class="slicerTitle">Customer Type</div>
        <button aria-label="Clear selections"></button>
        <label><input type="checkbox" name="customer-type" value="${
          hasRequestedCustomerType ? "W-INDEPENDENT" : "CHAIN"
        }">${hasRequestedCustomerType ? "W-INDEPENDENT" : "CHAIN"}</label>
      </div>
    </div>
    <div class="visualContainer">
      <div class="slicerContainer">
        <div class="slicerTitle">Representative Type</div>
        <button aria-label="Clear selections"></button>
        <label><input type="checkbox" name="representative-type" value="ACCOUNT MANAGER">ACCOUNT MANAGER</label>
      </div>
    </div>
    <script>
      document.querySelectorAll(".slicerContainer").forEach((container) => {
        container.querySelector("button").addEventListener("click", () => {
          container.querySelectorAll("input").forEach((input) => input.checked = false);
        });
      });
    </script>
  `;
  const pages = [];

  try {
    const workflows = await Promise.all([true, false].map(async (hasRequestedCustomerType, dashboardIndex) => {
      const page = await browser.newPage();
      pages.push(page);
      await page.setContent(pageHtml(hasRequestedCustomerType));
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Retention", sourceIndex: -1, selector: null },
        dashboardName: `Dashboard ${dashboardIndex + 1}`,
        dashboardIndex,
        filterScenarioCoordinator: coordinator,
        filterPlan,
        requirements: ["filters"],
        workflowPhases: ["filterScenarios"],
        screenshotDirectory: path.join(temporaryDirectory, `dashboard-${dashboardIndex}`),
        relativeDirectory: `screenshots/dashboard-${dashboardIndex}/tab-0`,
        agent: { async ai() { throw new Error("Missing credentials"); } },
        captureDom: async () => ({}),
        settleMs: 1,
      });
      return workflow;
    }));

    for (const workflow of workflows) {
      const secondStep = workflow.stages.find((stage) => stage.stage === "filter_2");
      const thirdStep = workflow.stages.find((stage) => stage.stage === "filter_3");
      assert.equal(secondStep.status, "Unable to Verify");
      assert.equal(thirdStep.status, "skipped");
      assert.equal(
        workflow.stateSnapshots.filter((snapshot) =>
          /^workflow-filter-plan-step-\d+$/.test(snapshot.state),
        ).length,
        1,
      );
    }
    assert.equal(await pages[0].locator('input[name="customer-type"]').isChecked(), false);
    assert.equal(await pages[1].locator('input[name="customer-type"]').isChecked(), false);
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("replans Filter 2 after Filter 1 and skips it when no common current value remains", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-cascading-filters-"));
  const pageHtml = (postFilterItems) => `
    <div class="visualContainer">
      <div class="slicerContainer" id="date-slicer">
        <div class="slicerTitle">Date</div>
        <button aria-label="Clear selections"></button>
        <label><input type="checkbox" name="date" value="Sunday">Sunday</label>
        <label><input type="checkbox" name="date" value="Monday">Monday</label>
      </div>
    </div>
    <div class="visualContainer">
      <div class="slicerContainer" id="item-slicer">
        <div class="slicerTitle">Item</div>
        <button aria-label="Clear selections"></button>
        <label><input type="checkbox" name="item" value="Old Item">Old Item</label>
        <label><input type="checkbox" name="item" value="Current Item">Current Item</label>
      </div>
    </div>
    <script>
      document.querySelectorAll("input[name=date]").forEach(input => {
        input.addEventListener("change", () => {
          if (!input.checked) return;
          const itemSlicer = document.querySelector("#item-slicer");
          itemSlicer.querySelectorAll("label").forEach(label => label.remove());
          ${JSON.stringify(postFilterItems)}.forEach(value => {
            const label = document.createElement("label");
            label.innerHTML = '<input type="checkbox" name="item" value="' +
              value + '">' + value;
            itemSlicer.appendChild(label);
          });
        });
      });
      document.querySelectorAll(".slicerContainer").forEach(container => {
        container.querySelector("button").addEventListener("click", () => {
          container.querySelectorAll("input").forEach(input => input.checked = false);
        });
      });
    </script>
  `;
  const runPair = async (postFilterItems, runName) => {
    const coordinator = createFilterScenarioCoordinator({
      timeoutMs: 5_000,
      random: () => 0,
    });
    return Promise.all(postFilterItems.map(async (items, dashboardIndex) => {
      const page = await browser.newPage();
      const screenshotDirectory = path.join(
        temporaryDirectory,
        `${runName}-dashboard-${dashboardIndex}`,
      );
      await page.setContent(pageHtml(items));
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Fill Rate by Item", sourceIndex: -1, selector: null },
        dashboardName: `Dashboard ${dashboardIndex + 1}`,
        dashboardIndex,
        filterScenarioCoordinator: coordinator,
        requirements: ["filters"],
        workflowPhases: ["filterScenarios"],
        screenshotDirectory,
        relativeDirectory: `screenshots/dashboard-${dashboardIndex}/tab-0`,
        agent: { async ai() { throw new Error("Missing credentials"); } },
        captureDom: async () => ({}),
        settleMs: 1,
      });
      await page.close();
      return workflow;
    }));
  };

  try {
    const [baseSelected, compareSelected] = await runPair(
      [["Current Item"], ["Current Item"]],
      "common",
    );
    for (const workflow of [baseSelected, compareSelected]) {
      const filter2 = workflow.workflowEvidence.find(
        (item) => item.scenarioName === "Filter 1 plus Filter 2",
      );
      assert.equal(filter2.executionStatus, "completed");
      assert.deepEqual(filter2.selectedFilters, [
        { name: "Date", value: "Sunday" },
        { name: "Item", value: "Current Item" },
      ]);
      assert.deepEqual(
        workflow.postFilter1OptionCapture.slicers
          .find((slicer) => slicer.name === "Item").options
          .map((option) => option.text),
        ["Current Item"],
      );
    }

    const [baseSkipped, compareSkipped] = await runPair(
      [["Base-only item"], ["Compare-only item"]],
      "no-common-value",
    );
    for (const workflow of [baseSkipped, compareSkipped]) {
      const filter2 = workflow.workflowEvidence.find(
        (item) => item.scenarioName === "Filter 2",
      );
      assert.equal(filter2.executionStatus, "skipped");
      assert.match(filter2.detail, /no distinct eligible filter with a common nonblank value/i);
      assert.equal(workflow.executionCompleted, true);
      assert.ok(!workflow.stages.some((stage) => stage.status === "failed"));
    }

    const [basePlaceholder, comparePlaceholder] = await runPair(
      [["No results found"], ["No results found"]],
      "no-results-placeholder",
    );
    for (const workflow of [basePlaceholder, comparePlaceholder]) {
      const filter2 = workflow.workflowEvidence.find(
        (item) => item.scenarioName === "Filter 2",
      );
      assert.equal(filter2.executionStatus, "skipped");
      assert.match(filter2.detail, /no distinct eligible filter with a common nonblank value/i);
      assert.equal(workflow.executionCompleted, true);
      assert.ok(!workflow.stages.some((stage) => stage.status === "failed"));
    }
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("reports coordinator timeout separately from a complete post-Filter-1 inventory", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-filter2-timeout-"));
  const coordinator = {
    async resolve({ phase }) {
      return phase === "filter2"
        ? {
          status: "unavailable",
          detail: "The paired dashboard did not reach post-Filter-1 planning before the coordination timeout.",
          filters: [],
          coordinated: false,
        }
        : {
          status: "ready",
          detail: "",
          coordinated: true,
          eligibleFilterCount: 2,
          targetCount: 2,
          filters: [
            { index: 0, name: "Department", value: "Produce" },
            { index: 1, name: "Time Period", value: "Week 01" },
          ],
        };
    },
  };
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Department</div>
          <button aria-label="Clear selections"></button>
          <label><input type="checkbox" name="department" value="Produce">Produce</label>
        </div>
      </div>
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Time Period</div>
          <button aria-label="Clear selections"></button>
          <label><input type="checkbox" name="period" value="Week 01">Week 01</label>
        </div>
      </div>
      <script>
        document.querySelectorAll(".slicerContainer").forEach(container => {
          container.querySelector("button").addEventListener("click", () => {
            container.querySelectorAll("input").forEach(input => input.checked = false);
          });
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Report", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      dashboardIndex: 0,
      filterScenarioCoordinator: coordinator,
      requirements: ["filters"],
      workflowPhases: ["filterScenarios"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      captureDom: async () => ({}),
      settleMs: 1,
    });

    const filter2 = workflow.workflowEvidence.find(
      (item) => item.scenarioName === "Filter 2",
    );
    assert.equal(workflow.postFilter1OptionCapture.complete, true);
    assert.equal(filter2.executionStatus, "Unable to Verify");
    assert.match(filter2.detail, /paired dashboard did not reach post-Filter-1 planning/i);
    assert.match(filter2.detail, /coordination timeout/i);
    assert.ok(!filter2.detail.includes("option inventory was incomplete"));
    assert.equal(workflow.executionCompleted, true);
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("scrolls a virtualized dropdown with visible or hidden overflow to a discovered option", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-virtualized-filter-"));
  const items = ["(Blank)", ...Array.from({ length: 60 }, (_, index) => `Item ${index}`)];
  const pageHtml = (overflow) => `
    <div class="visualContainer">
      <div class="slicerContainer">
        <div class="slicerTitle">Item</div>
        <button aria-label="Clear selections"></button>
        <button role="combobox" aria-controls="item-options" aria-expanded="false">All</button>
        <div id="item-options" role="listbox"
             style="display:none;position:relative;height:84px;overflow-y:${overflow}">
          <div id="item-spacer" style="position:relative"></div>
        </div>
      </div>
    </div>
    <script>
      const items = ${JSON.stringify(items)};
      const popup = document.querySelector("#item-options");
      const spacer = document.querySelector("#item-spacer");
      const trigger = document.querySelector("[role=combobox]");
      const clear = document.querySelector("[aria-label='Clear selections']");
      let selectedValue = "";
      spacer.style.height = (items.length * 28) + "px";
      function render() {
        const first = Math.floor(popup.scrollTop / 28);
        spacer.replaceChildren();
        items.slice(first, first + 6).forEach((value, offset) => {
          const option = document.createElement("div");
          option.setAttribute("role", "listitem");
          option.setAttribute("aria-selected", String(value === selectedValue));
          option.textContent = value;
          option.style.cssText = "position:absolute;top:" +
            ((first + offset) * 28) + "px;height:28px;left:0;right:0";
          spacer.appendChild(option);
        });
      }
      popup.addEventListener("scroll", render);
      popup.addEventListener("click", event => {
        const option = event.target.closest("[role=listitem]");
        if (!option) return;
        selectedValue = option.textContent;
        trigger.textContent = selectedValue;
        trigger.setAttribute("aria-expanded", "false");
        render();
        popup.style.display = "none";
      });
      trigger.addEventListener("click", () => {
        const open = trigger.getAttribute("aria-expanded") !== "true";
        trigger.setAttribute("aria-expanded", String(open));
        popup.style.display = open ? "block" : "none";
        if (open) render();
      });
      clear.addEventListener("click", () => {
        selectedValue = "";
        trigger.textContent = "All";
        render();
      });
      render();
    </script>
  `;
  const coordinator = {
    async resolve({ phase, filters }) {
      if (phase === "filter2") {
        return { status: "unsupported", detail: "", filters: [], coordinated: true };
      }
      const item = filters.find((filter) => filter.name === "Item");
      return {
        status: "ready",
        detail: "",
        coordinated: true,
        eligibleFilterCount: 1,
        targetCount: 1,
        filters: [{ index: item.index, name: item.name, value: "Item 20" }],
      };
    },
  };
  try {
    for (const overflow of ["auto", "hidden"]) {
      const page = await browser.newPage();
      await page.setContent(pageHtml(overflow));
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Fill Rate by Item", sourceIndex: -1, selector: null },
        dashboardName: "Dashboard A",
        dashboardIndex: 0,
        filterScenarioCoordinator: coordinator,
        requirements: ["filters"],
        workflowPhases: ["filterScenarios"],
        screenshotDirectory: temporaryDirectory,
        relativeDirectory: "screenshots/dashboard-0/tab-0",
        agent: { async ai() { throw new Error("Missing credentials"); } },
        captureDom: async () => ({}),
        settleMs: 1,
      });

      assert.equal(workflow.executionCompleted, true);
      assert.equal(await page.locator("[role=combobox]").innerText(), "Item 20");
      assert.equal(
        workflow.workflowEvidence.find((item) => item.scenarioName === "Filter 1 only")
          .executionStatus,
        "completed",
        `overflow-y: ${overflow}`,
      );
      assert.ok(!workflow.stages.some((stage) => stage.status === "failed"));
      await page.close();
    }
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

async function captureHierarchyHeaders(page, requirements) {
  const dom = {};
  if (requirements.includes("columnHeaders")) {
    dom.columnHeaders = await page.locator("[role='columnheader']").allTextContents();
  }
  if (requirements.includes("rowHeaders")) {
    dom.rowHeaders = await page.locator("[role='rowheader']").allTextContents();
  }
  return dom;
}

test("preserves slicers when recording the starting state after rendering", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div id="report-loader" class="loading">Loading your report...</div>
      <script>
        window.renderedAt = 0;
        window.clearAt = 0;
        setTimeout(() => {
          document.querySelector("#report-loader").remove();
          const visual = document.createElement("div");
          visual.className = "visualContainer";
          visual.innerHTML = '<div class="slicerContainer"><button aria-label="Clear selections"></button><input type="checkbox"></div>';
          visual.querySelector("button").addEventListener("click", () => {
            window.clearAt = Date.now();
          });
          document.body.appendChild(visual);
          window.renderedAt = Date.now();
        }, 700);
      </script>
    `);
    const readiness = await waitForReportRender(page, 100, 5_000);
    assert.equal(readiness.ready, true, readiness.detail);
    assert.equal(readiness.visibleVisualCount, 1);
    assert.equal(readiness.loadingIndicatorCount, 0);

    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-render-ready-"));
    try {
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Delayed report", sourceIndex: -1, selector: null },
        dashboardName: "Dashboard A",
        requirements: ["filters"],
        workflowPhases: [],
        screenshotDirectory: temporaryDirectory,
        relativeDirectory: "screenshots/dashboard-0/tab-0",
        agent: { async ai() { throw new Error("Missing credentials"); } },
        captureDom: async () => {
          assert.equal(await page.locator("#report-loader").count(), 0);
          return {};
        },
        settleMs: 100,
      });
      assert.equal(workflow.status, "completed");
      assert.equal(await page.evaluate(() => window.clearAt), 0);
    } finally {
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  } finally {
    await browser.close();
  }
});

test("clears available slicers and waits for the report to settle", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <style>
        .visualContainer { position: relative; }
        .click-blocker {
          position: absolute;
          inset: 0;
          z-index: 10;
        }
      </style>
      <div class="visualContainer">
        <div class="slicerContainer">
          <button id="clear" aria-label="Clear selections"></button>
          <input id="selection" type="checkbox" checked>
          <span id="state">Selected</span>
        </div>
        <div class="click-blocker"></div>
      </div>
      <script>
        window.clearSettled = false;
        document.querySelector("#clear").addEventListener("click", () => {
          setTimeout(() => {
            document.querySelector("#selection").checked = false;
            document.querySelector("#state").textContent = "All";
            window.clearSettled = true;
          }, 50);
        });
      </script>
    `);

    const result = await clearAvailableSlicerSelections(page, 100, 5_000);
    assert.deepEqual(result, {
      clearSelectionClicks: 1,
      clearedSlicerIndices: [0],
      clearedSlicerNames: [],
      renderSettled: true,
    });
    assert.equal(await page.locator("#selection").isChecked(), false);
    assert.equal(await page.evaluate(() => window.clearSettled), true);
  } finally {
    await browser.close();
  }
});

test("uses Midscene to clear selected slicers before returning", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Relative Time</div>
          <button role="combobox">Previous Week</button>
        </div>
      </div>
    `);
    const prompts = [];
    const agent = {
      async ai(prompt) {
        prompts.push(prompt);
        await page.locator("[role='combobox']").evaluate((control) => {
          control.textContent = "All";
        });
      },
    };

    const result = await clearAvailableSlicerSelections(page, 100, 5_000, agent);

    assert.deepEqual(result, {
      clearSelectionClicks: 1,
      clearedSlicerIndices: [],
      clearedSlicerNames: ["Relative Time"],
      renderSettled: true,
    });
    assert.match(prompts[0], /Relative Time/);
    assert.match(prompts[0], /Previous Week/);
    assert.match(prompts[0], /Clear selections/);
    assert.equal(await page.getByRole("combobox").innerText(), "All");
  } finally {
    await browser.close();
  }
});

test("falls back to Playwright when Midscene model credentials are missing", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Relative Time</div>
          <button id="clear" aria-label="Clear selections"></button>
          <button role="combobox" id="selection">Previous Week</button>
        </div>
      </div>
      <script>
        window.clearSettled = false;
        document.querySelector("#clear").addEventListener("click", () => {
          setTimeout(() => {
            document.querySelector("#selection").textContent = "All";
            window.clearSettled = true;
          }, 50);
        });
      </script>
    `);
    const agent = {
      async ai() {
        throw new Error(
          "Missing credentials. Please pass an apiKey or set OPENAI_API_KEY.",
        );
      },
    };

    const result = await clearAvailableSlicerSelections(page, 100, 5_000, agent);

    assert.deepEqual(result, {
      clearSelectionClicks: 1,
      clearedSlicerIndices: [0],
      clearedSlicerNames: [],
      renderSettled: true,
      fallback: {
        from: "midscene",
        to: "playwright",
        reason: "Midscene model credentials are unavailable.",
      },
    });
    assert.equal(await page.getByRole("combobox").innerText(), "All");
    assert.equal(await page.evaluate(() => window.clearSettled), true);
  } finally {
    await browser.close();
  }
});

test("does not hide non-credential errors from Midscene slicer clearing", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Relative Time</div>
          <button id="clear" aria-label="Clear selections"></button>
          <button role="combobox">Previous Week</button>
        </div>
      </div>
      <script>
        window.clearClicks = 0;
        document.querySelector("#clear").addEventListener("click", () => {
          window.clearClicks += 1;
        });
      </script>
    `);
    const agent = {
      async ai() {
        throw new Error("Midscene action timed out.");
      },
    };

    await assert.rejects(
      clearAvailableSlicerSelections(page, 100, 5_000, agent),
      /Midscene action timed out/,
    );
    assert.equal(await page.evaluate(() => window.clearClicks), 0);
  } finally {
    await browser.close();
  }
});

test("preserves slicers and continues independent workflow phases", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-clear-recovery-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <style>
        .visualContainer { position: relative; width: 320px; height: 110px; margin: 8px; }
        #clear-blocker { position: absolute; inset: 0; z-index: 2; background: transparent; }
      </style>
      <div class="visualContainer">
        <div class="slicerContainer">
          <button aria-label="Clear selections" id="clear-first"></button>
          <button role="combobox">All</button>
        </div>
      </div>
      <div class="visualContainer">
        <div class="slicerContainer">
          <button aria-label="Clear selections" id="clear-second"></button>
          <button role="combobox">All</button>
          <div id="clear-blocker"></div>
        </div>
      </div>
      <div class="visualContainer" data-visual-id="workflow-hierarchy">
        <div id="hierarchy-level">Level 1</div>
        <div role="columnheader">Category 1</div>
        <div role="rowheader">Store 1</div>
        <button aria-label="Drill up" disabled>Drill up</button>
        <button aria-label="Go to the next level in the hierarchy" id="drill">
          Go to next level
        </button>
      </div>
      <script>
        window.clearClicks = 0;
        document.querySelector("#clear-first").addEventListener("click", () => {
          window.clearClicks += 1;
        });
        document.querySelector("#clear-second").addEventListener("click", () => {
          window.clearClicks += 1;
        });
        document.querySelector("#drill").addEventListener("click", (event) => {
          document.querySelector("#hierarchy-level").textContent = "Level 2";
          document.querySelector("[role=columnheader]").textContent = "Category 2";
          document.querySelector("#clear-blocker").remove();
          event.currentTarget.disabled = true;
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Clear recovery", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders"],
      workflowPhases: ["drillDown"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      captureDom: async (currentPage) => ({
        columnHeaders: await currentPage.locator("[role='columnheader']").allTextContents(),
      }),
      settleMs: 1,
    });

    const initialEvidence = workflow.workflowEvidence.find(
      (item) => item.scenarioName === "Initial dashboard state",
    );
    assert.equal(initialEvidence.executionStatus, "completed");
    assert.match(initialEvidence.detail, /selections were preserved/i);
    assert.equal(await page.evaluate(() => window.clearClicks), 0);
    assert.ok(workflow.stateSnapshots.some(
      (snapshot) => snapshot.state === "workflow-drill_down-1",
    ));
    assert.ok(workflow.stateSnapshots.some(
      (snapshot) => snapshot.state === "workflow-final-interaction-state",
    ));
    assert.equal(workflow.stages.find(
      (stage) => stage.stage === "drill_down" && stage.successfulSteps,
    ).successfulSteps, 1);
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("captures every drill-down level and only the final expansion level", async () => {
  const browser = await chromium.launch({ headless: true });

  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-workflow-"));
  try {
    const page = await browser.newPage();
    await page.route("http://workflow.test/**", (route) =>
      route.fulfill({ contentType: "text/html", body: fixture }),
    );
    await page.goto("http://workflow.test/report");
    const agent = {
      async ai() {
        throw new Error("Missing credentials");
      },
    };
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Inventory", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["filters", "visuals", "rowHeaders"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent,
      captureDom: async (currentPage, requested) =>
        captureHierarchyHeaders(currentPage, requested),
      settleMs: 1,
    });

    assert.equal(
      workflow.status,
      "incomplete",
      JSON.stringify({
        stages: workflow.stages,
        filters: workflow.workflowEvidence.filter((item) =>
          item.scenarioName === "Filter 1 only" ||
          item.scenarioName === "Filter 1 plus Filter 2",
        ),
      }),
    );
    assert.equal(
      workflow.stages.find(
        (stage) => stage.stage === "hierarchy_expansion_final_data_export",
      )?.status,
      "Unable to Verify",
    );
    assert.ok(workflow.stages.some((stage) =>
      stage.stage === "hierarchy_expansion" && stage.status === "completed",
    ));
    assert.ok(workflow.stages.some((stage) =>
      stage.stage === "drill_down" && stage.status === "completed",
    ));
    const drillStage = workflow.stages.find(
      (stage) => stage.stage === "drill_down" && stage.successfulSteps,
    );
    assert.equal(drillStage.successfulSteps, 2);
    const drillSnapshots = workflow.stateSnapshots.filter(
      (snapshot) => /^workflow-drill_down-\d+$/.test(snapshot.state),
    );
    assert.deepEqual(
      drillSnapshots.map((snapshot) => snapshot.state),
      ["workflow-drill_down-1", "workflow-drill_down-2"],
    );
    for (const snapshot of drillSnapshots) {
      assert.ok(snapshot.screenshot?.path);
      assert.ok(fs.existsSync(path.join(temporaryDirectory, path.basename(snapshot.screenshot.path))));
      assert.equal(snapshot.dom.columnHeaders.length, 1);
      assert.deepEqual(snapshot.dom.rowHeaders, ["Row level 0"]);
    }
    const expansionSnapshots = workflow.stateSnapshots.filter(
      (snapshot) => /^workflow-hierarchy_expansion-\d+$/.test(snapshot.state),
    );
    assert.deepEqual(
      expansionSnapshots.map((snapshot) => snapshot.state),
      ["workflow-hierarchy_expansion-2"],
    );
    for (const snapshot of expansionSnapshots) {
      assert.ok(snapshot.screenshot?.path);
      assert.ok(fs.existsSync(
        path.join(temporaryDirectory, path.basename(snapshot.screenshot.path)),
      ));
      assert.equal(snapshot.dom.columnHeaders.length, 1);
      assert.equal(snapshot.dom.rowHeaders.length, 1);
    }
    assert.deepEqual(
      expansionSnapshots.map((snapshot) => snapshot.dom.rowHeaders),
      [["Row level 2"]],
    );
    const finalWorkflowState = workflow.stateSnapshots.find(
      (snapshot) => snapshot.state === "workflow-final-interaction-state",
    );
    assert.deepEqual(finalWorkflowState.dom.rowHeaders, ["Row level 2"]);
    for (const snapshot of workflow.stateSnapshots) {
      if (
        snapshot !== finalWorkflowState &&
        !/^workflow-(drill_down|hierarchy_expansion)-\d+$/.test(snapshot.state)
      ) {
        assert.equal(snapshot.dom.rowHeaders, undefined, snapshot.state);
      }
    }
    assert.deepEqual(
      await page.evaluate(() => window.hierarchyActions),
      ["drill-up", "next-level", "next-level", "drill-up", "drill-up", "expand-all", "expand-all"],
    );
    assert.equal(
      workflow.stateSnapshots.some((snapshot) => snapshot.state === "workflow-final-expanded-hierarchy"),
      false,
    );
    const filterEvidence = workflow.workflowEvidence.filter(
      (item) => item.scenarioName === "Filter 1 only" ||
        item.scenarioName === "Filter 1 plus Filter 2",
    );
    assert.equal(workflow.filterScenarioScreenshots, 2);
    assert.equal(filterEvidence.length, 2);
    assert.deepEqual(filterEvidence[0].selectedFilters, [
      filterEvidence[1].selectedFilters[0],
    ]);
    assert.equal(filterEvidence[1].selectedFilters.length, 2);
    assert.equal(filterEvidence[0].executionStatus, "completed");
    assert.equal(filterEvidence[1].executionStatus, "completed");
    for (const evidence of filterEvidence) {
      assert.ok(fs.existsSync(path.join(temporaryDirectory, path.basename(evidence.screenshotPath))));
    }
    const finalState = await page.evaluate(() => ({
      facility: document.querySelectorAll(".slicerContainer [aria-haspopup='listbox']")[0].textContent,
      timeSelection: [...document.querySelectorAll("input[name=time]")]
        .find((option) => option.checked)?.value || "",
      clearClicks: window.clearClicks,
      unsupportedClearClicks: window.unsupportedClearClicks,
    }));
    assert.deepEqual(finalState, {
      facility: "Grand Rapids",
      timeSelection: "Fiscal Period",
      clearClicks: 2,
      unsupportedClearClicks: 0,
    });
    assert.equal(workflow.stateSnapshots.filter((snapshot) =>
      snapshot.state === "workflow-filter-1-only" ||
      snapshot.state === "workflow-filter-1-plus-filter-2",
    ).length, 2);
    const finalEvidence = workflow.workflowEvidence.find(
      (item) => item.scenarioName === "Final interaction state",
    );
    assert.equal(finalEvidence.executionStatus, "completed");
    assert.equal(finalEvidence.screenshotPath, "");
    const initialEvidence = workflow.workflowEvidence.find(
      (item) => item.scenarioName === "Initial dashboard state",
    );
    assert.equal(initialEvidence.screenshotPath, "");
    assert.equal(
      workflow.stateSnapshots.find((snapshot) => snapshot.state === "workflow-initial").screenshot,
      null,
    );
    const finalSnapshot = workflow.stateSnapshots.find((snapshot) =>
      snapshot.state === "workflow-final-interaction-state",
    );
    assert.equal(finalSnapshot.screenshot, null);
    assert.ok(!fs.readdirSync(temporaryDirectory).some((filename) =>
      /workflow-\d{3}-(initial|final-interaction-state)\.png$/.test(filename),
    ));
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("drills down, returns to top, then saves only the final expansion screenshot", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-seven-level-expansion-"));
  const preparationEvents = [];
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" data-visual-id="five-level-hierarchy">
        <div role="grid">
          <div id="level">Level 0</div>
          <div role="columnheader">Category 0</div>
          <div role="rowheader">Row 0</div>
        </div>
        <button id="next" aria-label="Go to next level">Go to next level</button>
        <button id="up" aria-label="Drill up" disabled>Drill up</button>
        <button id="expand" aria-label="Expand all down one level in the hierarchy">
          Expand
        </button>
      </div>
      <script>
        let drillLevel = 0;
        let expansionLevel = 0;
        window.actionOrder = [];
        const next = document.querySelector("#next");
        const up = document.querySelector("#up");
        const expand = document.querySelector("#expand");
        next.addEventListener("click", () => {
          drillLevel += 1;
          window.actionOrder.push("down-" + drillLevel);
          document.querySelector("#level").textContent = "Drill level " + drillLevel;
          document.querySelector("[role=columnheader]").textContent = "Drill category " + drillLevel;
          document.querySelector("[role=rowheader]").textContent = "Drill row " + drillLevel;
          next.disabled = drillLevel >= 2;
          if (drillLevel >= 2) {
            document.querySelector(".visualContainer").removeAttribute("data-visual-id");
            next.setAttribute("aria-label", "At the lowest level of data");
            next.textContent = "At the lowest level of data";
          }
          up.disabled = false;
        });
        up.addEventListener("click", () => {
          window.actionOrder.push("up-" + drillLevel);
          drillLevel -= 1;
          document.querySelector("#level").textContent = "Top level " + drillLevel;
          document.querySelector("[role=columnheader]").textContent = "Top category " + drillLevel;
          document.querySelector("[role=rowheader]").textContent = "Top row " + drillLevel;
          up.disabled = drillLevel === 0;
          next.disabled = false;
          next.setAttribute("aria-label", "Go to next level");
          next.textContent = "Go to next level";
        });
        expand.addEventListener("click", () => {
          expansionLevel += 1;
          window.actionOrder.push("expand-" + expansionLevel);
          window.expansionStarted = true;
          document.querySelector("#level").textContent = "Expanded level " + expansionLevel;
          document.querySelector("[role=columnheader]").textContent = "Expanded category " + expansionLevel;
          document.querySelector("[role=rowheader]").textContent = "Row " + expansionLevel;
          expand.disabled = expansionLevel >= 7;
          if (expansionLevel >= 7) {
            const leaf = document.createElement("button");
            leaf.disabled = true;
            leaf.setAttribute("aria-label", "At the lowest level of data");
            leaf.textContent = "At the lowest level of data";
            expand.remove();
            document.querySelector(".visualContainer").appendChild(leaf);
          }
        });

      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Five levels", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown", "hierarchyExpansion"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      restoreReportView: async () => {
        preparationEvents.push("reset");
        return { status: "reset", stable: true };
      },
      clearSlicersAfterReportReset: async () => {
        preparationEvents.push("clear");
        return { clearSelectionClicks: 0, renderSettled: true };
      },
      captureDom: async (currentPage) => ({
        columnHeaders: await currentPage.locator("[role=columnheader]").allTextContents(),
        rowHeaders: await currentPage.locator("[role=rowheader]").allTextContents(),
      }),
      settleMs: 1,
    });

    const expansionSnapshots = workflow.stateSnapshots.filter(
      (snapshot) => /^workflow-hierarchy_expansion-\d+$/.test(snapshot.state),
    );
    assert.equal(expansionSnapshots.length, 1);
    assert.deepEqual(preparationEvents, []);
    assert.deepEqual(
      await page.evaluate(() => window.actionOrder),
      [
        "down-1",
        "down-2",
        "up-2",
        "up-1",
        "expand-1",
        "expand-2",
        "expand-3",
        "expand-4",
        "expand-5",
        "expand-6",
        "expand-7",
      ],
    );
    const expansionStage = workflow.stages.find(
      (stage) => stage.stage === "hierarchy_expansion" && stage.successfulSteps !== undefined,
    );
    assert.equal(expansionStage.status, "completed");
    assert.equal(expansionStage.successfulSteps, 7);
    assert.equal(expansionStage.stopReason, "no_more_levels");
    assert.equal(await page.evaluate(() => window.expansionStarted), true);
    assert.deepEqual(
      expansionSnapshots.map((snapshot) => snapshot.state),
      ["workflow-hierarchy_expansion-7"],
    );
    assert.deepEqual(
      expansionSnapshots.map((snapshot) => Boolean(snapshot.screenshot?.path)),
      [true],
    );
    assert.deepEqual(
      expansionSnapshots.map((snapshot) => snapshot.dom.rowHeaders),
      [["Row 7"]],
    );
    const screenshots = fs.readdirSync(temporaryDirectory)
      .filter((name) => name.endsWith(".png"));
    const expansionScreenshots = screenshots
      .filter((name) => /hierarchy_expansion-\d+\.png$/.test(name))
      .sort();
    assert.deepEqual(
      expansionScreenshots.map((name) =>
        Number(name.match(/hierarchy_expansion-(\d+)\.png$/)?.[1]),
      ),
      [7],
    );
    assert.equal(
      workflow.stages.find((stage) => stage.stage === "hierarchy_expansion_final_capture")
        ?.status,
      "completed",
    );
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

  test("exports only the verified final hierarchy level with Data with current layout", async () => {
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ acceptDownloads: true });
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-final-hierarchy-export-"));
    const step = { action: "execute_qa_workflow", target: "report_page" };
    const watchdog = createScenarioWatchdog([step], {
      workflowPhases: ["hierarchyExpansion"],
    });
    try {
      const page = await context.newPage();
      await page.setContent(hierarchyExportPage({ exportMenuDelayMs: 50 }));
      assert.equal(watchdog.validateInitialDom({ valid: true }), true);
      watchdog.startExecution();
      watchdog.authorizeStep(0, step);
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Hierarchy page", sourceIndex: -1, selector: null },
        dashboardName: "Dashboard A",
        requirements: ["columnHeaders", "rowHeaders"],
        workflowPhases: ["hierarchyExpansion"],
        screenshotDirectory: temporaryDirectory,
        relativeDirectory: "screenshots/dashboard-0/tab-0",
        actionGate: {
          authorizeWorkflowAction: (...args) => watchdog.authorizeWorkflowAction(...args),
          getWorkflowActionGuidance: (...args) => watchdog.getWorkflowActionGuidance(...args),
          recordWorkflowAction: (...args) => watchdog.recordWorkflowAction(...args),
        },
        captureDom: async () => ({
          columnHeaders: await page.locator("[role=columnheader]").allTextContents(),
          rowHeaders: await page.locator("[role=rowheader]").allTextContents(),
        }),
        settleMs: 1,
      });

      const finalSnapshot = workflow.stateSnapshots.find(
        (snapshot) => snapshot.state === "workflow-hierarchy_expansion-2",
      );
      assert.equal(finalSnapshot.dataExport.status, "exported", finalSnapshot.dataExport.detail);
      assert.equal(finalSnapshot.dataExport.format, "Data with current layout");
      assert.equal(
        finalSnapshot.dataExport.relativePath,
        "screenshots/dashboard-0/tab-0/hierarchy-final-current-layout.xlsx",
      );
      assert.equal(
        fs.existsSync(path.join(temporaryDirectory, "hierarchy-final-current-layout.xlsx")),
        true,
      );
      assert.deepEqual(
        await page.evaluate(() => window.exportEvents),
        ["expand-1", "expand-2", "export-2-current-layout"],
      );
      assert.deepEqual(
        await page.evaluate(() => window.selectedExportFormats),
        ["current-layout"],
      );
      assert.equal(
        workflow.stages.find((stage) => stage.stage === "hierarchy_expansion_final_data_export")
          ?.status,
        "completed",
      );
      assert.equal(
        watchdog.recordStep(0, "completed", "Final-level export completed.", {
          workflow_completed: workflow.executionCompleted,
        }),
        true,
      );
      const watchdogResult = watchdog.finish({ valid: true });
      assert.ok(watchdogResult.workflowActions.some(
        (action) =>
          action.action === "export_hierarchy_data" &&
          action.outcome === "completed" &&
          action.evidence.requested_format === "Data with current layout",
      ));
    } finally {
      await context.close();
      await browser.close();
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  test("captures export-dialog evidence when the current-layout download does not start", async () => {
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ acceptDownloads: true });
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-export-timeout-evidence-"));
    try {
      const page = await context.newPage();
      await page.setContent(hierarchyExportPage({ startDownload: false }));
      const originalWaitForEvent = page.waitForEvent.bind(page);
      page.waitForEvent = async (eventName, options) => {
        if (eventName === "download") {
          assert.equal(options?.timeout, 600_000);
          await page.waitForFunction(
            () => window.exportEvents.some((event) => event.startsWith("export-")),
          );
          await page.waitForTimeout(10);
          const error = new Error("test download event timeout");
          error.name = "TimeoutError";
          throw error;
        }
        return originalWaitForEvent(eventName, options);
      };
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Hierarchy page", sourceIndex: -1, selector: null },
        dashboardName: "Dashboard A",
        requirements: ["columnHeaders", "rowHeaders"],
        workflowPhases: ["hierarchyExpansion"],
        screenshotDirectory: temporaryDirectory,
        relativeDirectory: "screenshots/dashboard-0/tab-0",
        captureDom: async () => ({
          columnHeaders: await page.locator("[role=columnheader]").allTextContents(),
          rowHeaders: await page.locator("[role=rowheader]").allTextContents(),
        }),
        settleMs: 1,
      });

      const finalSnapshot = workflow.stateSnapshots.find(
        (snapshot) => snapshot.state === "workflow-hierarchy_expansion-2",
      );
      assert.equal(finalSnapshot.dataExport.status, "failed");
      assert.match(finalSnapshot.dataExport.detail, /did not provide the current-layout download within 600000ms/);
      assert.equal(finalSnapshot.dataExport.visibleDialogText, "");
      assert.match(finalSnapshot.dataExport.visibleExportStatusText, /Exporting data/i);
      assert.match(finalSnapshot.dataExport.detail, /Visible export status: Exporting data/i);
      assert.equal(
        finalSnapshot.dataExport.evidenceScreenshot,
        "screenshots/dashboard-0/tab-0/hierarchy-export-dialog-level-2.png",
      );
      assert.equal(
        fs.existsSync(path.join(temporaryDirectory, "hierarchy-export-dialog-level-2.png")),
        true,
      );
      assert.deepEqual(
        await page.evaluate(() => window.exportEvents),
        ["expand-1", "expand-2", "export-2-current-layout"],
      );
      assert.equal(
        await page.getByRole("status").isVisible(),
        true,
        "Leave Power BI's in-progress export status visible after the download wait expires.",
      );
    } finally {
      await context.close();
      await browser.close();
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  test("captures export-dialog evidence when current-layout format is not exposed", async () => {
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ acceptDownloads: true });
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-export-dialog-evidence-"));
    try {
      const page = await context.newPage();
      await page.setContent(hierarchyExportPage({ showCurrentLayoutOption: false }));
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Hierarchy page", sourceIndex: -1, selector: null },
        dashboardName: "Dashboard A",
        requirements: ["columnHeaders", "rowHeaders"],
        workflowPhases: ["hierarchyExpansion"],
        screenshotDirectory: temporaryDirectory,
        relativeDirectory: "screenshots/dashboard-0/tab-0",
        captureDom: async () => ({
          columnHeaders: await page.locator("[role=columnheader]").allTextContents(),
          rowHeaders: await page.locator("[role=rowheader]").allTextContents(),
        }),
        settleMs: 1,
      });

      const finalSnapshot = workflow.stateSnapshots.find(
        (snapshot) => snapshot.state === "workflow-hierarchy_expansion-2",
      );
      assert.equal(finalSnapshot.dataExport.status, "unavailable");
      assert.match(finalSnapshot.dataExport.detail, /could not find a visible option labeled Data with current layout/i);
      assert.match(finalSnapshot.dataExport.visibleDialogText, /Summarized data/);
      assert.doesNotMatch(finalSnapshot.dataExport.visibleDialogText, /Data with current layout/);
      assert.equal(
        finalSnapshot.dataExport.evidenceScreenshot,
        "screenshots/dashboard-0/tab-0/hierarchy-export-dialog-level-2.png",
      );
      assert.equal(
        fs.existsSync(path.join(temporaryDirectory, "hierarchy-export-dialog-level-2.png")),
        true,
      );
      assert.deepEqual(await page.evaluate(() => window.exportEvents), ["expand-1", "expand-2"]);
    } finally {
      await context.close();
      await browser.close();
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  test("marks the final hierarchy export unable to verify when Power BI does not offer Export data", async () => {
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ acceptDownloads: true });
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-export-unavailable-"));
    try {
      const page = await context.newPage();
      await page.setContent(hierarchyExportPage({ showExportItem: false }));
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Hierarchy page", sourceIndex: -1, selector: null },
        dashboardName: "Dashboard A",
        requirements: ["columnHeaders", "rowHeaders"],
        workflowPhases: ["hierarchyExpansion"],
        screenshotDirectory: temporaryDirectory,
        relativeDirectory: "screenshots/dashboard-0/tab-0",
        captureDom: async () => ({
          columnHeaders: await page.locator("[role=columnheader]").allTextContents(),
          rowHeaders: await page.locator("[role=rowheader]").allTextContents(),
        }),
        settleMs: 1,
      });

      const finalSnapshot = workflow.stateSnapshots.find(
        (snapshot) => snapshot.state === "workflow-hierarchy_expansion-2",
      );
      assert.equal(finalSnapshot.dataExport.status, "unavailable");
      assert.match(finalSnapshot.dataExport.detail, /did not show a visible Export data menu item/i);
      assert.equal(
        workflow.stages.find((stage) => stage.stage === "hierarchy_expansion_final_data_export")
          ?.status,
        "Unable to Verify",
      );
      assert.deepEqual(await page.evaluate(() => window.exportEvents), ["expand-1", "expand-2"]);
      assert.equal(
        fs.existsSync(path.join(temporaryDirectory, "hierarchy-final-current-layout.xlsx")),
        false,
      );
    } finally {
      await context.close();
      await browser.close();
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  test("does not export hierarchy data when the terminal expansion cannot be verified", async () => {
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ acceptDownloads: true });
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-export-unverified-terminal-"));
    try {
      const page = await context.newPage();
      await page.setContent(hierarchyExportPage({ terminalSignal: false }));
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Hierarchy page", sourceIndex: -1, selector: null },
        dashboardName: "Dashboard A",
        requirements: ["columnHeaders", "rowHeaders"],
        workflowPhases: ["hierarchyExpansion"],
        screenshotDirectory: temporaryDirectory,
        relativeDirectory: "screenshots/dashboard-0/tab-0",
        captureDom: async () => ({
          columnHeaders: await page.locator("[role=columnheader]").allTextContents(),
          rowHeaders: await page.locator("[role=rowheader]").allTextContents(),
        }),
        settleMs: 1,
      });

      assert.equal(
        workflow.stateSnapshots.some((snapshot) => snapshot.dataExport),
        false,
      );
      assert.equal(
        workflow.stages.some((stage) => stage.stage === "hierarchy_expansion_final_data_export"),
        false,
      );
      assert.deepEqual(
        await page.evaluate(() =>
          window.exportEvents.filter((event) => event.startsWith("export-")),
        ),
        [],
      );
    } finally {
      await context.close();
      await browser.close();
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

test("skips hierarchy actions when the report-wide reset is unconfirmed", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-workflow-"));
  try {
    const page = await browser.newPage();
    await page.route("http://workflow.test/**", (route) =>
      route.fulfill({ contentType: "text/html", body: fixture }),
    );
    await page.goto("http://workflow.test/report");
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Inventory", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown"],
      hierarchyReset: { status: "unavailable", detail: "Reset control was not found." },
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      captureDom: async (currentPage) => ({
        columnHeaders: await currentPage.locator("[role='columnheader']").allTextContents(),
        rowHeaders: [],
      }),
      settleMs: 1,
    });

    assert.equal(
      workflow.stages.find((stage) => stage.stage === "drill_down").stopReason,
      "report_reset_not_confirmed",
    );
    assert.equal(
      workflow.stages.find((stage) => stage.stage === "report_view_reset_before_hierarchy").status,
      "Unable to Verify",
    );
    assert.equal(
      workflow.stateSnapshots.some((snapshot) => /^workflow-drill_down-\d+$/.test(snapshot.state)),
      false,
    );
    assert.equal(
      await page.locator("#level").textContent(),
      "Drill level 2; expand level 0",
    );
    assert.deepEqual(await page.evaluate(() => window.hierarchyActions), []);
    assert.equal(workflow.status, "incomplete");
    assert.equal(workflow.executionCompleted, true);
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("waits for a delayed hierarchy control to become actionable", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-hierarchy-click-delay-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <style>
        @keyframes settle-hierarchy-control {
          from { transform: translateX(0); }
          to { transform: translateX(30px); }
        }
        .visualContainer:hover button {
          animation: settle-hierarchy-control 2.5s linear forwards;
        }
      </style>
      <div class="visualContainer" data-visual-id="delayed-hierarchy">
        <div id="hierarchy-level">Level 1</div>
        <div role="columnheader">Category 1</div>
        <div role="rowheader">Store 1</div>
        <button aria-label="Drill up" disabled>Drill up</button>
        <button aria-label="Go to next level">Go to next level</button>
      </div>
      <script>
        document.querySelector("[aria-label='Go to next level']").addEventListener("click", event => {
          document.querySelector("#hierarchy-level").textContent = "Level 2";
          document.querySelector("[role=columnheader]").textContent = "Category 2";
          event.currentTarget.disabled = true;
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Delayed hierarchy", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      captureDom: async () => ({
        columnHeaders: await page.locator("[role='columnheader']").allTextContents(),
        rowHeaders: await page.locator("[role='rowheader']").allTextContents(),
      }),
      settleMs: 1,
    });

    assert.equal(workflow.status, "completed", JSON.stringify(workflow.stages));
    const drillStage = workflow.stages.find(
      (stage) => stage.stage === "drill_down" && stage.successfulSteps,
    );
    assert.equal(drillStage.successfulSteps, 1);
    assert.equal(await page.locator("#hierarchy-level").innerText(), "Level 2");
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("finishes workflow execution when hierarchy checks are unsupported", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-unsupported-hierarchy-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" aria-label="Summary visual" role="group">
        <div>Summary visual</div>
      </div>
      <button id="unrelated-drill" aria-label="Go to next level">Drill</button>
      <script>
        window.unrelatedDrillClicks = 0;
        document.querySelector("#unrelated-drill").addEventListener("click", () => {
          window.unrelatedDrillClicks += 1;
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "No hierarchy", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["rowHeaders"],
      workflowPhases: ["drillDown", "hierarchyExpansion"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      captureDom: async () => ({
        visuals: [{ title: "Summary visual" }],
        rowHeaders: [{ text: "Store", associatedVisual: "Summary visual" }],
      }),
      settleMs: 1,
    });

    assert.equal(workflow.executionCompleted, true);
    assert.equal(workflow.status, "incomplete");
    assert.equal(await page.evaluate(() => window.unrelatedDrillClicks), 0);
    assert.ok(workflow.stages.some(
      (stage) => stage.stage === "drill_down" && stage.status === "Unable to Verify",
    ), JSON.stringify(workflow.stages));
    assert.ok(workflow.stages.some(
      (stage) => stage.stage === "hierarchy_expansion" && stage.status === "skipped",
    ));
    assert.ok(workflow.stateSnapshots.some(
      (snapshot) => snapshot.state === "workflow-final-interaction-state",
    ));
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("stops after an unverified hierarchy action and permits one final capture", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-unverified-hierarchy-"));
  const step = { action: "execute_qa_workflow", target: "report_page" };
  const watchdog = createScenarioWatchdog([step], { workflowPhases: ["drillDown"] });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" data-visual-id="unverified-hierarchy">
        <div role="columnheader">Category</div>
        <div role="rowheader">Store</div>
        <button aria-label="Drill up" disabled>Drill up</button>
        <button aria-label="Go to next level">Go to next level</button>
      </div>
      <script>
        let clickCount = 0;
        document.querySelector("[aria-label='Go to next level']").addEventListener("click", event => {
          clickCount += 1;
          event.currentTarget.dataset.clickCount = String(clickCount);
        });
      </script>
    `);
    assert.equal(watchdog.validateInitialDom({ valid: true }), true);
    watchdog.startExecution();
    watchdog.authorizeStep(0, step);
    const recoveryEvents = [];
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Last Week Service Levels", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      actionGate: {
        authorizeWorkflowAction: (...args) => watchdog.authorizeWorkflowAction(...args),
        getWorkflowActionGuidance: (...args) =>
          watchdog.getWorkflowActionGuidance(...args),
        recordWorkflowAction: (...args) => watchdog.recordWorkflowAction(...args),
      },
      captureDom: async () => ({
        columnHeaders: await page.locator("[role='columnheader']").allTextContents(),
        rowHeaders: [],
      }),
      settleMs: 1,
    });

    assert.equal(workflow.executionCompleted, true);
    assert.equal(workflow.status, "incomplete");
    assert.equal(
      await page.locator("[aria-label='Go to next level']").getAttribute("data-click-count"),
      "1",
    );
    assert.ok(workflow.stages.some(
      (stage) => stage.stage === "drill_down" && stage.status === "Unable to Verify",
    ));
    assert.ok(workflow.stages.some(
      (stage) => stage.stage === "capture_final_state" && stage.status === "completed",
    ));
    assert.ok(workflow.workflowEvidence.some(
      (item) => item.scenarioName === "cumulative_filter_scenarios" &&
        item.executionStatus === "skipped",
    ));

    assert.equal(
      watchdog.recordStep(0, "completed", "Workflow stopped safely.", {
        workflow_completed: workflow.executionCompleted,
      }),
      true,
    );
    const watchdogResult = watchdog.finish({ valid: true });
    assert.equal(watchdogResult.status, "completed");
    assert.ok(watchdogResult.workflowActions.some(
      (action) => action.action === "drill_down" && action.outcome === "unverified",
    ));
    assert.ok(!watchdogResult.workflowActions.some(
      (action) => action.outcome === "incomplete",
    ));
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("targets a title-identified hierarchy visual without dataVisualId and verifies its state change", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-title-hierarchy-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" aria-label="Activity by Period">
        <div id="level">Fiscal Year</div>
        <div role="grid">
          <div role="columnheader">Fiscal Year</div>
          <div role="columnheader">Fiscal Period</div>
          <div role="rowheader" class="expandableCell">2022</div>
          <div role="gridcell" id="period">2022</div>
        </div>
        <button aria-label="Drill up" disabled>Drill up</button>
        <button id="drill" aria-label="Go to next level">Go to next level</button>
      </div>
      <script>
        window.drillClicks = 0;
        document.querySelector("#drill").addEventListener("click", event => {
          window.drillClicks += 1;
          document.querySelector("#level").textContent = "Fiscal Period";
          document.querySelector("#period").textContent = "202201";
          event.currentTarget.disabled = true;
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Retention", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      captureDom: async () => ({
        columnHeaders: await page.locator("[role='columnheader']").allTextContents(),
        rowHeaders: await page.locator("[role='rowheader']").allTextContents(),
      }),
      settleMs: 1,
    });

    assert.equal(await page.evaluate(() => window.drillClicks), 1);
    assert.ok(workflow.stateSnapshots.some(
      (snapshot) => snapshot.state === "workflow-drill_down-1" &&
        snapshot.screenshot?.path,
    ));
    assert.ok(workflow.workflowEvidence.some(
      (evidence) => evidence.scenarioName === "Drill-down level 1" &&
        evidence.visualName === "Activity by Period" &&
        evidence.executionStatus === "completed",
    ));
    assert.ok(workflow.stages.some(
      (stage) => stage.stage === "drill_down" && stage.level === 1 &&
        stage.status === "completed",
    ));
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("targets an unlabeled matrix by corroborated headers and ignores a generic grid", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-header-hierarchy-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" style="height: 400px">
        <div role="grid">
          <div role="columnheader">Customer</div>
          <div role="columnheader">Fiscal Year</div>
          <div role="columnheader" id="sales-header">Sales</div>
          <div role="rowheader" aria-expanded="true" id="hierarchy-row">2022</div>
          <div role="gridcell" id="hierarchy-cell">2022</div>
        </div>
      </div>
      <div class="visualContainer">
        <div role="grid">
          <div role="columnheader">Region</div>
          <div role="columnheader">Sales</div>
          <div role="rowheader">West</div>
          <div role="gridcell" id="generic-cell">10</div>
        </div>
      </div>
      <script>
        window.rowHeaderSelections = 0;
        window.genericCellSelections = 0;
        window.drillClicks = 0;
        const visual = document.querySelector(".visualContainer");
        document.querySelector("#hierarchy-row").addEventListener("click", () => {
          window.rowHeaderSelections += 1;
          document.querySelector("#hierarchy-row").setAttribute("aria-selected", "true");
          if (visual.querySelector("#drill")) return;
          const drillUp = document.createElement("button");
          drillUp.setAttribute("aria-label", "Drill up");
          drillUp.addEventListener("click", event => {
            document.querySelector("#sales-header").remove();
            event.currentTarget.disabled = true;
          });
          const drill = document.createElement("button");
          drill.id = "drill";
          drill.setAttribute("aria-label", "Go to next level");
          drill.textContent = "Go to next level";
          drill.addEventListener("click", event => {
            window.drillClicks += 1;
            document.querySelector("#hierarchy-row").textContent = "202201";
            event.currentTarget.disabled = true;
          });
          visual.append(drillUp, drill);
        });
        document.querySelector("#generic-cell").addEventListener("click", () => {
          window.genericCellSelections += 1;
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Report", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      captureDom: async () => ({
        columnHeaders: await page.locator("[role='columnheader']").allTextContents(),
        rowHeaders: await page.locator("[role='rowheader']").allTextContents(),
      }),
      settleMs: 1,
    });

    assert.equal(await page.evaluate(() => window.rowHeaderSelections), 1);
    assert.equal(await page.evaluate(() => window.genericCellSelections), 0);
    assert.equal(await page.evaluate(() => window.drillClicks), 1);
    assert.ok(workflow.stages.some(
      (stage) => stage.stage === "drill_down" && stage.level === 1 &&
        stage.status === "completed",
    ), JSON.stringify(workflow.stages));
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("selects a hierarchy row before resolving contextual drill controls and scopes them to the identified visual", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-contextual-drill-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" aria-label="Activity by Period">
        <div id="level">Fiscal Year</div>
        <div role="grid">
          <div role="columnheader">Fiscal Year</div>
          <div role="columnheader">Fiscal Period</div>
          <div role="rowheader" class="expandableCell" id="year">2022</div>
          <div role="gridcell" id="period">2022</div>
        </div>
      </div>
      <div class="visualContainer" aria-label="Unrelated visual">
        <button id="decoy" aria-label="Go to next level">Decoy drill</button>
      </div>
      <script>
        window.cellSelections = 0;
        window.targetDrillClicks = 0;
        window.decoyDrillClicks = 0;
        document.querySelector("#year").addEventListener("click", () => {
          window.cellSelections += 1;
          document.querySelector("#year").setAttribute("aria-selected", "true");
          if (!document.querySelector("#target-drill")) {
            const button = document.createElement("button");
            button.id = "target-drill";
            button.setAttribute("aria-label", "Go to next level");
            button.textContent = "Go to next level";
            button.addEventListener("click", event => {
              window.targetDrillClicks += 1;
              document.querySelector("#level").textContent = "Fiscal Period";
              document.querySelector("#period").textContent = "202201";
              event.currentTarget.disabled = true;
            });
            const visual = document.querySelector('[aria-label="Activity by Period"]');
            const drillUp = document.createElement("button");
            drillUp.setAttribute("aria-label", "Drill up");
            drillUp.disabled = true;
            visual.append(drillUp, button);
          }
        });
        document.querySelector("#decoy").addEventListener("click", () => {
          window.decoyDrillClicks += 1;
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Retention", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      captureDom: async () => ({
        columnHeaders: await page.locator("[role='columnheader']").allTextContents(),
        rowHeaders: await page.locator("[role='rowheader']").allTextContents(),
      }),
      settleMs: 1,
    });

    assert.equal(await page.evaluate(() => window.cellSelections), 1);
    assert.equal(await page.evaluate(() => window.targetDrillClicks), 1);
    assert.equal(await page.evaluate(() => window.decoyDrillClicks), 0);
    assert.ok(workflow.workflowEvidence.some(
      (evidence) => evidence.scenarioName === "Drill-down level 1" &&
        evidence.visualName === "Activity by Period",
    ));
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("treats a no-op optional reset as already at top and drills from a selected hierarchy row", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-visible-drill-toolbar-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" aria-label="Activity by Period">
        <div id="level">Fiscal Year</div>
        <div role="grid">
          <div role="columnheader">Fiscal Year</div>
          <div role="columnheader">Fiscal Period</div>
          <div role="rowheader" class="expandableCell" id="year">2022</div>
          <div role="gridcell" id="period">2022</div>
        </div>
        <button id="drill-up" aria-label="Drill up">Drill up</button>
        <button id="drill" aria-label="Go to the next level in the hierarchy">
          Go to the next level in the hierarchy
        </button>
      </div>
      <script>
        window.cellSelections = 0;
        window.drillUpClicks = 0;
        window.drillClicks = 0;
        const year = document.querySelector("#year");
        const period = document.querySelector("#period");
        const drillUp = document.querySelector("#drill-up");
        const drill = document.querySelector("#drill");
        year.addEventListener("click", () => {
          window.cellSelections += 1;
          year.setAttribute("aria-selected", "true");
          drill.disabled = false;
        });
        drillUp.addEventListener("click", () => {
          window.drillUpClicks += 1;
          if (!window.cellSelections) return;
        });
        drill.addEventListener("click", () => {
          window.drillClicks += 1;
          if (!window.cellSelections) return;
          document.querySelector("#level").textContent = "Fiscal Period";
          period.textContent = "202201";
          drill.disabled = true;
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Report", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      captureDom: async () => ({
        columnHeaders: await page.locator("[role='columnheader']").allTextContents(),
        rowHeaders: await page.locator("[role='rowheader']").allTextContents(),
      }),
      settleMs: 1,
    });

    assert.equal(await page.evaluate(() => window.cellSelections), 1);
    assert.equal(await page.evaluate(() => window.drillUpClicks), 1);
    assert.equal(await page.evaluate(() => window.drillClicks), 1);
    assert.ok(workflow.stages.some(
      (stage) => stage.stage === "drill_down_reset" && stage.status === "completed",
    ), JSON.stringify(workflow.stages));
    assert.ok(workflow.stages.some(
      (stage) => stage.stage === "drill_down" && stage.level === 1 &&
        stage.status === "completed",
    ), JSON.stringify(workflow.stages));
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("reselects a visible hierarchy row after each drill level", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-drill-row-refresh-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" aria-label="Activity by Period">
        <div role="grid" id="grid">
          <div role="columnheader" id="header">Fiscal Year</div>
          <div role="rowheader" id="year">2022</div>
        </div>
        <button id="drill-up" aria-label="Drill up" disabled>Drill up</button>
        <button id="drill" aria-label="Go to the next level in the hierarchy">
          Go to the next level in the hierarchy
        </button>
      </div>
      <script>
        window.level = 0;
        window.cellSelections = 0;
        window.drillClicks = 0;
        window.drillSelectedRows = [];
        window.selectedRow = "";
        const grid = document.querySelector("#grid");
        const row = document.querySelector("#year");
        const header = document.querySelector("#header");
        const drill = document.querySelector("#drill");
        const selectRow = (candidate) => {
          candidate.addEventListener("click", () => {
            window.cellSelections += 1;
            window.selectedRow = candidate.textContent;
            document.querySelectorAll("[role='rowheader']").forEach((item) => {
              item.removeAttribute("aria-selected");
            });
            candidate.setAttribute("aria-selected", "true");
          });
        };
        selectRow(row);
        let childRow = null;
        drill.addEventListener("click", () => {
          if (!window.selectedRow) return;
          if (window.level === 1 && window.selectedRow !== "Other row") return;
          window.drillSelectedRows.push(window.selectedRow);
          window.selectedRow = "";
          window.drillClicks += 1;
          window.level += 1;
          header.textContent = window.level === 1 ? "Fiscal Period" : "Credit Reason";
          document.querySelectorAll("[role='rowheader']").forEach((item) => {
            item.removeAttribute("aria-selected");
          });
          row.textContent = window.level === 1 ? "Child row" : "Final row";
          if (window.level === 1) {
            childRow = document.createElement("div");
            childRow.setAttribute("role", "rowheader");
            childRow.textContent = "Other row";
            grid.appendChild(childRow);
            selectRow(childRow);
          } else if (childRow) {
            childRow.textContent = "Final detail";
          }
          drill.disabled = window.level >= 2;
        });
      </script>
    `);

    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Report", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      captureDom: async () => ({
        columnHeaders: await page.locator("[role='columnheader']").allTextContents(),
        rowHeaders: await page.locator("[role='rowheader']").allTextContents(),
      }),
      settleMs: 1,
    });

    assert.equal(workflow.status, "completed");
    assert.equal(await page.evaluate(() => window.drillClicks), 2);
    assert.deepEqual(
      await page.evaluate(() => window.drillSelectedRows),
      ["2022", "Other row"],
    );
    assert.ok(await page.evaluate(() => window.cellSelections) >= 2);
    assert.deepEqual(
      workflow.stages
        .filter((stage) =>
          stage.stage === "drill_down" &&
          stage.status === "completed" &&
          stage.level <= 2
        )
        .map((stage) => stage.level),
      [1, 2],
    );
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("does not force a hierarchy click when an SVG intercepts the scoped control", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-svg-intercept-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <style>
        .visualContainer { position: relative; width: 420px; height: 190px; }
        #period { position: absolute; left: 20px; top: 40px; width: 100px; height: 28px; }
        #drill { position: absolute; left: 220px; top: 90px; width: 150px; height: 30px; }
        #svg-blocker {
          position: absolute; left: 220px; top: 90px; width: 150px; height: 30px;
          z-index: 2; pointer-events: all;
        }
      </style>
      <div class="visualContainer" aria-label="Activity by Period">
        <div role="grid">
          <div role="columnheader">Fiscal Year</div>
          <div role="columnheader">Fiscal Period</div>
          <div role="rowheader" class="expandableCell">2022</div>
          <div role="gridcell" id="period">2022</div>
        </div>
        <button aria-label="Drill up" disabled>Drill up</button>
        <button id="drill" aria-label="Go to next level">Go to next level</button>
        <svg id="svg-blocker" viewBox="0 0 150 30">
          <path class="Card_Background_Color" d="M0 0 H150 V30 H0 Z" fill="transparent" />
        </svg>
      </div>
      <script>
        window.cellSelections = 0;
        window.drillClicks = 0;
        document.querySelector("#period").addEventListener("click", () => {
          window.cellSelections += 1;
        });
        document.querySelector("#drill").addEventListener("click", () => {
          window.drillClicks += 1;
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Retention", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      captureDom: async () => ({
        columnHeaders: await page.locator("[role='columnheader']").allTextContents(),
        rowHeaders: await page.locator("[role='rowheader']").allTextContents(),
      }),
      settleMs: 1,
    });

    assert.equal(await page.evaluate(() => window.cellSelections), 1);
    assert.equal(await page.evaluate(() => window.drillClicks), 0);
    const unverified = workflow.stages.find(
      (stage) => stage.stage === "drill_down" && stage.status === "Unable to Verify",
    );
    assert.ok(unverified);
    assert.match(unverified.detail, /Card_Background_Color|intercept/i);
    assert.equal(workflow.stateSnapshots.some(
      (snapshot) => /^workflow-drill_down-\d+$/.test(snapshot.state),
    ), false);
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("does not act when hierarchy visuals share an ambiguous title", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-duplicate-hierarchy-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" aria-label="Activity by Period">
        <div role="columnheader">Fiscal Year</div>
        <div role="columnheader">Fiscal Period</div>
        <div role="rowheader" class="expandableCell">2022</div>
        <button aria-label="Go to next level">Drill A</button>
        <button aria-label="Drill up" disabled>Drill up</button>
      </div>
      <div class="visualContainer" aria-label="Activity by Period">
        <div role="columnheader">Fiscal Year</div>
        <div role="columnheader">Fiscal Period</div>
        <div role="rowheader" class="expandableCell">2023</div>
        <button aria-label="Go to next level">Drill B</button>
        <button aria-label="Drill up" disabled>Drill up</button>
      </div>
      <script>
        window.drillClicks = 0;
        document.querySelectorAll("button").forEach(button => {
          button.addEventListener("click", () => { window.drillClicks += 1; });
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Retention", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      captureDom: async () => ({
        columnHeaders: await page.locator("[role='columnheader']").allTextContents(),
        rowHeaders: await page.locator("[role='rowheader']").allTextContents(),
      }),
      settleMs: 1,
    });

    assert.equal(await page.evaluate(() => window.drillClicks), 0);
    assert.ok(workflow.stages.some(
      (stage) => stage.stage === "drill_down" && stage.status === "Unable to Verify",
    ));
    assert.ok(workflow.stages.some(
      (stage) => stage.stage === "hierarchy_expansion" && stage.status === "skipped",
    ));
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("does not treat a disabled leaf-level drill action as successful", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-leaf-hierarchy-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" aria-label="Activity by Period">
        <div role="grid">
          <div role="columnheader">Fiscal Year</div>
          <div role="columnheader">Fiscal Period</div>
          <div role="rowheader" class="expandableCell">2022</div>
          <div role="gridcell">202201</div>
        </div>
        <button aria-label="Drill up" disabled>Drill up</button>
        <button aria-label="Go to next level" disabled>Go to next level</button>
      </div>
      <script>
        window.drillClicks = 0;
        document.querySelector("[aria-label='Go to next level']").addEventListener("click", () => {
          window.drillClicks += 1;
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Retention", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      captureDom: async () => ({
        columnHeaders: await page.locator("[role='columnheader']").allTextContents(),
        rowHeaders: await page.locator("[role='rowheader']").allTextContents(),
      }),
      settleMs: 1,
    });

    assert.equal(await page.evaluate(() => window.drillClicks), 0);
    assert.ok(workflow.stages.some(
      (stage) => stage.stage === "drill_down" && stage.status === "Unable to Verify",
    ));
    assert.equal(workflow.stateSnapshots.some(
      (snapshot) => /^workflow-drill_down-\d+$/.test(snapshot.state),
    ), false);
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("accepts the explicit lowest-level control when already at the top", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-initial-leaf-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" data-visual-id="single-level-hierarchy">
        <div role="grid">
          <div role="columnheader">Customer</div>
          <div role="rowheader">1 LEWIS DRUG</div>
        </div>
        <button aria-label="Drill up" disabled>Drill up</button>
        <button aria-label="At the lowest level of data" disabled>
          At the lowest level of data
        </button>
      </div>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Report", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      captureDom: async () => ({
        columnHeaders: await page.locator("[role='columnheader']").allTextContents(),
        rowHeaders: await page.locator("[role='rowheader']").allTextContents(),
      }),
      settleMs: 1,
    });

    const drillStage = workflow.stages.find(
      (stage) => stage.stage === "drill_down" && stage.level === 1,
    );
    assert.equal(workflow.status, "completed");
    assert.ok(drillStage, JSON.stringify(workflow.stages));
    assert.equal(drillStage.status, "completed");
    assert.equal(workflow.stateSnapshots.some(
      (snapshot) => /^workflow-drill_down-\d+$/.test(snapshot.state),
    ), false);
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("captures every drill level until Power BI explicitly reports the lowest level", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-unbounded-hierarchy-"));
  const expectedLevels = 14;
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" data-visual-id="unbounded-hierarchy">
        <div role="grid">
          <div role="columnheader">Category 0</div>
          <div role="rowheader">Row 0</div>
        </div>
        <button id="next" aria-label="Go to next level">Go to next level</button>
        <button id="up" aria-label="Drill up" disabled>Drill up</button>
      </div>
      <script>
        let level = 0;
        const next = document.querySelector("#next");
        next.addEventListener("click", () => {
          level += 1;
          document.querySelector("[role=columnheader]").textContent = "Category " + level;
          document.querySelector("[role=rowheader]").textContent = "Row " + level;
          document.querySelector("#up").disabled = false;
          if (level === ${expectedLevels}) {
            next.disabled = true;
            next.setAttribute("aria-label", "At the lowest level of data");
            next.textContent = "At the lowest level of data";
          }
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Deep hierarchy", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      captureDom: async () => ({
        columnHeaders: await page.locator("[role=columnheader]").allTextContents(),
        rowHeaders: await page.locator("[role=rowheader]").allTextContents(),
      }),
      settleMs: 1,
    });

    const drillCaptures = workflow.stateSnapshots.filter(
      (snapshot) => /^workflow-drill_down-\d+$/.test(snapshot.state),
    );
    const drillStage = workflow.stages.find(
      (stage) => stage.stage === "drill_down" && stage.successfulSteps !== undefined,
    );
    assert.equal(drillCaptures.length, expectedLevels);
    assert.equal(drillCaptures.at(-1).state, `workflow-drill_down-${expectedLevels}`);
    assert.equal(drillStage.status, "completed");
    assert.equal(drillStage.successfulSteps, expectedLevels);
    assert.equal(drillStage.stopReason, "no_more_levels");
    assert.equal(workflow.stages.find(
      (stage) => stage.stage === "drill_down" && stage.level === expectedLevels + 1,
    ).status, "completed");
    assert.match(
      workflow.stages.find(
        (stage) => stage.stage === "drill_down" && stage.level === expectedLevels + 1,
      ).detail,
      /lowest level of data/i,
    );
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("recovers hierarchy expansion after unverified drill-down by drilling up, without reset or slicer clear", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-hierarchy-recovery-"));
  const step = { action: "execute_qa_workflow", target: "report_page" };
  const watchdog = createScenarioWatchdog([step], {
    workflowPhases: ["drillDown", "hierarchyExpansion"],
  });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" data-visual-id="recoverable-hierarchy">
        <div id="level">Level 0</div>
        <div role="columnheader">Category 0</div>
        <div role="rowheader">Store 0</div>
        <button id="next" aria-label="Go to next level">Go to next level</button>
        <button id="expand" aria-label="Expand all down one level in the hierarchy">
          Expand
        </button>
        <button id="up" aria-label="Drill up" disabled>Drill up</button>
      </div>
      <script>
        window.drillClicks = 0;
        window.drillUpClicks = 0;
        let drillLevel = 0;
        document.querySelector("#next").addEventListener("click", () => {
          window.drillClicks += 1;
          if (window.drillClicks <= 2) {
            drillLevel += 1;
            document.querySelector("#level").textContent = "Level " + drillLevel;
            document.querySelector("[role=columnheader]").textContent = "Category " + drillLevel;
            document.querySelector("[role=rowheader]").textContent = "Store " + drillLevel;
            document.querySelector("#up").disabled = false;
          }
        });
        document.querySelector("#expand").addEventListener("click", event => {
          document.querySelector("[role=rowheader]").textContent = "Store expanded";
          event.currentTarget.remove();
        });
        document.querySelector("#up").addEventListener("click", event => {
          window.drillUpClicks += 1;
          drillLevel -= 1;
          document.querySelector("#level").textContent = "Level " + drillLevel;
          document.querySelector("[role=columnheader]").textContent = "Category " + drillLevel;
          document.querySelector("[role=rowheader]").textContent = "Store " + drillLevel;
          event.currentTarget.disabled = drillLevel === 0;
        });
      </script>
    `);
    assert.equal(watchdog.validateInitialDom({ valid: true }), true);
    watchdog.startExecution();
    watchdog.authorizeStep(0, step);
    const recoveryEvents = [];
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Hierarchy recovery", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown", "hierarchyExpansion"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      captureDom: async () => ({
        columnHeaders: await page.locator("[role='columnheader']").allTextContents(),
        rowHeaders: await page.locator("[role='rowheader']").allTextContents(),
      }),
      restoreReportView: async () => {
        recoveryEvents.push("reset");
        throw new Error("Report reset must not be used for hierarchy recovery.");
      },
      clearSlicersAfterReportReset: async () => {
        recoveryEvents.push("clear");
        throw new Error("Slicers must not be cleared during hierarchy recovery.");
      },
      actionGate: {
        authorizeWorkflowAction: (...args) => watchdog.authorizeWorkflowAction(...args),
        getWorkflowActionGuidance: (...args) =>
          watchdog.getWorkflowActionGuidance(...args),
        recordWorkflowAction: (...args) => watchdog.recordWorkflowAction(...args),
      },
      settleMs: 1,
    });

    assert.ok(workflow.stages.some(
      (stage) => stage.stage === "drill_down" && stage.status === "Unable to Verify",
    ));
    assert.equal(await page.evaluate(() => window.drillClicks), 3);
    assert.equal(await page.evaluate(() => window.drillUpClicks), 2);
    assert.deepEqual(recoveryEvents, []);
    assert.ok(workflow.stages.some(
      (stage) =>
        stage.stage === "hierarchy_expansion_reset" &&
        stage.status === "completed",
    ), JSON.stringify(workflow.stages));
    assert.equal(workflow.stateSnapshots.some(
      (snapshot) => snapshot.state === "workflow-hierarchy_expansion-1",
    ), false, JSON.stringify({
      stages: workflow.stages,
      snapshots: workflow.stateSnapshots.map((snapshot) => snapshot.state),
    }));
    assert.ok(workflow.stages.some(
      (stage) =>
        stage.stage === "hierarchy_expansion" &&
        stage.status === "Unable to Verify" &&
        stage.stopReason === "unverified_action",
    ), JSON.stringify(workflow.stages));
    assert.equal(
      watchdog.recordStep(0, "completed", "Recovered by drilling up before expansion.", {
        workflow_completed: workflow.executionCompleted,
      }),
      true,
    );
    const watchdogResult = watchdog.finish({ valid: true });
    assert.equal(watchdogResult.status, "completed");
    assert.deepEqual(
      watchdogResult.workflowActions.map((action) => [action.action, action.outcome]),
      [
        ["capture_state", "completed"],
        ["reset_hierarchy", "completed"],
        ["drill_down", "completed"],
        ["capture_hierarchy_state", "completed"],
        ["drill_down", "completed"],
        ["capture_hierarchy_state", "completed"],
        ["drill_down", "unverified"],
        ["reset_hierarchy", "completed"],
        ["expand_hierarchy", "completed"],
        ["expand_hierarchy", "unverified"],
        ["capture_state", "completed"],
      ],
    );
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("records hierarchy hover failures and captures only the final read-only state", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-hierarchy-hover-failure-"));
  const step = { action: "execute_qa_workflow", target: "report_page" };
  const watchdog = createScenarioWatchdog([step], {
    workflowPhases: ["hierarchyExpansion"],
  });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" data-visual-id="matrix" aria-roledescription="Matrix">
        <div role="columnheader">Customer</div>
        <div role="rowheader">1 LEWIS DRUG</div>
        <button id="expand" aria-label="Expand all down one level in the hierarchy">
          Expand
        </button>
      </div>
      <script>
        window.expandClicks = 0;
        document.querySelector("#expand").addEventListener("click", () => {
          window.expandClicks += 1;
        });
      </script>
    `);
    const originalLocator = page.locator.bind(page);
    page.locator = (selector, ...args) => {
      const locator = originalLocator(selector, ...args);
      if (selector !== ".visualContainer,[data-visual-id],[data-visual-type]") {
        return locator;
      }
      const originalNth = locator.nth.bind(locator);
      locator.nth = (index) => {
        const visual = originalNth(index);
        visual.hover = async () => {
          throw new Error("simulated hierarchy hover timeout");
        };
        return visual;
      };
      return locator;
    };

    assert.equal(watchdog.validateInitialDom({ valid: true }), true);
    watchdog.startExecution();
    watchdog.authorizeStep(0, step);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Report", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["hierarchyExpansion"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      captureDom: async () => ({
        columnHeaders: await page.locator("[role='columnheader']").allTextContents(),
        rowHeaders: await page.locator("[role='rowheader']").allTextContents(),
      }),
      actionGate: {
        authorizeWorkflowAction: (...args) => watchdog.authorizeWorkflowAction(...args),
        getWorkflowActionGuidance: (...args) =>
          watchdog.getWorkflowActionGuidance(...args),
        recordWorkflowAction: (...args) => watchdog.recordWorkflowAction(...args),
      },
      settleMs: 1,
    });

    assert.equal(await page.evaluate(() => window.expandClicks), 0);
    assert.ok(workflow.stages.some(
      (stage) => stage.stage === "hierarchy_expansion" && stage.status === "failed",
    ), JSON.stringify(workflow.stages));
    assert.deepEqual(
      workflow.stateSnapshots.map((snapshot) => snapshot.state),
      ["workflow-initial", "workflow-final-interaction-state"],
    );
    assert.equal(workflow.stages.some(
      (stage) => stage.stage === "hierarchy_expansion_final_data_export",
    ), false);
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("records an unstable hierarchy control as unverified without clicking it", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-unstable-hierarchy-"));
  const step = { action: "execute_qa_workflow", target: "report_page" };
  const watchdog = createScenarioWatchdog([step], { workflowPhases: ["drillDown"] });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <style>
        @keyframes unstable-control {
          from { transform: translateX(0); }
          to { transform: translateX(40px); }
        }
        .visualContainer:hover button {
          animation: unstable-control 1s linear infinite;
        }
      </style>
      <div class="visualContainer" data-visual-id="moving-control-hierarchy">
        <div role="columnheader">Category</div>
        <div role="rowheader">Store</div>
        <button aria-label="Drill up" disabled>Drill up</button>
        <button aria-label="Go to next level">Go to next level</button>
      </div>
      <script>
        let clickCount = 0;
        document.querySelector("[aria-label='Go to next level']").addEventListener("click", event => {
          clickCount += 1;
          event.currentTarget.dataset.clickCount = String(clickCount);
        });
      </script>
    `);
    assert.equal(watchdog.validateInitialDom({ valid: true }), true);
    watchdog.startExecution();
    watchdog.authorizeStep(0, step);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Segment Trending", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      actionGate: {
        authorizeWorkflowAction: (...args) => watchdog.authorizeWorkflowAction(...args),
        getWorkflowActionGuidance: (...args) =>
          watchdog.getWorkflowActionGuidance(...args),
        recordWorkflowAction: (...args) => watchdog.recordWorkflowAction(...args),
      },
      captureDom: async () => ({
        columnHeaders: await page.locator("[role='columnheader']").allTextContents(),
        rowHeaders: [],
      }),
      settleMs: 1,
    });

    assert.equal(workflow.executionCompleted, true);
    assert.equal(workflow.status, "incomplete");
    assert.equal(
      await page.locator("[aria-label='Go to next level']").getAttribute("data-click-count"),
      null,
    );
    assert.ok(workflow.stages.some(
      (stage) => stage.stage === "drill_down" && stage.status === "Unable to Verify",
    ));
    assert.ok(workflow.stateSnapshots.some(
      (snapshot) => snapshot.state === "workflow-final-interaction-state",
    ));
    assert.equal(
      watchdog.recordStep(0, "completed", "Workflow stopped safely.", {
        workflow_completed: workflow.executionCompleted,
      }),
      true,
    );
    const watchdogResult = watchdog.finish({ valid: true });
    assert.equal(watchdogResult.status, "completed");
    assert.ok(watchdogResult.workflowActions.some(
      (action) => action.action === "drill_down" && action.outcome === "unverified" &&
        action.missingEvidence.includes("visual_state_verified"),
    ));
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("passes watchdog guidance into each authorized workflow operation", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-watchdog-guidance-"));
  const requirementsByAction = {
    capture_state: ["dom_snapshot"],
    reset_hierarchy: ["visual_state_verified"],
    drill_down: ["visual_state_verified", "render_ready"],
    capture_hierarchy_state: ["dom_snapshot", "columnHeaders", "rowHeaders"],
  };
  const guidanceByToken = new Map();
  const recordedActions = [];
  let token = 0;
  const actionGate = {
    authorizeWorkflowAction(action, target) {
      const currentToken = ++token;
      guidanceByToken.set(currentToken, {
        action,
        target,
        requiredEvidence: requirementsByAction[action],
        instruction: `Execute ${action} only on ${target}.`,
        guardrails: ["Act only on the approved target."],
        safeFallback: "Stop mutations and capture read-only evidence.",
      });
      return currentToken;
    },
    getWorkflowActionGuidance(currentToken) {
      return guidanceByToken.get(currentToken);
    },
    recordWorkflowAction(currentToken, outcome, evidence) {
      const guidance = guidanceByToken.get(currentToken);
      assert.ok(guidance);
      assert.ok(["completed", "unverified"].includes(outcome));
      assert.ok(guidance.requiredEvidence.every((field) =>
        Object.hasOwn(evidence, field) &&
        evidence[field] !== null && evidence[field] !== undefined,
      ));
      recordedActions.push(guidance.action);
      return true;
    },
  };
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" data-visual-id="guided-hierarchy">
        <div id="level">Fiscal Year</div>
        <div role="columnheader">Fiscal Year</div>
        <div role="rowheader">2022</div>
        <button aria-label="Drill up" disabled>Drill up</button>
        <button aria-label="Go to next level">Go to next level</button>
      </div>
      <script>
        document.querySelector("[aria-label='Go to next level']").addEventListener("click", event => {
          document.querySelector("#level").textContent = "Fiscal Period";
          document.querySelector("[role=columnheader]").textContent = "Fiscal Period";
          document.querySelector("[role=rowheader]").textContent = "202201";
          event.currentTarget.disabled = true;
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Guided workflow", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["rowHeaders"],
      workflowPhases: ["drillDown"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      captureDom: async () => ({
        columnHeaders: await page.locator("[role=columnheader]").allTextContents(),
        rowHeaders: await page.locator("[role=rowheader]").allTextContents(),
      }),
      settleMs: 1,
      actionGate,
    });

    assert.equal(workflow.executionCompleted, true);
    assert.ok(recordedActions.includes("reset_hierarchy"));
    assert.ok(recordedActions.includes("drill_down"));
    assert.ok(recordedActions.includes("capture_state"));
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("finishes workflow execution when hierarchy header evidence is unavailable", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-unverified-hierarchy-headers-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" data-visual-id="header-evidence-hierarchy">
        <div id="hierarchy-level">Level 1</div>
        <div role="columnheader">Category 1</div>
        <div role="rowheader">Store 1</div>
        <button aria-label="Drill up" disabled>Drill up</button>
        <button aria-label="Go to next level">Go to next level</button>
      </div>
      <script>
        document.querySelector("[aria-label='Go to next level']").addEventListener("click", event => {
          document.querySelector("#hierarchy-level").textContent = "Level 2";
          event.currentTarget.disabled = true;
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Unverified hierarchy headers", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["rowHeaders"],
      workflowPhases: ["drillDown"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      captureDom: async () => ({
        visuals: [{ title: "Hierarchy table" }],
        columnHeaders: [],
        rowHeaders: [{ text: "Store", associatedVisual: "Hierarchy table" }],
      }),
      settleMs: 1,
    });

    assert.equal(workflow.executionCompleted, true);
    assert.equal(workflow.status, "incomplete");
    assert.ok(workflow.workflowEvidence.some(
      (item) => item.scenarioName === "Drill-down level 1" &&
        item.executionStatus === "Unable to Verify",
    ));
    assert.ok(workflow.stages.some(
      (stage) => stage.stage === "drill_down" && stage.status === "completed" &&
        stage.headerCaptureFailures === 1,
    ));
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("activates hierarchy through an unobscured table cell when earlier cells are covered", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-covered-hierarchy-cell-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <style>
        .visualContainer { position: relative; width: 320px; height: 160px; }
        [role="gridcell"] {
          position: absolute;
          left: 0;
          top: 0;
          width: 160px;
          height: 40px;
        }
        #covered-cell { z-index: 1; }
        #covering-cell { z-index: 2; }
      </style>
      <div class="visualContainer" data-visual-id="covered-cell-hierarchy">
        <div id="hierarchy-level">Level 1</div>
        <div role="columnheader">Category 1</div>
        <div role="rowheader">Store 1</div>
        <button aria-label="Drill up" disabled>Drill up</button>
        <div role="gridcell" id="covered-cell">Prefix</div>
        <div role="gridcell" id="covering-cell">Value</div>
      </div>
      <script>
        window.clickedCell = "";
        document.querySelector("#covered-cell").addEventListener("click", () => {
          window.clickedCell = "covered";
        });
        document.querySelector("#covering-cell").addEventListener("click", () => {
          window.clickedCell = "covering";
          if (document.querySelector("#hierarchy-level").textContent === "Level 1") {
            const drill = document.createElement("button");
            drill.setAttribute("aria-label", "Go to next level");
            drill.textContent = "Go to next level";
            drill.addEventListener("click", event => {
              document.querySelector("#hierarchy-level").textContent = "Level 2";
              document.querySelector("[role=columnheader]").textContent = "Category 2";
              event.currentTarget.disabled = true;
            });
            document.querySelector(".visualContainer").append(drill);
          }
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Covered hierarchy cell", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      captureDom: async () => ({
        columnHeaders: await page.locator("[role='columnheader']").allTextContents(),
        rowHeaders: await page.locator("[role='rowheader']").allTextContents(),
      }),
      settleMs: 1,
    });

    assert.equal(workflow.status, "completed", JSON.stringify(workflow.stages));
    assert.equal(await page.evaluate(() => window.clickedCell), "covering");
    assert.equal(await page.locator("#hierarchy-level").innerText(), "Level 2");
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("captures final row headers after a filter action fails without completing the workflow", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-failure-final-capture-"));
  const plannedSteps = [
    { action: "open_dashboard", target: "report_url" },
    { action: "wait_for_render", target: "report_page" },
    { action: "clear_slicer_selections", target: "all_slicers" },
    { action: "initial_discovery", target: "report_page" },
    { action: "extract_dom", target: "report_page" },
    { action: "execute_qa_workflow", target: "report_page" },
  ];
  const watchdog = createScenarioWatchdog(plannedSteps, {
    workflowPhases: ["filterScenarios"],
  });
  const initialDom = {
    page: { url: "https://app.powerbi.com/report" },
    domFeatures: { visualContainers: [{ visualType: "Table" }] },
    visuals: [{ visualType: "Table" }],
    rowHeaders: [{ text: "Store" }],
  };
  watchdog.validateInitialDom(validateDomSnapshot(initialDom, ["dom"]));
  watchdog.startExecution();
  for (let index = 0; index < 4; index += 1) {
    watchdog.authorizeStep(index, plannedSteps[index]);
    const evidence = index === 0
      ? { page_url: initialDom.page.url }
      : index === 1
        ? { render_ready: true }
        : { dom_snapshot: initialDom };
    assert.equal(watchdog.recordStep(index, "captured", "", evidence), true);
  }
  watchdog.authorizeStep(4, plannedSteps[4]);

  const actionGate = {
    authorizeWorkflowAction(action, target) {
      const token = watchdog.authorizeWorkflowAction(action, target);
      if (action === "clear_slicer_selection") {
        watchdog.recordWorkflowAction(token, "failed", {}, "slicer click timed out");
        throw new Error("slicer click timed out");
      }
      return token;
    },
    recordWorkflowAction(token, outcome, evidence, detail) {
      return watchdog.recordWorkflowAction(token, outcome, evidence, detail);
    },
  };

  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Region</div>
          <button aria-label="Clear selections"></button>
          <label><input type="checkbox" name="region" value="East">East</label>
          <label><input type="checkbox" name="region" value="West">West</label>
        </div>
      </div>
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Store Type</div>
          <button aria-label="Clear selections"></button>
          <label><input type="checkbox" name="storeType" value="Urban">Urban</label>
          <label><input type="checkbox" name="storeType" value="Rural">Rural</label>
        </div>
      </div>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Report", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["filters", "rowHeaders"],
      workflowPhases: ["filterScenarios"],
      filterScenarioCoordinator: {
        async resolve({ filters }) {
          return {
            status: "ready",
            detail: "",
            filters: filters.slice(0, 2).map((filter) => ({
              index: filter.index,
              name: filter.name,
              value: filter.options[0],
            })),
          };
        },
      },
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      captureDom: async () => ({ rowHeaders: [{ text: "Store" }] }),
      settleMs: 1,
      actionGate,
    });

    assert.equal(workflow.status, "incomplete");
    assert.equal(workflow.executionCompleted, false);
    const finalSnapshot = workflow.stateSnapshots.find(
      (snapshot) => snapshot.state === "workflow-final-interaction-state",
    );
    assert.deepEqual(finalSnapshot?.dom.rowHeaders, [{ text: "Store" }]);
    assert.equal(
      watchdog.recordStep(4, "observed", "Workflow incomplete.", {
        workflow_completed: workflow.status === "completed",
      }),
      false,
    );
    const result = watchdog.finish({ valid: true });
    assert.equal(result.status, "incomplete");
    assert.ok(result.steps.at(-1).missingEvidence.includes("nested_workflow_failure"));
    assert.ok(result.workflowActions.some(
      (action) =>
        action.action === "capture_state" &&
        action.outcome === "completed" &&
        action.evidence.dom_snapshot.rowHeaders.length === 1,
    ));
    assert.match(result.failureReason, /slicer click timed out/);
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("captures final row headers and skips mutations after a hierarchy action fails", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-hierarchy-failure-capture-"));
  const plannedSteps = [
    { action: "open_dashboard", target: "report_url" },
    { action: "wait_for_render", target: "report_page" },
    { action: "clear_slicer_selections", target: "all_slicers" },
    { action: "initial_discovery", target: "report_page" },
    { action: "extract_dom", target: "report_page" },
    { action: "execute_qa_workflow", target: "report_page" },
  ];
  const watchdog = createScenarioWatchdog(plannedSteps, {
    workflowPhases: ["drillDown", "filterScenarios"],
  });
  const initialDom = {
    page: { url: "https://app.powerbi.com/report" },
    domFeatures: { visualContainers: [{ visualType: "Table" }] },
    visuals: [{ visualType: "Table" }],
    rowHeaders: [{ text: "Store" }],
  };
  watchdog.validateInitialDom(validateDomSnapshot(initialDom, ["dom"]));
  watchdog.startExecution();
  for (let index = 0; index < 4; index += 1) {
    watchdog.authorizeStep(index, plannedSteps[index]);
    const evidence = index === 0
      ? { page_url: initialDom.page.url }
      : index === 1
        ? { render_ready: true }
        : { dom_snapshot: initialDom };
    assert.equal(watchdog.recordStep(index, "captured", "", evidence), true);
  }
  watchdog.authorizeStep(4, plannedSteps[4]);

  const actionNames = new Map();
  const actionGate = {
    authorizeWorkflowAction(action, target) {
      const token = watchdog.authorizeWorkflowAction(action, target);
      actionNames.set(token, action);
      return token;
    },
    recordWorkflowAction(token, outcome, evidence, detail) {
      if (actionNames.get(token) === "drill_down") {
        return watchdog.recordWorkflowAction(
          token,
          "failed",
          {},
          "simulated hierarchy click timeout",
        );
      }
      return watchdog.recordWorkflowAction(token, outcome, evidence, detail);
    },
  };

  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" data-visual-id="watchdog-failure-hierarchy">
        <div role="columnheader">Store</div>
        <div role="rowheader">Store 1</div>
        <button aria-label="Drill up" disabled>Drill up</button>
        <button aria-label="Go to next level">Go to next level</button>
      </div>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Report", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["columnHeaders", "rowHeaders"],
      workflowPhases: ["drillDown", "filterScenarios"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      captureDom: async () => ({ rowHeaders: [{ text: "Store 1" }] }),
      settleMs: 1,
      actionGate,
    });

    assert.equal(workflow.status, "incomplete");
    assert.equal(workflow.executionCompleted, false);
    const finalSnapshot = workflow.stateSnapshots.find(
      (snapshot) => snapshot.state === "workflow-final-interaction-state",
    );
    assert.deepEqual(finalSnapshot?.dom.rowHeaders, [{ text: "Store 1" }]);
    assert.ok(workflow.stages.some(
      (stage) => stage.stage === "hierarchy_expansion" && stage.status === "skipped",
    ));
    assert.ok(workflow.stages.some(
      (stage) => stage.stage === "cumulative_filter_scenarios" && stage.status === "skipped",
    ));

    assert.equal(
      watchdog.recordStep(4, "observed", "Workflow incomplete.", {
        workflow_completed: workflow.status === "completed",
      }),
      false,
    );
    const result = watchdog.finish({ valid: true });
    assert.equal(result.status, "incomplete");
    assert.match(result.failureReason, /simulated hierarchy click timeout/);
    assert.ok(result.workflowActions.some(
      (action) =>
        action.action === "capture_state" &&
        action.outcome === "completed" &&
        action.evidence.dom_snapshot.rowHeaders.length === 1,
    ));
    assert.ok(!result.workflowActions.some(
      (action) => action.action === "read_filter_options",
    ));
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("records initial and final evidence when optional phases are skipped", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-workflow-phases-"));
  try {
    const page = await browser.newPage();
    await page.route("http://workflow.test/**", (route) =>
      route.fulfill({ contentType: "text/html", body: fixture }),
    );
    await page.goto("http://workflow.test/report");
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Inventory", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["filters", "visuals"],
      workflowPhases: [],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      captureDom: async () => ({}),
      settleMs: 1,
    });

    assert.equal(workflow.status, "completed");
    assert.equal(workflow.filterScenarioScreenshots, 0);
    assert.deepEqual(workflow.workflowPhases, []);
    assert.deepEqual(
      workflow.stages.filter((stage) => stage.status === "skipped").map((stage) => stage.stage),
      ["drill_down", "hierarchy_expansion", "cumulative_filter_scenarios"],
    );
    const initialSnapshot = workflow.stateSnapshots.find(
      (item) => item.state === "workflow-initial",
    );
    const finalSnapshot = workflow.stateSnapshots.find(
      (item) => item.state === "workflow-final-interaction-state",
    );
    assert.equal(initialSnapshot.screenshot, null);
    assert.equal(finalSnapshot.screenshot, null);
    const initialEvidence = workflow.workflowEvidence.find(
      (item) => item.scenarioName === "Initial dashboard state",
    );
    const finalEvidence = workflow.workflowEvidence.find(
      (item) => item.scenarioName === "Final interaction state",
    );
    assert.equal(initialEvidence.screenshotPath, "");
    assert.equal(finalEvidence.screenshotPath, "");
    assert.equal(fs.readdirSync(temporaryDirectory).length, 0);
    const hierarchyText = await page.locator("#level").textContent();
    assert.equal(hierarchyText, "Drill level 2; expand level 0");
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("selects only visible checkbox slicer options for cumulative filters", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-checkbox-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <style>input[type="checkbox"] { position: absolute; width: 0; height: 0; }</style>
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Region</div>
          <button aria-label="Clear selections" onclick="
            document.querySelectorAll('input[name=region]').forEach((input) => input.checked = false)
          "></button>
          <label><input type="checkbox" name="region" value="(Blank)">(Blank)</label>
          <label><input type="checkbox" name="region" value="East">East</label>
          <label><input type="checkbox" name="region" value="West">West</label>
        </div>
      </div>
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Channel</div>
          <button aria-label="Clear selections" onclick="
            document.querySelectorAll('input[name=channel]').forEach((input) => input.checked = false)
          "></button>
          <label><input type="checkbox" name="channel" value="(Blank)">(Blank)</label>
          <label><input type="checkbox" name="channel" value="Retail">Retail</label>
          <label><input type="checkbox" name="channel" value="Online">Online</label>
        </div>
      </div>
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Department</div>
          <button aria-label="Clear selections" id="clear-department"></button>
          <label><input type="checkbox" name="department" value="Preserve" checked>Preserve</label>
          <label><input type="checkbox" name="department" value="Other">Other</label>
        </div>
      </div>
      <script>
        window.departmentClearClicks = 0;
        document.querySelector("#clear-department").addEventListener("click", () => {
          window.departmentClearClicks += 1;
          document.querySelectorAll("input[name=department]").forEach((input) => {
            input.checked = false;
          });
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Checkboxes", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["filters"],
      workflowPhases: ["filterScenarios"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      captureDom: async () => ({}),
      settleMs: 1,
    });

    const filters = workflow.workflowEvidence.filter(
      (item) => item.scenarioName === "Filter 1 only" ||
        item.scenarioName === "Filter 1 plus Filter 2",
    );
    assert.equal(workflow.status, "completed");
    assert.equal(workflow.filterScenarioScreenshots, 2);
    assert.deepEqual(filters[1].selectedFilters.slice(0, 1), filters[0].selectedFilters);
    assert.ok(filters.every((item) => item.executionStatus === "completed"));
    assert.ok(filters.every((item) =>
      item.selectedFilters.every((filter) => filter.value !== "(Blank)"),
    ));
    assert.deepEqual(filters[0].selectedFilters, [{ name: "Region", value: "East" }]);
    assert.deepEqual(filters[1].selectedFilters, [
      { name: "Region", value: "East" },
      { name: "Channel", value: "Retail" },
    ]);
    const initialEvidence = workflow.workflowEvidence.find(
      (item) => item.scenarioName === "Initial dashboard state",
    );
    assert.deepEqual(initialEvidence.selectedFilters, [
      { name: "Department", value: "Preserve" },
    ]);
    const finalEvidence = workflow.workflowEvidence.find(
      (item) => item.scenarioName === "Final interaction state",
    );
    assert.ok(finalEvidence.selectedFilters.some(
      (filter) => filter.name === "Department" && filter.value === "Preserve",
    ));
    assert.deepEqual(
      await page.locator("input[type=checkbox]:checked").evaluateAll((inputs) =>
        inputs.map((input) => input.value),
      ),
      ["East", "Retail", "Preserve"],
    );
    assert.equal(await page.evaluate(() => window.departmentClearClicks), 0);
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("captures Filter 1 and marks Filter 2 skipped when only one filter exists", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-single-filter-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicer">
          <div class="slicerTitle">Facility</div>
          <button aria-label="Clear selections" id="clear-facility"></button>
          <button role="combobox" aria-haspopup="listbox" aria-expanded="false"
            aria-controls="closed-popup" id="facility-trigger">All</button>
        </div>
      </div>
      <div id="facility-popup" class="slicer-dropdown-popup" style="display:none">
        <div role="treeitem" class="slicerItemContainer" aria-selected="false">North</div>
        <div role="treeitem" class="slicerItemContainer" aria-selected="false">South</div>
      </div>
      <script>
        const trigger = document.querySelector("#facility-trigger");
        const popup = document.querySelector("#facility-popup");
        const items = [...popup.querySelectorAll("[role=treeitem]")];
        trigger.addEventListener("click", () => {
          const opening = trigger.getAttribute("aria-expanded") !== "true";
          trigger.setAttribute("aria-expanded", String(opening));
          trigger.setAttribute("aria-controls", opening ? "facility-popup" : "closed-popup");
          popup.style.display = opening ? "block" : "none";
        });
        items.forEach(item => item.addEventListener("click", () => {
          items.forEach(option => option.setAttribute("aria-selected", String(option === item)));
          trigger.textContent = item.textContent;
          trigger.setAttribute("aria-expanded", "false");
          popup.style.display = "none";
        }));
        document.querySelector("#clear-facility").addEventListener("click", () => {
          items.forEach(item => item.setAttribute("aria-selected", "false"));
          trigger.textContent = "All";
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Single filter", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["filters"],
      workflowPhases: ["filterScenarios"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      captureDom: async () => ({}),
      settleMs: 1,
    });

    const filter1 = workflow.workflowEvidence.find(
      (item) => item.scenarioName === "Filter 1 only",
    );
    const filter2 = workflow.workflowEvidence.find(
      (item) => item.scenarioName === "Filter 2",
    );
    assert.equal(workflow.status, "completed", JSON.stringify(workflow.stages));
    assert.equal(workflow.filterScenarioScreenshots, 1);
    assert.equal(
      workflow.stages.find((stage) => stage.stage === "filter_1").status,
      "completed",
    );
    assert.equal(filter1.executionStatus, "completed");
    assert.equal(filter1.selectedFilters[0].name, "Facility");
    assert.ok(fs.existsSync(path.join(temporaryDirectory, path.basename(filter1.screenshotPath))));
    assert.equal(filter2.executionStatus, "skipped");
    assert.match(filter2.detail, /Filter 1 was captured/i);
    assert.equal(await page.locator("#facility-trigger").innerText(), "North");
    assert.equal(
      workflow.stages.find((stage) => stage.stage === "filter_2").status,
      "skipped",
    );
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("selects dropdown tree items from the slicer's controlled popup", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-dropdown-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicer">
          <div class="slicerTitle">Facility</div>
          <button aria-label="Clear selections" id="clear-facility"></button>
          <button role="combobox" aria-haspopup="listbox" aria-expanded="false"
            aria-controls="closed-popup" id="facility-trigger">All</button>
        </div>
      </div>
      <div id="facility-popup" class="slicer-dropdown-popup" style="display:none">
        <div role="treeitem" class="slicerItemContainer" aria-selected="false">North</div>
        <div role="treeitem" class="slicerItemContainer" aria-selected="false">South</div>
      </div>
      <div class="visualContainer">
        <div class="slicer">
          <div class="slicerTitle">Time Selection</div>
          <button aria-label="Clear selections" id="clear-time"></button>
          <label><input type="radio" name="time" value="Fiscal Week" checked>Fiscal Week</label>
          <label><input type="radio" name="time" value="Fiscal Period">Fiscal Period</label>
        </div>
      </div>
      <div class="visualContainer">
        <div class="slicer">
          <div class="slicerTitle">Baseline Radio</div>
          <label><input type="radio" name="baseline" value="Current" checked>Current</label>
          <label><input type="radio" name="baseline" value="Prior">Prior</label>
        </div>
      </div>
      <script>
        const trigger = document.querySelector("#facility-trigger");
        const popup = document.querySelector("#facility-popup");
        const items = [...popup.querySelectorAll("[role=treeitem]")];
        trigger.addEventListener("click", () => {
          const opening = trigger.getAttribute("aria-expanded") !== "true";
          trigger.setAttribute("aria-expanded", String(opening));
          trigger.setAttribute("aria-controls", opening ? "facility-popup" : "closed-popup");
          popup.style.display = opening ? "block" : "none";
        });
        items.forEach(item => item.addEventListener("click", () => {
          items.forEach(option => option.setAttribute("aria-selected", String(option === item)));
          trigger.textContent = item.textContent;
        }));
        document.querySelector("#clear-facility").addEventListener("click", () => {
          items.forEach(item => item.setAttribute("aria-selected", "false"));
          trigger.textContent = "All";
        });
        document.querySelector("#clear-time").addEventListener("click", () => {
          document.querySelectorAll("input[name=time]").forEach(input => input.checked = false);
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Dropdown filters", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["filters"],
      workflowPhases: ["filterScenarios"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      captureDom: async () => ({}),
      settleMs: 1,
    });

    const filterEvidence = workflow.workflowEvidence.filter(
      (item) => item.scenarioName === "Filter 1 only" ||
        item.scenarioName === "Filter 1 plus Filter 2",
    );
    assert.equal(workflow.status, "completed", JSON.stringify(workflow.stages));
    assert.equal(workflow.filterScenarioScreenshots, 2);
    assert.equal(filterEvidence.length, 2);
    assert.equal(filterEvidence[0].executionStatus, "completed");
    assert.equal(filterEvidence[1].executionStatus, "completed");
    assert.deepEqual(filterEvidence[1].selectedFilters.slice(0, 1), filterEvidence[0].selectedFilters);
    assert.equal(filterEvidence[0].selectedFilters[0].name, "Facility");
    assert.equal(filterEvidence[1].selectedFilters[1].name, "Time Selection");
    assert.deepEqual(
      await page.locator("#facility-trigger").innerText(),
      "North",
    );
    assert.equal(await page.locator("input[name=time]:checked").inputValue(), "Fiscal Period");
    assert.equal(await page.locator("input[name=baseline]:checked").inputValue(), "Current");
    assert.equal(await page.locator("#facility-popup").isVisible(), false);
    for (const evidence of filterEvidence) {
      assert.ok(fs.existsSync(path.join(temporaryDirectory, path.basename(evidence.screenshotPath))));
    }
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("captures Filter 2 using a visible option after dropdown loading finishes", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-filter2-visible-"));
  const originalRandom = Math.random;
  Math.random = () => 0.999;
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <style>
        .visualContainer { margin: 8px; }
        #period-popup { position: relative; height: 72px; overflow-y: auto; }
        .slicerItemContainer { height: 32px; }
        .slicer-dropdown-loader {
          position: absolute; inset: 0; z-index: 2; background: white;
        }
      </style>
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Region</div>
          <button aria-label="Clear selections" id="clear-region"></button>
          <label><input type="checkbox" name="region" value="East">East</label>
          <label><input type="checkbox" name="region" value="West">West</label>
        </div>
      </div>
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Time Period</div>
          <button aria-label="Clear selections" id="clear-period"></button>
          <button role="combobox" aria-haspopup="listbox" aria-expanded="false"
            aria-controls="closed-popup" id="period-trigger">All</button>
        </div>
      </div>
      <div id="period-popup" class="slicer-dropdown-popup" role="listbox" style="display:none">
        <div class="slicer-dropdown-loader" style="display:none"></div>
        ${Array.from({ length: 20 }, (_, index) =>
          `<div role="option" class="slicerItemContainer" aria-selected="false">Week ${String(index + 1).padStart(2, "0")}</div>`,
        ).join("")}
      </div>
      <script>
        const trigger = document.querySelector("#period-trigger");
        const popup = document.querySelector("#period-popup");
        const loader = popup.querySelector(".slicer-dropdown-loader");
        const options = [...popup.querySelectorAll("[role=option]")];
        trigger.addEventListener("click", () => {
          const opening = trigger.getAttribute("aria-expanded") !== "true";
          trigger.setAttribute("aria-expanded", String(opening));
          trigger.setAttribute("aria-controls", opening ? "period-popup" : "closed-popup");
          popup.style.display = opening ? "block" : "none";
          if (opening) {
            loader.style.display = "block";
            setTimeout(() => { loader.style.display = "none"; }, 100);
          }
        });
        options.forEach(option => option.addEventListener("click", () => {
          options.forEach(item => item.setAttribute("aria-selected", String(item === option)));
          trigger.textContent = option.textContent;
          trigger.setAttribute("aria-expanded", "false");
          trigger.setAttribute("aria-controls", "closed-popup");
          popup.style.display = "none";
        }));
        document.querySelector("#clear-region").addEventListener("click", () => {
          document.querySelectorAll("input[name=region]").forEach(input => input.checked = false);
        });
        document.querySelector("#clear-period").addEventListener("click", () => {
          options.forEach(option => option.setAttribute("aria-selected", "false"));
          trigger.textContent = "All";
          trigger.setAttribute("aria-expanded", "false");
          trigger.setAttribute("aria-controls", "closed-popup");
          popup.style.display = "none";
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Virtual options", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["filters"],
      workflowPhases: ["filterScenarios"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      captureDom: async () => ({}),
      settleMs: 1,
    });

    const filter2 = workflow.workflowEvidence.find(
      (item) => item.scenarioName === "Filter 1 plus Filter 2",
    );
    const initialVisibleOptions = workflow.filterOptionCapture.slicers
      .find((slicer) => slicer.name === "Time Period")
      .scrollViews[0].options.map((option) => option.text);
    assert.equal(filter2.executionStatus, "completed", JSON.stringify(workflow.stages));
    assert.ok(initialVisibleOptions.includes(filter2.selectedFilters[1].value));
    assert.equal(workflow.filterScenarioScreenshots, 2);
    assert.ok(fs.existsSync(path.join(
      temporaryDirectory,
      path.basename(filter2.screenshotPath),
    )));
  } finally {
    Math.random = originalRandom;
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

for (const failingAction of ["select_filter_value", "verify_filter_selection"]) {
  test(`captures cumulative Filter 2 evidence after ${failingAction} fails`, async () => {
    const browser = await chromium.launch({ headless: true });
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-filter2-failure-capture-"));
    const plannedSteps = [
      { action: "execute_qa_workflow", target: "report_page" },
    ];
    const watchdog = createScenarioWatchdog(plannedSteps, {
      workflowPhases: ["filterScenarios"],
    });
    const actionCounts = new Map();
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <div class="visualContainer">
          <div class="slicerContainer">
            <div class="slicerTitle">Region</div>
            <button aria-label="Clear selections" id="clear-region"></button>
            <label><input type="checkbox" name="region" value="East">East</label>
            <label><input type="checkbox" name="region" value="West">West</label>
          </div>
        </div>
        <div class="visualContainer">
          <div class="slicerContainer">
            <div class="slicerTitle">Store Type</div>
            <button aria-label="Clear selections" id="clear-store"></button>
            <label><input type="checkbox" name="storeType" value="Urban">Urban</label>
            <label><input type="checkbox" name="storeType" value="Rural">Rural</label>
          </div>
        </div>
        <script>
          document.querySelector("#clear-region").addEventListener("click", () => {
            document.querySelectorAll("input[name=region]").forEach(input => input.checked = false);
          });
          document.querySelector("#clear-store").addEventListener("click", () => {
            document.querySelectorAll("input[name=storeType]").forEach(input => input.checked = false);
          });
        </script>
      `);
      assert.equal(watchdog.validateInitialDom({ valid: true }), true);
      watchdog.startExecution();
      watchdog.authorizeStep(0, plannedSteps[0]);
      const actionGate = {
        authorizeWorkflowAction: (...args) => watchdog.authorizeWorkflowAction(...args),
        getWorkflowActionGuidance: (...args) => watchdog.getWorkflowActionGuidance(...args),
        recordWorkflowAction(token, outcome, evidence, detail) {
          const action = watchdog.getWorkflowActionGuidance(token).action;
          const count = (actionCounts.get(action) || 0) + 1;
          actionCounts.set(action, count);
          if (action === failingAction && count === 2) {
            return watchdog.recordWorkflowAction(
              token,
              "failed",
              {},
              `Simulated ${failingAction} evidence failure.`,
            );
          }
          return watchdog.recordWorkflowAction(token, outcome, evidence, detail);
        },
      };
      const workflow = await executeInteractiveWorkflow({
        page,
        tab: { name: "Filter 2 failure", sourceIndex: -1, selector: null },
        dashboardName: "Dashboard A",
        requirements: ["filters"],
        workflowPhases: ["filterScenarios"],
        filterScenarioCoordinator: {
          async resolve({ filters }) {
            return {
              status: "ready",
              detail: "",
              filters: filters.slice(0, 2).map((filter) => ({
                index: filter.index,
                name: filter.name,
                value: filter.options[0],
              })),
            };
          },
        },
        screenshotDirectory: temporaryDirectory,
        relativeDirectory: "screenshots/dashboard-0/tab-0",
        actionGate,
        captureDom: async () => ({ filters: await page.locator("input:checked").evaluateAll(
          (inputs) => inputs.map((input) => ({ name: input.name, value: input.value })),
        ) }),
        settleMs: 1,
      });

      const cumulativeEvidence = workflow.workflowEvidence.find(
        (item) => item.scenarioName === "Filter 1 plus Filter 2",
      );
      const cumulativeSnapshot = workflow.stateSnapshots.find(
        (item) => item.state === "workflow-filter-1-plus-filter-2",
      );
      assert.equal(workflow.status, "incomplete");
      assert.equal(cumulativeEvidence.executionStatus, "Unable to Verify");
      assert.ok(cumulativeEvidence.screenshotPath);
      assert.ok(fs.existsSync(path.join(
        temporaryDirectory,
        path.basename(cumulativeEvidence.screenshotPath),
      )));
      assert.ok(cumulativeSnapshot.dom.filters.length >= 1);
      assert.equal(workflow.filterScenarioScreenshots, 2);
      assert.equal(
        workflow.stages.find((stage) => stage.stage === "filter_2").status,
        "Unable to Verify",
      );
    } finally {
      await browser.close();
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });
}

test("waits for a delayed clear control on the second slicer", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-slicer-clear-delay-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <style>
        .visualContainer { margin: 8px; }
        @keyframes settle-clear-control {
          from { transform: translateX(0); }
          to { transform: translateX(30px); }
        }
        #second-slicer:hover #clear-second {
          animation: settle-clear-control 2.5s linear forwards;
        }
      </style>
      <div class="visualContainer" id="first-slicer">
        <div class="slicerContainer">
          <div class="slicerTitle">Region</div>
          <button aria-label="Clear selections" id="clear-first"></button>
          <label><input type="checkbox" name="region" value="East">East</label>
          <label><input type="checkbox" name="region" value="West">West</label>
        </div>
      </div>
      <div class="visualContainer" id="second-slicer">
        <div class="slicerContainer">
          <div class="slicerTitle">Store Type</div>
          <button aria-label="Clear selections" id="clear-second"></button>
          <label><input type="checkbox" name="storeType" value="Urban">Urban</label>
          <label><input type="checkbox" name="storeType" value="Rural">Rural</label>
        </div>
      </div>
      <script>
        window.clearClicks = { first: 0, second: 0 };
        document.querySelector("#clear-first").addEventListener("click", () => {
          window.clearClicks.first += 1;
          document.querySelectorAll("input[name=region]").forEach(input => input.checked = false);
        });
        document.querySelector("#clear-second").addEventListener("click", () => {
          window.clearClicks.second += 1;
          document.querySelectorAll("input[name=storeType]").forEach(input => input.checked = false);
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Delayed clear", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["filters"],
      workflowPhases: ["filterScenarios"],
      filterScenarioCoordinator: {
        async resolve({ filters }) {
          return {
            status: "ready",
            detail: "",
            filters: filters.slice(0, 2).map((filter) => ({
              index: filter.index,
              name: filter.name,
              value: filter.options[0],
            })),
          };
        },
      },
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      captureDom: async () => ({ rowHeaders: [] }),
      settleMs: 1,
    });

    assert.equal(workflow.status, "completed", JSON.stringify(workflow.stages));
    assert.equal(await page.evaluate(() => window.clearClicks.first), 1);
    assert.equal(await page.evaluate(() => window.clearClicks.second), 1);
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("captures Filter 1 as unverified when selecting it changes another filter", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-filter-side-effect-"));
  const coordinator = {
    async resolve({ phase }) {
      return phase === "filter2"
        ? {
          status: "unavailable",
          detail: "No further selection should be planned.",
          filters: [],
        }
        : {
          status: "ready",
          detail: "",
          eligibleFilterCount: 2,
          targetCount: 2,
          filters: [{ index: 0, name: "Facility", value: "North" }],
        };
    },
  };
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicer">
          <div class="slicerTitle">Facility</div>
          <button aria-label="Clear selections" id="clear-facility"></button>
          <button role="combobox" aria-haspopup="listbox" aria-expanded="false"
            aria-controls="closed-popup" id="facility-trigger">All</button>
        </div>
      </div>
      <div id="facility-popup" class="slicer-dropdown-popup" style="display:none">
        <div role="treeitem" class="slicerItemContainer" aria-selected="false">North</div>
        <div role="treeitem" class="slicerItemContainer" aria-selected="false">South</div>
      </div>
      <div class="visualContainer">
        <div class="slicer">
          <div class="slicerTitle">Time Selection</div>
          <button aria-label="Clear selections" id="clear-time"></button>
          <label><input type="radio" name="time" value="Fiscal Week" checked>Fiscal Week</label>
          <label><input type="radio" name="time" value="Fiscal Period">Fiscal Period</label>
        </div>
      </div>
      <script>
        const trigger = document.querySelector("#facility-trigger");
        const popup = document.querySelector("#facility-popup");
        const items = [...popup.querySelectorAll("[role=treeitem]")];
        trigger.addEventListener("click", () => {
          const opening = trigger.getAttribute("aria-expanded") !== "true";
          trigger.setAttribute("aria-expanded", String(opening));
          trigger.setAttribute("aria-controls", opening ? "facility-popup" : "closed-popup");
          popup.style.display = opening ? "block" : "none";
        });

        items.forEach(item => item.addEventListener("click", () => {
          items.forEach(option => option.setAttribute("aria-selected", String(option === item)));
          trigger.textContent = item.textContent;
          document.querySelector('input[name=time][value="Fiscal Period"]').checked = true;
        }));
        document.querySelector("#clear-facility").addEventListener("click", () => {
          items.forEach(item => item.setAttribute("aria-selected", "false"));
          trigger.textContent = "All";
        });
        document.querySelector("#clear-time").addEventListener("click", () => {
          document.querySelectorAll("input[name=time]").forEach(input => input.checked = false);
        });
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Filter side effect", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      filterScenarioCoordinator: coordinator,
      requirements: ["filters"],
      workflowPhases: ["filterScenarios"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      captureDom: async () => ({}),
      settleMs: 1,
    });

    const filter1 = workflow.workflowEvidence.find(
      (item) => item.scenarioName === "Filter 1 only",
    );
    assert.equal(workflow.status, "incomplete");
    assert.equal(workflow.filterScenarioScreenshots, 1);
    assert.equal(filter1.executionStatus, "Unable to Verify");
    assert.ok(
      fs.existsSync(path.join(temporaryDirectory, path.basename(filter1.screenshotPath))),
      filter1.screenshotPath,
    );
    assert.ok(filter1.detail.includes("other slicers unchanged: false"));
    assert.equal(await page.locator("input[name=time]:checked").inputValue(), "Fiscal Period");
    assert.equal(
      workflow.stages.find((stage) => stage.stage === "filter_2").status,
      "skipped",
    );
    assert.equal(
      workflow.workflowEvidence.some((item) => item.scenarioName === "Filter 1 plus Filter 2"),
      false,
    );
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("captures stable Filter 1 state when the selected value is not observed", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-filter-unobserved-"));
  const step = { action: "execute_qa_workflow", target: "report_page" };
  const watchdog = createScenarioWatchdog([step], { workflowPhases: ["filterScenarios"] });
  const captureRequirements = [];
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicer">
          <div class="slicerTitle">Facility</div>
          <button aria-label="Clear selections" id="clear-facility"></button>
          <button role="combobox" aria-haspopup="listbox" aria-expanded="false"
            aria-controls="closed-popup" id="facility-trigger">All</button>
        </div>
      </div>
      <div id="facility-popup" class="slicer-dropdown-popup" style="display:none">
        <div role="treeitem" class="slicerItemContainer" aria-selected="false">North</div>
      </div>
      <script>
        const trigger = document.querySelector("#facility-trigger");
        const popup = document.querySelector("#facility-popup");
        trigger.addEventListener("click", () => {
          const opening = trigger.getAttribute("aria-expanded") !== "true";
          trigger.setAttribute("aria-expanded", String(opening));
          trigger.setAttribute("aria-controls", opening ? "facility-popup" : "closed-popup");
          popup.style.display = opening ? "block" : "none";
        });
        document.querySelector("#clear-facility").addEventListener("click", () => {
          document.querySelector(".slicerItemContainer").setAttribute("aria-selected", "false");
          trigger.textContent = "All";
        });
      </script>
    `);
    assert.equal(watchdog.validateInitialDom({ valid: true }), true);
    watchdog.startExecution();
    watchdog.authorizeStep(0, step);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Unobserved filter", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["filters"],
      workflowPhases: ["filterScenarios"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      actionGate: {
        authorizeWorkflowAction: (...args) => watchdog.authorizeWorkflowAction(...args),
        getWorkflowActionGuidance: (...args) => watchdog.getWorkflowActionGuidance(...args),
        recordWorkflowAction: (...args) => watchdog.recordWorkflowAction(...args),
      },
      captureDom: async (_page, requestedRequirements) => {
        captureRequirements.push(requestedRequirements);
        return {
          captured: true,
          ...(requestedRequirements.includes("columnHeaders")
            ? {
              columnHeaders: [{
                text: "Store",
                associatedVisual: "dom-visual-3",
                associatedVisualStable: false,
              }],
            }
            : {}),
        };
      },
      settleMs: 1,
    });

    const filter1 = workflow.workflowEvidence.find(
      (item) => item.scenarioName === "Filter 1 only",
    );
    const snapshot = workflow.stateSnapshots.find(
      (item) => item.state === "workflow-filter-1-only",
    );
    assert.equal(workflow.filterScenarioScreenshots, 1);
    assert.equal(filter1.executionStatus, "Unable to Verify");
    assert.ok(filter1.screenshotPath);
    assert.ok(fs.existsSync(path.join(
      temporaryDirectory,
      path.basename(filter1.screenshotPath),
    )));
    assert.deepEqual(snapshot.dom, {
      captured: true,
      columnHeaders: [{
        text: "Store",
        associatedVisual: "dom-visual-3",
        associatedVisualStable: false,
      }],
    });
    assert.equal(
      captureRequirements.filter((requested) =>
        requested.includes("columnHeaders"),
      ).length,
      1,
    );
    assert.equal(
      workflow.stages.find((stage) => stage.stage === "filter_2").status,
      "skipped",
    );
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("ignores filter-pane updates when verifying non-target slicers", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-filter-pane-"));
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Region</div>
          <button aria-label="Clear selections" id="clear-region"></button>
          <label><input type="checkbox" name="region" value="East">East</label>
          <label><input type="checkbox" name="region" value="West">West</label>
        </div>
      </div>
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Store Type</div>
          <button aria-label="Clear selections" id="clear-store-type"></button>
          <label><input type="checkbox" name="storeType" value="Urban">Urban</label>
          <label><input type="checkbox" name="storeType" value="Rural">Rural</label>
        </div>
      </div>
      <div class="filterPane" id="filter-pane" style="display:none">
        <div class="filterCard">
          <div class="filterCardTitle">Region is not blank</div>
          <div class="filterCardValue">Filters on this visual, Region, is not blank</div>
        </div>
      </div>
      <script>
        document.querySelectorAll(".slicerContainer").forEach(container => {
          container.querySelector("button").addEventListener("click", () => {
            container.querySelectorAll("input").forEach(input => input.checked = false);
          });
        });
        document.querySelectorAll("input[name=region]").forEach(input =>
          input.addEventListener("change", () => {
            if (input.checked) document.querySelector("#filter-pane").style.display = "block";
          }));
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Filter pane update", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["filters"],
      workflowPhases: ["filterScenarios"],
      filterScenarioCoordinator: {
        async resolve({ filters }) {
          return {
            status: "ready",
            detail: "",
            coordinated: true,
            filters: filters.slice(0, 2).map((filter) => ({
              index: filter.index,
              name: filter.name,
              value: filter.options[0],
            })),
          };
        },
      },
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      captureDom: async () => ({}),
      settleMs: 1,
    });

    const filterEvidence = workflow.workflowEvidence.filter(
      (item) => item.scenarioName === "Filter 1 only" ||
        item.scenarioName === "Filter 1 plus Filter 2",
    );
    assert.equal(workflow.status, "completed", JSON.stringify(workflow.stages));
    assert.equal(workflow.filterScenarioScreenshots, 2);
    assert.deepEqual(filterEvidence.map((item) => item.executionStatus), [
      "completed",
      "completed",
    ]);
    assert.deepEqual(filterEvidence.map((item) => item.selectedFilters), [
      [{ name: "Region", value: "East" }],
      [
        { name: "Region", value: "East" },
        { name: "Store Type", value: "Urban" },
      ],
    ]);
    for (const evidence of filterEvidence) {
      assert.ok(fs.existsSync(path.join(
        temporaryDirectory,
        path.basename(evidence.screenshotPath),
      )));
    }
  } finally {
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("replans Filter 2 when Filter 1 removes the initially available value", async () => {
  const browser = await chromium.launch({ headless: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-filter2-failure-"));
  const originalRandom = Math.random;
  Math.random = () => 0.999;
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Region</div>
          <button aria-label="Clear selections" id="clear-region"></button>
          <label><input type="checkbox" name="region" value="East">East</label>
          <label><input type="checkbox" name="region" value="West">West</label>
        </div>
      </div>
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Time Period</div>
          <button aria-label="Clear selections" id="clear-time"></button>
          <button role="combobox" aria-haspopup="listbox" aria-expanded="false"
            aria-controls="closed-popup" id="time-trigger">All</button>
        </div>
      </div>
      <div id="time-popup" class="slicer-dropdown-popup" role="listbox"
        style="display:none;height:80px;overflow-y:auto">
        <div role="option" class="slicerItemContainer" aria-selected="false" id="week-01">Week 01</div>
        <div role="option" class="slicerItemContainer" aria-selected="false">Week 02</div>
      </div>
      <script>
        const trigger = document.querySelector("#time-trigger");
        const popup = document.querySelector("#time-popup");
        trigger.addEventListener("click", () => {
          const opening = trigger.getAttribute("aria-expanded") !== "true";
          trigger.setAttribute("aria-expanded", String(opening));
          trigger.setAttribute("aria-controls", opening ? "time-popup" : "closed-popup");
          popup.style.display = opening ? "block" : "none";
        });
        popup.querySelectorAll("[role=option]").forEach(option =>
          option.addEventListener("click", () => {
            option.setAttribute("aria-selected", "true");
            trigger.textContent = option.textContent;
            trigger.setAttribute("aria-expanded", "false");
            popup.style.display = "none";
          }));
        document.querySelector("#clear-region").addEventListener("click", () => {
          document.querySelectorAll("input[name=region]").forEach(input => input.checked = false);
        });
        document.querySelector("#clear-time").addEventListener("click", () => {
          trigger.textContent = "All";
          trigger.setAttribute("aria-expanded", "false");
          popup.style.display = "none";
        });
        document.querySelectorAll("input[name=region]").forEach(input =>
          input.addEventListener("change", () => document.querySelector("#week-01")?.remove()));
      </script>
    `);
    const workflow = await executeInteractiveWorkflow({
      page,
      tab: { name: "Failed cumulative filter", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: ["filters"],
      workflowPhases: ["filterScenarios"],
      screenshotDirectory: temporaryDirectory,
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() { throw new Error("Missing credentials"); } },
      captureDom: async () => ({}),
      settleMs: 1,
    });

    const filter1 = workflow.workflowEvidence.find(
      (item) => item.scenarioName === "Filter 1 only",
    );
    const filter2 = workflow.workflowEvidence.find(
      (item) => item.scenarioName === "Filter 1 plus Filter 2",
    );
    assert.equal(filter1.executionStatus, "completed");
    assert.equal(filter2.executionStatus, "completed");
    assert.deepEqual(filter2.selectedFilters, [
      filter1.selectedFilters[0],
      { name: "Time Period", value: "Week 02" },
    ]);
    assert.equal(await page.locator("#time-trigger").innerText(), "Week 02");
  } finally {
    Math.random = originalRandom;
    await browser.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("surfaces workflow errors without attempting a report reset", async () => {
  const page = {
    locator() {
      return {
        filter() {
          return this;
        },
        async count() {
          return 0;
        },
      };
    },
    async evaluate() {
      throw new Error("workflow failed");
    },
    async waitForTimeout() {
      throw new Error("workflow failed");
    },
  };

  await assert.rejects(
    executeInteractiveWorkflow({
      page,
      tab: { name: "Inventory", sourceIndex: -1, selector: null },
      dashboardName: "Dashboard A",
      requirements: [],
      screenshotDirectory: os.tmpdir(),
      relativeDirectory: "screenshots/dashboard-0/tab-0",
      agent: { async ai() {} },
      captureDom: async () => ({}),
      settleMs: 1,
    }),
    /workflow failed/,
  );
});
