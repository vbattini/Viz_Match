import assert from "node:assert/strict";
import test from "node:test";
import {
  createScenarioWatchdog,
  validateDomSnapshot,
  validateScenarioPlans,
  validateScenarioSteps,
} from "../scenario_watchdog.mjs";

const baseSteps = [
  { action: "open_dashboard", target: "report_url" },
  { action: "wait_for_render", target: "report_page" },
  { action: "clear_slicer_selections", target: "all_slicers" },
  { action: "initial_discovery", target: "report_page" },
  { action: "extract_dom", target: "report_page" },
];

const domSnapshot = {
  page: { url: "https://app.powerbi.com/report" },
  domFeatures: { visualContainers: [{ visualType: "Table" }] },
  visuals: [{ visualType: "Table" }],
  rowHeaders: [{ text: "Store" }],
};

function evidenceForStep(index) {
  const action = baseSteps[index].action;
  if (action === "open_dashboard") return { page_url: "https://app.powerbi.com/report" };
  if (action === "wait_for_render") return { render_ready: true };
  if (action === "clear_slicer_selections") {
    return { slicer_clear: { clearedSlicerNames: [] }, render_ready: true };
  }
  return { dom_snapshot: domSnapshot };
}

test("requires explicit slicer clearing before initial discovery", () => {
  const stepsWithoutClear = baseSteps.filter(
    (step) => step.action !== "clear_slicer_selections",
  );
  const validation = validateScenarioSteps(stepsWithoutClear, {
    requirements: ["dom"],
  });

  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((error) =>
    error.includes("clear_slicer_selections"),
  ));
});

test("validates requested DOM fields without treating empty inventories as schema errors", () => {
  const validation = validateDomSnapshot(domSnapshot, ["dom", "visuals", "filters"]);

  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((error) => error.includes("'filters'")));

  const complete = validateDomSnapshot(
    { ...domSnapshot, filters: [] },
    ["dom", "visuals", "filters"],
  );
  assert.equal(complete.valid, true);
  assert.ok(complete.warnings.some((warning) => warning.includes("'filters'")));
});

test("accepts string labels in drill-control inventories", () => {
  const validation = validateDomSnapshot({
    ...domSnapshot,
    drillDown: ["Drill down", "Go to next level"],
    drillThrough: [],
    drillExpand: ["Expand all down one level"],
  }, ["drillDown", "drillThrough", "drillExpand"]);

  assert.equal(validation.valid, true, validation.errors.join("; "));

  const malformed = validateDomSnapshot({
    ...domSnapshot,
    drillDown: [" "],
  }, ["drillDown"]);
  assert.equal(malformed.valid, false);
  assert.ok(malformed.errors.some((error) => error.includes("malformed 'drillDown'")));
});

test("resolves headers against the visual descriptor's fallback association", () => {
  const descriptorAssociation = "Sales by Region | Store | Total";
  const validation = validateDomSnapshot({
    ...domSnapshot,
    visuals: [{
      id: "visual-1",
      visualTitle: "Sales by Region",
      associatedVisual: descriptorAssociation,
    }],
    columnHeaders: [{
      text: "Store",
      associatedVisual: descriptorAssociation,
    }],
  }, ["columnHeaders"]);

  assert.equal(validation.valid, true, validation.errors.join("; "));
});

test("warns rather than blocks on unmatched text-only visual associations", () => {
  const validation = validateDomSnapshot({
    ...domSnapshot,
    visuals: [
      { id: "visual-1", visualTitle: "Sales by Region" },
      { id: "visual-2", visualTitle: "Sales Detail" },
    ],
    columnHeaders: [{
      text: "201805",
      associatedVisual: "Scroll up Scroll down Fiscal Period 201805 Category Week Ending",
    }],
  }, ["columnHeaders"]);

  assert.equal(validation.valid, true, validation.errors.join("; "));
  assert.ok(validation.warnings.some((warning) =>
    warning.includes("text-only visual association"),
  ));
});

test("blocks headers with an unknown explicit visual identity", () => {
  const validation = validateDomSnapshot({
    ...domSnapshot,
    visuals: [
      { id: "visual-1", visualTitle: "Sales by Region" },
      { id: "visual-2", visualTitle: "Sales Detail" },
    ],
    columnHeaders: [{
      text: "201805",
      visualId: "unknown-visual",
    }],
  }, ["columnHeaders"]);

  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((error) =>
    error.includes("references an unknown visual"),
  ));
});

