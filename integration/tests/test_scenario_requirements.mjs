import assert from "node:assert/strict";
import test from "node:test";
import { includeCustomRequirements } from "../public/custom_requirements.js";
import {
  applySkippedRequirements,
  resolveRequirements,
} from "../scenario_requirements.mjs";

test("custom Other row-header requests enable visual and row-header extraction", () => {
  assert.deepEqual(
    includeCustomRequirements([], "need row heades for this report"),
    ["dom", "visuals", "rowHeaders"],
  );
  assert.deepEqual(
    includeCustomRequirements([], "please extract and compare row headers as well"),
    ["dom", "visuals", "rowHeaders"],
  );
});

test("custom row-header requests preserve selected requirements without duplicates", () => {
  assert.deepEqual(
    includeCustomRequirements(["filters", "rowHeaders"], "please capture row headers"),
    ["filters", "rowHeaders", "dom", "visuals"],
  );
});

test("unrelated custom instructions do not add row-header extraction", () => {
  assert.deepEqual(
    includeCustomRequirements(["filters"], "capture the dashboard title"),
    ["filters"],
  );
});

test("scenario discovery adds its DOM inventory without returning values", () => {
  assert.deepEqual(
    resolveRequirements(["columnHeaders", "values"], { scenarioDiscovery: true }),
    ["columnHeaders", "dom", "visuals"],
  );
});

test("full workflow requirements follow the selected interaction phases", () => {
  assert.deepEqual(
    resolveRequirements(["columnHeaders"], {
      fullScenarioWorkflow: true,
      workflowPhases: ["filterScenarios"],
    }),
    [
      "columnHeaders",
      "dom",
      "visuals",
      "filters",
      "filterOptions",
    ],
  );
});

test("explicit filter plans do not require complete options for unrelated slicers", () => {
  assert.deepEqual(
    resolveRequirements(["dom"], {
      fullScenarioWorkflow: true,
      workflowPhases: ["filterScenarios"],
      filterPlan: true,
    }),
    ["dom", "visuals", "filters"],
  );
  assert.deepEqual(
    resolveRequirements(["filterOptions"], {
      fullScenarioWorkflow: true,
      workflowPhases: ["filterScenarios"],
      filterPlan: true,
    }),
    ["filterOptions", "dom", "visuals", "filters"],
  );
});

test("hierarchy phases request their level-specific header evidence", () => {
  assert.deepEqual(
    resolveRequirements([], {
      fullScenarioWorkflow: true,
      workflowPhases: ["drillDown"],
    }),
    ["dom", "visuals", "filters", "drillDown", "columnHeaders"],
  );
  assert.deepEqual(
    resolveRequirements([], {
      fullScenarioWorkflow: true,
      workflowPhases: ["hierarchyExpansion"],
    }),
    ["dom", "visuals", "filters", "drillExpand", "columnHeaders", "rowHeaders"],
  );
});

test("hierarchy workflow phases keep required headers despite generated skip reasons", () => {
  const workflowPhases = ["hierarchyExpansion", "drillDown", "filterScenarios"];
  const resolvedRequirements = resolveRequirements(
    ["dom", "drillDown", "drillExpand", "visuals", "filters"],
    { fullScenarioWorkflow: true, workflowPhases },
  );
  const requirements = applySkippedRequirements(
    resolvedRequirements,
    {
      columnHeaders: "No table or matrix visual was identified.",
      rowHeaders: "No table or matrix visual was identified.",
      values: "No table or matrix visual was identified.",
    },
    { fullScenarioWorkflow: true, workflowPhases },
  );

  assert.deepEqual(requirements, [
    "dom",
    "drillDown",
    "drillExpand",
    "visuals",
    "filters",
    "columnHeaders",
    "rowHeaders",
    "filterOptions",
  ]);
});

test("filter-only workflows still honor generated header skip reasons", () => {
  const workflowPhases = ["filterScenarios"];
  const resolvedRequirements = resolveRequirements(
    ["columnHeaders", "rowHeaders"],
    { fullScenarioWorkflow: true, workflowPhases },
  );
  const requirements = applySkippedRequirements(
    resolvedRequirements,
    {
      columnHeaders: "No table or matrix visual was identified.",
      rowHeaders: "No table or matrix visual was identified.",
    },
    { fullScenarioWorkflow: true, workflowPhases },
  );

  assert.deepEqual(requirements, ["dom", "visuals", "filters", "filterOptions"]);
});

test("workflow baseline and final capture can run without optional phases", () => {
  assert.deepEqual(
    resolveRequirements(["columnHeaders"], {
      fullScenarioWorkflow: true,
      workflowPhases: [],
    }),
    ["columnHeaders", "dom", "visuals", "filters"],
  );
});

test("missing phase selections preserve the legacy full-workflow defaults", () => {
  assert.deepEqual(
    resolveRequirements(["columnHeaders"], { fullScenarioWorkflow: true }),
    [
      "columnHeaders",
      "dom",
      "visuals",
      "filters",
      "drillDown",
      "drillExpand",
      "rowHeaders",
      "filterOptions",
    ],
  );
});

test("discovery retains filter detection when option capture was requested", () => {
  assert.deepEqual(
    resolveRequirements(["filters", "filterOptions"], { scenarioDiscovery: true }),
    ["filters", "dom", "visuals"],
  );
});