test("accepts row headers tied to an identified visual among multiple visuals", () => {
  const descriptorAssociation = "Sales by Region | Store | Total";
  const validation = validateDomSnapshot({
    ...domSnapshot,
    visuals: [
      { id: "visual-1", visualTitle: "Sales by Region" },
      {
        id: "visual-2",
        visualTitle: "Sales Detail",
        associatedVisual: descriptorAssociation,
      },
    ],
    rowHeaders: [{
      role: "rowheader",
      text: "IPLH - Core Store",
      associatedVisual: descriptorAssociation,
    }],
  }, ["rowHeaders"]);

  assert.equal(validation.valid, true, validation.errors.join("; "));
});

test("requires ordered discovery actions and only the actions requested by the user", () => {
  const valid = validateScenarioSteps(
    [...baseSteps, { action: "extract_visuals", target: "all_visible_visuals" }],
    { requirements: ["dom", "visuals"] },
  );
  assert.equal(valid.valid, true);

  const invalidOrder = validateScenarioSteps(
    [baseSteps[0], baseSteps[2], baseSteps[1], ...baseSteps.slice(3)],
    { requirements: ["dom"] },
  );
  assert.ok(invalidOrder.errors.some((error) => error.includes("discovery sequence")));

  const extraAction = validateScenarioSteps(
    [...baseSteps, { action: "extract_values", target: "table" }],
    { requirements: ["dom"] },
  );
  assert.ok(extraAction.errors.some((error) => error.includes("unapproved actions")));

  const wrongTarget = validateScenarioSteps(
    [...baseSteps.slice(0, 3), { action: "extract_dom", target: "visual_container" }],
    { requirements: ["dom"] },
  );
  assert.ok(wrongTarget.errors.some((error) => error.includes("not allowed for action 'extract_dom'")));
});

test("rejects unknown actions, excessive steps, and duplicate page plans", () => {
  const unknown = validateScenarioSteps(
    [...baseSteps, { action: "arbitrary_browser_action", target: "report_page" }],
    { requirements: ["dom"] },
  );
  assert.ok(unknown.errors.some((error) => error.includes("unsupported action")));

  const tooMany = validateScenarioSteps(
    [...baseSteps, ...Array.from({ length: 2 }, () => ({
      action: "extract_dom",
      target: "report_page",
    }))],
    { requirements: ["dom"], maxSteps: 5 },
  );
  assert.ok(tooMany.errors.some((error) => error.includes("limit is 5")));

  const plan = { page: "Report", steps: baseSteps };
  const duplicatePages = validateScenarioPlans([plan, plan], { requirements: ["dom"] });
  assert.ok(duplicatePages.errors.some((error) => error.includes("Duplicate scenario plan")));
});

test("requires a row-header comparison assertion when row headers are requested", () => {
  const steps = [
    ...baseSteps,
    { action: "execute_qa_workflow", target: "report_page" },
  ];
  const plan = {
    page: "Report",
    steps,
    expect: [{
      same_layout: true,
      same_visual_structure: true,
      same_interaction_controls: true,
    }],
  };
  const missing = validateScenarioPlans([plan], {
    requirements: ["dom", "rowHeaders"],
    useMidscene: true,
  });

  test("allows row-header checks to be skipped when no row-header action is planned", () => {
    const plan = {
      page: "Report",
      steps: baseSteps,
      expect: [{
        same_layout: true,
        same_visual_structure: true,
        same_interaction_controls: true,
      }],
    };
    const result = validateScenarioPlans([plan], {
      requirements: ["dom", "rowHeaders"],
    });
    assert.equal(result.valid, true);
  });

  test("allows skipped row-header requirements in a full workflow plan", () => {
    const plan = {
      page: "Report",
      steps: [
        ...baseSteps,
        { action: "execute_qa_workflow", target: "report_page" },
      ],
      expect: [{
        same_layout: true,
        same_visual_structure: true,
        same_interaction_controls: true,
      }],
    };
    const result = validateScenarioPlans([plan], {
      requirements: ["dom", "rowHeaders"],
      useMidscene: true,
      skippedRequirements: { rowHeaders: true },
    });
    assert.equal(result.valid, true);
  });

  test("does not require table extraction actions marked as skipped", () => {
    const plan = {
      page: "Report",
      steps: [
        ...baseSteps,
        { action: "extract_visuals", target: "report_page" },
      ],
      expect: [{
        same_layout: true,
        same_visual_structure: true,
        same_interaction_controls: true,
      }],
    };
    const result = validateScenarioPlans([plan], {
      requirements: ["dom", "visuals", "columnHeaders", "values"],
      skippedRequirements: {
        columnHeaders: "No table target.",
        values: "No table target.",
      },
    });
    assert.equal(result.valid, true);
  });
  assert.ok(missing.errors.some((error) => error.includes("same_row_headers")));

  const valid = validateScenarioPlans([{
    ...plan,
    expect: [{
      ...plan.expect[0],
      same_row_headers: true,
    }],
  }], {
    requirements: ["dom", "rowHeaders"],
    useMidscene: true,
  });
  assert.equal(valid.valid, true, valid.errors.join("; "));
});

test("requires exactly one full workflow after DOM extraction in Midscene mode", () => {
  const workflow = validateScenarioSteps(
    [...baseSteps, { action: "execute_qa_workflow", target: "report_page" }],
    { requirements: ["dom", "filters"], useMidscene: true },
  );
  assert.equal(workflow.valid, true);

  const missing = validateScenarioSteps(baseSteps, {
    requirements: ["dom"],
    useMidscene: true,
  });
  assert.ok(missing.errors.some((error) => error.includes("execute_qa_workflow")));
});

test("allows a filter-plan Playwright workflow without Midscene", () => {
  const steps = [
    ...baseSteps,
    { action: "execute_qa_workflow", target: "current_report_page" },
  ];
  const valid = validateScenarioSteps(steps, {
    requirements: ["dom", "filters"],
    filterPlanWorkflow: true,
  });
  assert.equal(valid.valid, true, valid.errors.join("; "));

  const missingWorkflow = validateScenarioSteps(
    steps.filter((step) => step.action !== "execute_qa_workflow"),
    {
      requirements: ["dom", "filters"],
      filterPlanWorkflow: true,
    },
  );
  assert.ok(missingWorkflow.errors.some((error) =>
    error.includes("execute_qa_workflow"),
  ));
});

test("allows the random filter workflow without Midscene", () => {
  const steps = [
    ...baseSteps,
    { action: "execute_qa_workflow", target: "current_report_page" },
  ];
  const requirements = [
    "dom",
    "allReportFeatures",
    "drillDown",
    "drillThrough",
    "drillExpand",
    "columnHeaders",
    "rowHeaders",
    "values",
    "visuals",
    "filters",
    "filterOptions",
  ];
  const valid = validateScenarioSteps(steps, {
    requirements,
    filterPlanWorkflow: true,
  });
  assert.equal(valid.valid, true, valid.errors.join("; "));

  const missingWorkflow = validateScenarioSteps(
    steps.filter((step) => step.action !== "execute_qa_workflow"),
    {
      requirements,
      filterPlanWorkflow: true,
    },
  );
  assert.ok(missingWorkflow.errors.some((error) =>
    error.includes("execute_qa_workflow"),
  ));

  const unrequestedDrill = validateScenarioSteps([
    ...baseSteps,
    {
      action: "find_drillable_visual",
      target: "visual_container",
      target_id: "Active Dashboard Alerts:",
    },
    { action: "execute_qa_workflow", target: "current_report_page" },
  ], {
    requirements,
    filterPlanWorkflow: true,
  });
  assert.ok(unrequestedDrill.errors.some((error) =>
    error.includes("unapproved actions"),
  ));
});

test("requires DOM identities for visual-specific actions", () => {
  const stepsWithoutIdentity = [
    ...baseSteps,
    { action: "find_drillable_visual", target: "visual_container" },
    { action: "drill_down", target: "data_point_or_hierarchy" },
  ];
  const missingIdentity = validateScenarioSteps(stepsWithoutIdentity, {
    requirements: ["dom", "drillDown"],
  });
  assert.ok(missingIdentity.errors.some((error) => error.includes("requires a live DOM target_id")));

  const withIdentity = validateScenarioSteps([
    ...baseSteps,
    {
      action: "find_drillable_visual",
      target: "visual_container",
      target_id: "visual-17",
    },
    {
      action: "drill_down",
      target: "data_point_or_hierarchy",
      target_id: "visual-17",
    },
  ], {
    requirements: ["dom", "drillDown"],
  });
  assert.equal(withIdentity.valid, true);
});

test("watchdog authorizes only the next planned action and completes with evidence", () => {
  const watchdog = createScenarioWatchdog(baseSteps);
  assert.equal(watchdog.validateInitialDom(validateDomSnapshot(domSnapshot, ["dom"])), true);
  watchdog.startExecution();

  baseSteps.forEach((step, index) => {
    const guidance = watchdog.authorizeStep(index, step);
    if (index === 0) {
      assert.equal(guidance.action, step.action);
      assert.equal(guidance.target, step.target);
      assert.deepEqual(guidance.requiredEvidence, ["page_url"]);
      assert.ok(guidance.instruction);
      assert.ok(guidance.safeFallback);
    }
    const evidence = evidenceForStep(index);
    assert.equal(watchdog.recordStep(index, "captured", "", evidence), true);
  });

  const result = watchdog.finish({ valid: true });
  assert.equal(result.status, "completed");
  assert.equal(result.steps.length, baseSteps.length);
});

test("watchdog blocks stale targets and missing terminal evidence", () => {
  const staleTargetWatchdog = createScenarioWatchdog(baseSteps);
  staleTargetWatchdog.validateInitialDom(validateDomSnapshot(domSnapshot, ["dom"]));
  staleTargetWatchdog.startExecution();
  assert.throws(
    () => staleTargetWatchdog.authorizeStep(0, baseSteps[0], {
      valid: false,
      detail: "The active report page is no longer available.",
    }),
    /no longer available/,
  );
  assert.equal(staleTargetWatchdog.finish({ valid: false }).status, "incomplete");

  const missingEvidenceWatchdog = createScenarioWatchdog(baseSteps);
  missingEvidenceWatchdog.validateInitialDom(validateDomSnapshot(domSnapshot, ["dom"]));
  missingEvidenceWatchdog.startExecution();
  missingEvidenceWatchdog.authorizeStep(0, baseSteps[0]);
  assert.equal(missingEvidenceWatchdog.recordStep(0, "already_open"), false);
  assert.equal(missingEvidenceWatchdog.finish({ valid: true }).status, "incomplete");
});

test("nested workflow actions require an approved parent, target, and evidence", () => {
  const steps = [
    ...baseSteps,
    { action: "execute_qa_workflow", target: "report_page" },
  ];
  const watchdog = createScenarioWatchdog(steps, {
    workflowPhases: ["filterScenarios"],
  });
  watchdog.validateInitialDom(validateDomSnapshot(domSnapshot, ["dom"]));
  watchdog.startExecution();
  for (let index = 0; index < baseSteps.length; index += 1) {
    watchdog.authorizeStep(index, baseSteps[index]);
    const evidence = evidenceForStep(index);
    assert.equal(watchdog.recordStep(index, "captured", "", evidence), true);
  }
  const workflowIndex = baseSteps.length;
  const workflowGuidance = watchdog.authorizeStep(workflowIndex, steps[workflowIndex]);
  assert.equal(workflowGuidance.action, "execute_qa_workflow");
  assert.equal(workflowGuidance.target, "report_page");
  assert.ok(workflowGuidance.allowedWorkflowActions.includes("select_filter_value"));
  assert.ok(!workflowGuidance.allowedWorkflowActions.includes("drill_down"));
  assert.throws(
    () => watchdog.authorizeWorkflowAction("drill_down", "visual_container"),
    /not enabled/,
  );
  assert.equal(
    watchdog.recordStep(workflowIndex, "completed", "", { workflow_completed: true }),
    false,
  );
  const result = watchdog.finish({ valid: true });
  assert.equal(result.status, "incomplete");
  assert.ok(result.events.some((event) => event.state === "workflow_action_blocked"));
});

test("reports the workflow failure detail when completion evidence is false", () => {
  const steps = [
    ...baseSteps,
    { action: "execute_qa_workflow", target: "report_page" },
  ];
  const watchdog = createScenarioWatchdog(steps, {
    workflowPhases: ["filterScenarios"],
  });
  watchdog.validateInitialDom(validateDomSnapshot(domSnapshot, ["dom"]));
  watchdog.startExecution();
  for (let index = 0; index < baseSteps.length; index += 1) {
    watchdog.authorizeStep(index, baseSteps[index]);
    const evidence = evidenceForStep(index);
    assert.equal(watchdog.recordStep(index, "captured", "", evidence), true);
  }
  const workflowIndex = baseSteps.length;
  watchdog.authorizeStep(workflowIndex, steps[workflowIndex]);
  assert.equal(
    watchdog.recordStep(
      workflowIndex,
      "incomplete",
      JSON.stringify({
        workflowFailureSummary: "The final read-only state capture did not stabilize.",
      }),
      { workflow_completed: false },
    ),
    false,
  );

  const result = watchdog.finish({ valid: true });
  assert.match(result.failureReason, /final read-only state capture did not stabilize/i);
});

test("allows one read-only final capture after a nested action fails", () => {
  const steps = [
    ...baseSteps,
    { action: "execute_qa_workflow", target: "report_page" },
  ];
  const watchdog = createScenarioWatchdog(steps, {
    workflowPhases: ["filterScenarios"],
  });
  watchdog.validateInitialDom(validateDomSnapshot(domSnapshot, ["dom"]));
  watchdog.startExecution();
  for (let index = 0; index < baseSteps.length; index += 1) {
    watchdog.authorizeStep(index, baseSteps[index]);
    const evidence = evidenceForStep(index);
    assert.equal(watchdog.recordStep(index, "captured", "", evidence), true);
  }
  const workflowIndex = baseSteps.length;
  const workflowGuidance = watchdog.authorizeStep(workflowIndex, steps[workflowIndex]);
  assert.deepEqual(
    workflowGuidance.allowedWorkflowActions,
    ["capture_state", "read_filter_options", "clear_slicer_selection", "select_filter_value",
      "verify_filter_selection", "capture_filter_state"],
  );

  const failedAction = watchdog.authorizeWorkflowAction(
    "clear_slicer_selection",
    "filter",
  );
  const actionGuidance = watchdog.getWorkflowActionGuidance(failedAction);
  assert.equal(actionGuidance.action, "clear_slicer_selection");
  assert.equal(actionGuidance.target, "filter");
  assert.deepEqual(actionGuidance.requiredEvidence, ["slicer_state"]);
  assert.ok(actionGuidance.guardrails.some((guardrail) => guardrail.includes("approved target")));
  assert.ok(actionGuidance.safeFallback.includes("read-only final capture"));
  assert.equal(
    watchdog.recordWorkflowAction(failedAction, "failed", {}, "slicer click timed out"),
    false,
  );
  const finalCapture = watchdog.authorizeWorkflowAction("capture_state", "report_page");
  assert.equal(
    watchdog.recordWorkflowAction(finalCapture, "completed", {
      dom_snapshot: { rowHeaders: [{ text: "Store" }] },
    }),
    true,
  );
  assert.throws(
    () => watchdog.authorizeWorkflowAction("capture_state", "report_page"),
    /slicer click timed out/,
  );
  assert.throws(
    () => watchdog.authorizeWorkflowAction("select_filter_value", "filter_option"),
    /slicer click timed out/,
  );
  assert.equal(
    watchdog.recordStep(workflowIndex, "observed", "Workflow incomplete.", {
      workflow_completed: false,
    }),
    false,
  );

  const result = watchdog.finish({ valid: true });
  assert.equal(result.status, "incomplete");
  assert.deepEqual(result.workflowActions[0].guidance, actionGuidance);
  assert.ok(result.steps.at(-1).missingEvidence.includes("nested_workflow_failure"));
  assert.ok(result.workflowActions.some(
    (action) => action.action === "capture_state" && action.outcome === "completed",
  ));
  assert.match(result.failureReason, /slicer click timed out/);
});

test("records changed-filter verification as unverified and allows its screenshot", () => {
  const steps = [
    ...baseSteps,
    { action: "execute_qa_workflow", target: "report_page" },
  ];
  const watchdog = createScenarioWatchdog(steps, {
    workflowPhases: ["filterScenarios"],
  });
  watchdog.validateInitialDom(validateDomSnapshot(domSnapshot, ["dom"]));
  watchdog.startExecution();
  for (let index = 0; index < baseSteps.length; index += 1) {
    watchdog.authorizeStep(index, baseSteps[index]);
    const evidence = evidenceForStep(index);
    assert.equal(watchdog.recordStep(index, "captured", "", evidence), true);
  }
  const workflowIndex = baseSteps.length;
  watchdog.authorizeStep(workflowIndex, steps[workflowIndex]);

  const verification = watchdog.authorizeWorkflowAction(
    "verify_filter_selection",
    "filter",
  );
  assert.equal(
    watchdog.recordWorkflowAction(
      verification,
      "unverified",
      {
        selected_filter_value: { name: "Region", value: "North" },
        filter_selection_observed: true,
        other_filters_unchanged: false,
        render_ready: true,
      },
      "Another filter changed during selection.",
    ),
    true,
  );
  assert.throws(
    () => watchdog.authorizeWorkflowAction("select_filter_value", "filter_option"),
    /Another filter changed during selection/,
  );

  const filterCapture = watchdog.authorizeWorkflowAction(
    "capture_filter_state",
    "filter",
  );
  assert.equal(
    watchdog.recordWorkflowAction(filterCapture, "completed", {
      dom_snapshot: domSnapshot,
      screenshot: "filter-1-only.png",
    }),
    true,
  );
  const finalCapture = watchdog.authorizeWorkflowAction("capture_state", "report_page");
  assert.equal(
    watchdog.recordWorkflowAction(finalCapture, "completed", {
      dom_snapshot: domSnapshot,
    }),
    true,
  );
  assert.equal(watchdog.recordStep(workflowIndex, "observed", "Filter state is unverified.", {
    workflow_completed: false,
  }), false);
  const result = watchdog.finish({ valid: true });
  assert.deepEqual(result.workflowActions[0].missingEvidence, []);
  assert.equal(result.workflowActions[0].outcome, "unverified");
  assert.equal(result.workflowActions[1].outcome, "completed");
  assert.equal(result.workflowActions[2].outcome, "completed");
});

test("allows a stable unobserved filter selection to be captured once", () => {
  const steps = [
    ...baseSteps,
    { action: "execute_qa_workflow", target: "report_page" },
  ];
  const watchdog = createScenarioWatchdog(steps, {
    workflowPhases: ["filterScenarios"],
  });
  watchdog.validateInitialDom(validateDomSnapshot(domSnapshot, ["dom"]));
  watchdog.startExecution();
  for (let index = 0; index < baseSteps.length; index += 1) {
    watchdog.authorizeStep(index, baseSteps[index]);
    assert.equal(watchdog.recordStep(index, "captured", "", evidenceForStep(index)), true);
  }
  const workflowIndex = baseSteps.length;
  watchdog.authorizeStep(workflowIndex, steps[workflowIndex]);

  const selection = watchdog.authorizeWorkflowAction("select_filter_value", "filter_option");
  assert.equal(watchdog.recordWorkflowAction(selection, "unverified", {
    selected_filter_value: null,
    render_ready: true,
  }, "The selected value was not observed."), true);
  assert.throws(
    () => watchdog.authorizeWorkflowAction("select_filter_value", "filter_option"),
    /selected value was not observed/i,
  );
  const filterCapture = watchdog.authorizeWorkflowAction("capture_filter_state", "filter");
  assert.equal(watchdog.recordWorkflowAction(filterCapture, "completed", {
    dom_snapshot: domSnapshot,
    screenshot: "filter-1-only.png",
  }), true);
  assert.equal(watchdog.recordStep(workflowIndex, "observed", "Filter state is unverified.", {
    workflow_completed: false,
  }), false);

  const result = watchdog.finish({ valid: true });
  assert.equal(result.workflowActions[0].outcome, "unverified");
  assert.deepEqual(result.workflowActions[0].missingEvidence, ["selected_filter_value"]);
  assert.equal(result.workflowActions[1].outcome, "completed");
});

test("allows a verified Drill up recovery before expansion after unverified drill-down", () => {
  const steps = [...baseSteps, { action: "execute_qa_workflow", target: "report_page" }];
  const watchdog = createScenarioWatchdog(steps, {
    workflowPhases: ["drillDown", "hierarchyExpansion"],
  });
  watchdog.validateInitialDom(validateDomSnapshot(domSnapshot, ["dom"]));
  watchdog.startExecution();
  for (let index = 0; index < baseSteps.length; index += 1) {
    watchdog.authorizeStep(index, baseSteps[index]);
    const evidence = evidenceForStep(index);
    assert.equal(watchdog.recordStep(index, "captured", "", evidence), true);
  }
  const workflowIndex = baseSteps.length;
  watchdog.authorizeStep(workflowIndex, steps[workflowIndex]);

  const drill = watchdog.authorizeWorkflowAction("drill_down", "visual_container");
  assert.equal(watchdog.recordWorkflowAction(drill, "unverified", {
    visual_state_verified: false,
    render_ready: true,
  }), true);
  const reset = watchdog.authorizeWorkflowAction("reset_hierarchy", "visual_container");
  assert.equal(watchdog.recordWorkflowAction(reset, "completed", {
    visual_state_verified: true,
    render_ready: true,
  }), true);
  const expand = watchdog.authorizeWorkflowAction("expand_hierarchy", "visual_container");
  assert.equal(watchdog.recordWorkflowAction(expand, "completed", {
    visual_state_verified: true,
    render_ready: true,
  }), true);

  assert.equal(
    watchdog.recordStep(workflowIndex, "completed",     "Expansion ran after verified Drill up recovery.", {
      workflow_completed: true,
    }),
    true,
  );
  const result = watchdog.finish({ valid: true });
  assert.equal(result.status, "completed");
  assert.deepEqual(
    result.workflowActions.map(({ action, outcome }) => [action, outcome]),
    [
      ["drill_down", "unverified"],
      ["reset_hierarchy", "completed"],
      ["expand_hierarchy", "completed"],
    ],
  );
  assert.ok(result.events.some((event) => event.state === "workflow_action_recovered"));
});

test("does not resume hierarchy when Drill up recovery cannot be verified", () => {
  const steps = [...baseSteps, { action: "execute_qa_workflow", target: "report_page" }];
  const watchdog = createScenarioWatchdog(steps, {
    workflowPhases: ["drillDown", "hierarchyExpansion"],
  });
  watchdog.validateInitialDom(validateDomSnapshot(domSnapshot, ["dom"]));
  watchdog.startExecution();
  for (let index = 0; index < baseSteps.length; index += 1) {
    watchdog.authorizeStep(index, baseSteps[index]);
    const evidence = evidenceForStep(index);
    assert.equal(watchdog.recordStep(index, "captured", "", evidence), true);
  }
  const workflowIndex = baseSteps.length;
  watchdog.authorizeStep(workflowIndex, steps[workflowIndex]);

  const drill = watchdog.authorizeWorkflowAction("drill_down", "visual_container");
  assert.equal(watchdog.recordWorkflowAction(drill, "unverified", {
    visual_state_verified: false,
    render_ready: true,
  }), true);
  const reset = watchdog.authorizeWorkflowAction("reset_hierarchy", "visual_container");
  assert.equal(watchdog.recordWorkflowAction(reset, "completed", {
    visual_state_verified: false,
    render_ready: true,
  }), false);
  assert.throws(
    () => watchdog.authorizeWorkflowAction("expand_hierarchy", "visual_container"),
    /report reset|missing evidence/i,
  );
  const capture = watchdog.authorizeWorkflowAction("capture_state", "report_page");
  assert.equal(watchdog.recordWorkflowAction(capture, "completed", {
    dom_snapshot: domSnapshot,
  }), true);
  assert.equal(watchdog.finish({ valid: true }).status, "incomplete");
});

test("watchdog blocks execution after missing DOM evidence or a failed step", () => {
  const invalidDomWatchdog = createScenarioWatchdog(baseSteps);
  assert.equal(
    invalidDomWatchdog.validateInitialDom(validateDomSnapshot({}, ["dom"])),
    false,
  );
  assert.throws(() => invalidDomWatchdog.startExecution(), /Cannot execute scenario/);
  assert.equal(invalidDomWatchdog.finish().status, "incomplete");

  const failedStepWatchdog = createScenarioWatchdog(baseSteps);
  failedStepWatchdog.validateInitialDom(validateDomSnapshot(domSnapshot, ["dom"]));
  failedStepWatchdog.startExecution();
  failedStepWatchdog.authorizeStep(0, baseSteps[0]);
  assert.equal(failedStepWatchdog.recordStep(0, "not_found"), false);
  failedStepWatchdog.blockRemaining("A required action was not found.");
  const result = failedStepWatchdog.finish();
  assert.equal(result.status, "incomplete");
  assert.equal(result.steps.length, baseSteps.length);

  const modelActionWatchdog = createScenarioWatchdog(baseSteps);
  modelActionWatchdog.validateInitialDom(validateDomSnapshot(domSnapshot, ["dom"]));
  modelActionWatchdog.startExecution();
  modelActionWatchdog.authorizeStep(0, baseSteps[0]);
  assert.equal(modelActionWatchdog.recordStep(0, "midscene"), false);
});
