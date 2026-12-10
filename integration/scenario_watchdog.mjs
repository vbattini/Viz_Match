import fs from "node:fs";

const contract = JSON.parse(
  fs.readFileSync(new URL("./scenario_contract.json", import.meta.url), "utf8"),
);
const baseActions = [
  ...contract.discoveryPrefix,
];

const actionRequirements = contract.requirementActions;
const targetsByAction = contract.targetsByAction;
const identityRequiredByAction = contract.targetIdentityRequiredByAction;

const supportedActions = new Set(Object.keys(targetsByAction));

const domFeatureFields = {
  allReportFeatures: [
    "visuals",
    "filters",
    "columnHeaders",
    "rowHeaders",
    "values",
    "drillDown",
    "drillThrough",
    "drillExpand",
  ],
  drillDown: ["drillDown"],
  drillThrough: ["drillThrough"],
  drillExpand: ["drillExpand"],
  columnHeaders: ["columnHeaders"],
  rowHeaders: ["rowHeaders"],
  values: ["values"],
  visuals: ["visuals"],
  filters: ["filters"],
  filterOptions: ["filters"],
};
const stringLabelFeatureFields = new Set(["drillDown", "drillThrough", "drillExpand"]);

function workflowFailureSummary(detail) {
  if (typeof detail !== "string" || !detail) return "";
  try {
    const parsed = JSON.parse(detail);
    return typeof parsed.workflowFailureSummary === "string"
      ? parsed.workflowFailureSummary
      : "";
  } catch {
    return detail.slice(0, 500);
  }
}

const successfulOutcomes = new Set([
  "already_open",
  "captured",
  "clicked",
  "completed",
  "observed",
  "waited",
]);

const mutatingActions = new Set([
  "execute_qa_workflow",
  "reset_hierarchy",
  "drill_down",
  "drill_up",
  "expand_hierarchy",
  "clear_slicer_selection",
  "clear_slicer_selections",
  "select_filter_value",
]);
const actionInstructions = {
  open_dashboard: "Open only the approved report URL.",
  wait_for_render: "Wait for stable rendering; do not interact while visuals are loading.",
  clear_slicer_selections: "Clear every selected slicer before initial discovery and verify the report settles.",
  initial_discovery: "Read the visible report state without changing filters or hierarchy.",
  extract_dom: "Capture only observed DOM evidence; do not infer missing labels or values.",
  execute_qa_workflow: "Run only the approved workflow phases and nested actions.",
  capture_state: "Capture the current state without changing the report.",
  reset_hierarchy: "Reset only the approved visual to its top hierarchy level.",
  drill_down: "Perform one drill-down level on the approved visual and verify the resulting state.",
  drill_up: "Perform one drill-up level on the approved visual and verify the resulting state.",
  expand_hierarchy: "Expand one hierarchy level on the approved visual and verify the resulting state.",
  export_hierarchy_data: "After terminal hierarchy expansion is verified, use the approved visual's More options > Export data and select Data with current layout only.",
  read_filter_options: "Read all options from the approved slicer by scrolling its option list without opening menus or changing any selection.",
  clear_slicer_selection: "Clear only the approved slicer and verify the resulting filter state.",
  select_filter_value: "Select only the planned, nonblank value in the approved slicer.",
  verify_filter_selection: "Read the selected value and confirm other slicers stayed unchanged.",
  capture_filter_state: "Capture the current filter state without changing the report.",
};

function createActionGuidance(
  action,
  target,
  requiredEvidence,
  { workflowActions = null, targetId = null } = {},
) {
  const mutating = mutatingActions.has(action);
  const guidance = {
    action,
    target,
    targetId,
    requiredEvidence: [...requiredEvidence],
    instruction: actionInstructions[action] ||
      `Perform only the approved '${action}' action on '${target}'.`,
    guardrails: mutating
      ? [
        "Act only on the approved target.",
        "Do not repeat an action or switch targets after an unverified result.",
        "Verify the state before any subsequent mutation.",
      ]
      : [
        "Keep this action read-only.",
        "Do not infer or fabricate missing evidence.",
      ],
    safeFallback: mutating
      ? "Stop further state changes; if permitted, take one read-only final capture and leave the result incomplete or Unable to Verify."
      : "Stop dependent actions and report missing evidence without changing the report.",
  };
  if (workflowActions) guidance.allowedWorkflowActions = [...workflowActions];
  return guidance;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requiresReportPageScroll(other) {
  const text = String(other || "");
  return /\bscroll(?:ing)?\b/i.test(text) &&
    /\b(?:report|dashboard|page)\b/i.test(text) &&
    /\bvertical(?:ly)?\b/i.test(text);
}

function validationResult(errors, warnings, counts = {}) {
  return {
    valid: errors.length === 0,
    status: errors.length ? "blocked" : "validated",
    errors,
    warnings,
    counts,
  };
}

export function validateDomSnapshot(dom, requirements = [], {
  requireSlicerOptions = false,
  requireCompleteHeaders = false,
} = {}) {
  const errors = [];
  const warnings = [];
  const counts = {};
  if (!isRecord(dom)) {
    return validationResult(["DOM snapshot must be an object."], warnings);
  }

  const selected = new Set(requirements);
  if (selected.has("dom") || selected.has("allReportFeatures")) {
    if (!isRecord(dom.page) || typeof dom.page.url !== "string" || !dom.page.url.trim()) {
      errors.push("DOM snapshot is missing page URL metadata.");
    }
    if (!isRecord(dom.domFeatures) || !Array.isArray(dom.domFeatures.visualContainers)) {
      errors.push("DOM snapshot is missing the visual-container inventory.");
    } else {
      counts.visualContainers = dom.domFeatures.visualContainers.length;
      if (!counts.visualContainers) warnings.push("No visual containers were detected.");
    }
  }

  const requiredFields = new Set();
  for (const requirement of selected) {
    for (const field of domFeatureFields[requirement] || []) requiredFields.add(field);
  }
  if (selected.has("allReportFeatures")) requiredFields.add("domFeatures");

  for (const field of requiredFields) {
    if (field === "domFeatures") continue;
    if (!Array.isArray(dom[field])) {
      errors.push(`DOM snapshot is missing the '${field}' feature array.`);
      continue;
    }
    counts[field] = dom[field].length;
    if (!dom[field].length) warnings.push(`No '${field}' items were detected.`);
    for (let index = 0; index < dom[field].length; index += 1) {
      const item = dom[field][index];
      const validLabel = stringLabelFeatureFields.has(field) &&
        typeof item === "string" && item.trim().length > 0;
      if (!isRecord(item) && !validLabel) {
        errors.push(`DOM snapshot has a malformed '${field}' record at index ${index}.`);
      }
    }
  }

  const headerFields = new Set();
  if (selected.has("allReportFeatures") || selected.has("columnHeaders")) {
    headerFields.add("columnHeaders");
  }
  if (selected.has("allReportFeatures") || selected.has("rowHeaders")) {
    headerFields.add("rowHeaders");
  }
  const visualRecords = Array.isArray(dom.visuals) && dom.visuals.length
    ? dom.visuals
    : dom.domFeatures?.visualContainers || [];
  const validVisualRecords = (Array.isArray(visualRecords) ? visualRecords : []).filter(isRecord);
  const visualIdentities = validVisualRecords
    .flatMap((visual) => [
      visual.dataVisualId,
      visual.visualId,
      visual.id,
      visual.associatedVisual,
      visual.visualTitle,
      visual.title,
      visual.ariaLabel,
      visual.name,
    ])
    .filter((identity) => typeof identity === "string" && identity.trim())
    .map((identity) => identity.replace(/\s+/g, " ").trim().toLocaleLowerCase());
  for (const field of headerFields) {
    if (!Array.isArray(dom[field])) continue;
    for (let index = 0; index < dom[field].length; index += 1) {
      const item = dom[field][index];
      if (!isRecord(item)) continue;
      const explicitAssociation = [
        item.visualId,
        item.dataVisualId,
        item.visualTitle,
      ].find((value) => typeof value === "string" && value.trim());
      const association = [
        item.associatedVisual,
        item.visualId,
        item.dataVisualId,
        item.visualTitle,
      ].find((value) => typeof value === "string" && value.trim());
      if (!validVisualRecords.length) {
        errors.push(`'${field}' evidence has no identifiable visual association.`);
      } else if (!association && validVisualRecords.length > 1) {
        errors.push(`'${field}' item ${index + 1} has ambiguous visual association.`);
      } else if (association && !visualIdentities.length) {
        if (explicitAssociation) {
          errors.push(`'${field}' item ${index + 1} references a visual that cannot be resolved.`);
        } else {
          warnings.push(
            `'${field}' item ${index + 1} has a text-only visual association that cannot be resolved.`,
          );
        }
      } else if (association && visualIdentities.length > 1) {
        const normalized = association.replace(/\s+/g, " ").trim().toLocaleLowerCase();
        if (!visualIdentities.some((identity) =>
          identity === normalized || identity.includes(normalized) || normalized.includes(identity))) {
          if (explicitAssociation) {
            errors.push(`'${field}' item ${index + 1} references an unknown visual.`);
          } else {
            warnings.push(
              `'${field}' item ${index + 1} has a text-only visual association that could not be matched.`,
            );
          }
        }
      }
    }
  }

  if (
    (selected.has("filterOptions") || selected.has("allReportFeatures")) &&
    requireSlicerOptions
  ) {
    if (!isRecord(dom.slicerOptionScroll) || !Array.isArray(dom.slicerOptionScroll.slicers)) {
      errors.push("Slicer-option capture has an invalid structure.");
    } else {
      counts.slicersWithOptionEvidence = dom.slicerOptionScroll.slicers.length;
      if (dom.slicerOptionScroll.complete !== true) {
        errors.push("Slicer-option capture is incomplete.");
      }
    }
  }
  if (
    (selected.has("columnHeaders") || selected.has("allReportFeatures")) &&
    requireCompleteHeaders
  ) {
    if (!isRecord(dom.columnHeaderScroll) || dom.columnHeaderScroll.complete !== true) {
      errors.push("Column-header capture is incomplete.");
    }
  }
  return validationResult(errors, warnings, counts);
}

export function validateScenarioSteps(steps, {
  requirements = [],
  useMidscene = false,
  filterPlanWorkflow = false,
  other = "",
  maxSteps = contract.limits.maxSteps,
} = {}) {
  const errors = [];
  if (!Array.isArray(steps) || steps.length === 0) {
    return { valid: false, errors: ["Scenario steps must be a nonempty array."] };
  }
  if (!Number.isInteger(maxSteps) || maxSteps < baseActions.length) {
    return { valid: false, errors: ["Scenario step limit is invalid."] };
  }
  if (steps.length > maxSteps) {
    errors.push(`Scenario has ${steps.length} steps; the limit is ${maxSteps}.`);
  }

  for (let index = 0; index < Math.min(steps.length, maxSteps); index += 1) {
    const step = steps[index];
    if (!isRecord(step)) {
      errors.push(`Step ${index + 1} must be an object.`);
      continue;
    }
    if (typeof step.action !== "string" || !supportedActions.has(step.action)) {
      errors.push(`Step ${index + 1} has unsupported action '${step.action || ""}'.`);
      continue;
    }
    if (typeof step.target !== "string" || !step.target.trim() || step.target.length > 80) {
      errors.push(`Step ${index + 1} must have a target of 1–80 characters.`);
    } else if (
      targetsByAction[step.action] &&
      !targetsByAction[step.action].includes(step.target)
    ) {
      errors.push(
        `Step ${index + 1} target '${step.target}' is not allowed for action '${step.action}'.`,
      );
    }
    if (step.target_id !== undefined &&
      (typeof step.target_id !== "string" || !step.target_id.trim() || step.target_id.length > 160)) {
      errors.push(`Step ${index + 1} has an invalid target_id.`);
    }
    if (
      identityRequiredByAction[step.action]?.includes(step.target) &&
      (typeof step.target_id !== "string" || !step.target_id.trim())
    ) {
      errors.push(`Step ${index + 1} requires a live DOM target_id for '${step.target}'.`);
    }
    if (step.ai_hint !== undefined &&
      (typeof step.ai_hint !== "string" || step.ai_hint.length > 500)) {
      errors.push(`Step ${index + 1} has an invalid AI hint.`);
    }
    if (step.action === "execute_qa_workflow" && !useMidscene && !filterPlanWorkflow) {
      errors.push(`Step ${index + 1} requires Midscene.`);
    }
    if (step.action === "apply_custom_requirements" && !useMidscene) {
      errors.push(`Step ${index + 1} requires Midscene.`);
    }
  }

  const actions = steps.map((step) => step?.action);
  for (let index = 0; index < baseActions.length; index += 1) {
    if (actions[index] !== baseActions[index]) {
      errors.push(`The required discovery sequence must begin with '${baseActions.join(", ")}'.`);
      break;
    }
  }

  const workflowIndices = actions
    .map((action, index) => action === "execute_qa_workflow" ? index : -1)
    .filter((index) => index >= 0);
  const workflowEnabled = useMidscene || filterPlanWorkflow;
  const requiredActions = new Set(baseActions);
  if (useMidscene) {
    requiredActions.add("execute_qa_workflow");
  } else if (filterPlanWorkflow) {
    requiredActions.add("execute_qa_workflow");
  } else {
    for (const requirement of requirements) {
      for (const action of actionRequirements[requirement] || []) requiredActions.add(action);
    }
  }
  if (workflowEnabled) {
    if (workflowIndices.length !== 1 || workflowIndices[0] <= actions.indexOf("extract_dom")) {
      const workflowMode = useMidscene ? "Midscene plans" : "Filter-plan workflows";
      errors.push(
        `${workflowMode} must contain exactly one execute_qa_workflow after extract_dom.`,
      );
    }
  } else {
    if (workflowIndices.length) {
      errors.push("execute_qa_workflow is not approved unless the full Midscene workflow is enabled.");
    }
  }
  if (requiresReportPageScroll(other)) requiredActions.add("scroll_report_page");
  const optionalActions = new Set();
  if (!workflowEnabled && requirements.includes("drillDown")) optionalActions.add("drill_up");
  const actualActions = new Set(actions);
  const missing = [...requiredActions].filter((action) => !actualActions.has(action));
  const unexpected = [...actualActions].filter(
    (action) => !requiredActions.has(action) && !optionalActions.has(action),
  );
  if (missing.length) errors.push(`Scenario is missing required actions: ${missing.join(", ")}.`);
  if (unexpected.length) errors.push(`Scenario contains unapproved actions: ${unexpected.join(", ")}.`);
  if (actions.filter((action) => action === "extract_dom").length !== 1) {
    errors.push("Scenario must contain exactly one extract_dom action.");
  }

  return { valid: errors.length === 0, errors };
}

export function validateScenarioPlans(plans, options = {}) {
  const errors = [];
  const rowHeaderActionPresent = Array.isArray(plans) && plans.some((plan) =>
    Array.isArray(plan?.steps) && plan.steps.some((step) =>
      ["extract_row_headers", "execute_qa_workflow"].includes(step?.action),
    ),
  );
  const skippedRequirements = options.skippedRequirements || {};
  const effectiveOptions = {
    ...options,
    requirements: Array.isArray(options.requirements)
      ? options.requirements.filter((requirement) =>
        !Object.hasOwn(skippedRequirements, requirement) &&
        !(requirement === "rowHeaders" && !rowHeaderActionPresent),
      )
      : options.requirements,
  };
  const rowHeadersRequested = rowHeaderActionPresent &&
    Array.isArray(effectiveOptions.requirements) &&
    !Object.hasOwn(skippedRequirements, "rowHeaders") &&
    (effectiveOptions.requirements.includes("rowHeaders") ||
      effectiveOptions.requirements.includes("allReportFeatures"));
  if (!Array.isArray(plans) || plans.length === 0) {
    return { valid: false, errors: ["Scenario plans must be a nonempty array."] };
  }
  const pages = new Set();
  plans.forEach((plan, index) => {
    if (!isRecord(plan) || typeof plan.page !== "string" || !plan.page.trim()) {
      errors.push(`Scenario plan ${index + 1} is missing its page name.`);
      return;
    }
    const pageKey = plan.page
      .replace(/\s+Selected$/i, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLocaleLowerCase();
    if (pages.has(pageKey)) errors.push(`Duplicate scenario plan for page '${plan.page}'.`);
    pages.add(pageKey);
    if (!Array.isArray(plan.expect) || plan.expect.length < 1 || plan.expect.length > 3) {
      errors.push(`${plan.page}: scenario plan must include 1–3 expectation records.`);
    } else {
      for (const [expectationIndex, expectation] of plan.expect.entries()) {
        if (!isRecord(expectation) || [
          "same_layout",
          "same_visual_structure",
          "same_interaction_controls",
        ].some((key) => expectation[key] !== true)) {
          errors.push(
            `${plan.page}: expectation ${expectationIndex + 1} must assert matching layout, visual structure, and interaction controls.`,
          );
        }
        if (rowHeadersRequested && expectation?.same_row_headers !== true) {
          errors.push(
            `${plan.page}: expectation ${expectationIndex + 1} must assert same_row_headers when row headers are requested.`,
          );
        }
      }
    }
    const validation = validateScenarioSteps(plan.steps, effectiveOptions);
    errors.push(...validation.errors.map((error) => `${plan.page}: ${error}`));
  });
  return { valid: errors.length === 0, errors };
}

export function createScenarioWatchdog(steps, {
  workflowPhases = null,
  mode = process.env.SCENARIO_WATCHDOG_MODE || "enforce",
} = {}) {
  const approvedPlan = steps.map((step) => Object.freeze({
    action: step.action,
    target: step.target,
    targetId: step.target_id || null,
  }));
  let state = "plan_validated";
  let nextStep = 0;
  let activeStep = null;
  let failureReason = "";
  let workflowUnverifiedReason = "";
  let unverifiedFilterCaptureAllowed = false;
  let filterFailureCaptureAllowed = false;
  const events = [{ state, detail: "Scenario plan passed validation." }];
  const stepOutcomes = [];
  const workflowOutcomes = [];
  const workflowActions = new Set(contract.workflowActionsByPhase.always);
  const phases = workflowPhases === null
    ? Object.keys(contract.workflowActionsByPhase).filter((phase) => phase !== "always")
    : workflowPhases;
  for (const phase of phases) {
    for (const action of contract.workflowActionsByPhase[phase] || []) {
      workflowActions.add(action);
    }
  }
  const activeWorkflowTargets = new Map();
  const stepGuidanceByIndex = new Map();
  let failureCleanupCaptureAllowed = false;
  let lastUnverifiedWorkflowAction = "";
  let workflowDrillUpRecoveryUsed = false;
  let nextWorkflowAction = 0;
  events[0].mode = mode === "audit" ? "audit" : "enforce";
  events[0].detail += mode === "audit"
    ? " Audit telemetry is enabled; safety gates remain enforced."
    : " Enforcement mode is active.";

  const transition = (next, detail) => {
    events.push({ state: next, detail });
    state = next;
  };

  return {
    validateInitialDom(validation) {
      if (state !== "plan_validated") {
        throw new Error(`Cannot validate initial DOM while watchdog is '${state}'.`);
      }
      if (!validation?.valid) {
        failureReason = "Initial DOM validation failed.";
        transition("blocked", failureReason);
        return false;
      }
      transition("dom_validated", "Initial DOM evidence passed validation.");
      return true;
    },
    startExecution() {
      if (state !== "dom_validated") {
        throw new Error(`Cannot execute scenario while watchdog is '${state}'.`);
      }
      transition("executing", "Execution is restricted to the approved plan.");
    },
    authorizeStep(index, step, targetFreshness = null) {
      if (state !== "executing" || failureReason) {
        throw new Error(`Scenario action is blocked while watchdog is '${state}'.`);
      }
      if (activeWorkflowTargets.size) {
        failureReason = "A nested workflow action is still awaiting terminal evidence.";
        transition("blocked", failureReason);
        throw new Error(failureReason);
      }
      const expected = approvedPlan[index];
      if (
        index !== nextStep ||
        !expected ||
        expected.action !== step?.action ||
        expected.target !== step?.target ||
        expected.targetId !== (step?.target_id || null)
      ) {
        failureReason = `Step ${index + 1} does not match the next approved plan action.`;
        transition("blocked", failureReason);
        throw new Error(failureReason);
      }
      if (targetFreshness && targetFreshness.valid !== true) {
        failureReason = targetFreshness.detail ||
          `Step ${index + 1} target '${step?.target}' is no longer available.`;
        transition("blocked", failureReason);
        throw new Error(failureReason);
      }
      activeStep = index;
      const guidance = createActionGuidance(
        step.action,
        step.target,
        contract.requiredEvidenceByAction[step.action] || [],
        {
          workflowActions: step.action === "execute_qa_workflow"
            ? [...workflowActions]
            : null,
          targetId: step.target_id || null,
        },
      );
      stepGuidanceByIndex.set(index, guidance);
      events.push({
        state: "step_authorized",
        stepIndex: index,
        action: step.action,
        targetFreshness,
        guidance,
      });
      return guidance;
    },
    authorizeWorkflowAction(action, target) {
      const isFailureCleanupCapture = failureCleanupCaptureAllowed &&
        action === "capture_state" &&
        target === "report_page" &&
        activeWorkflowTargets.size === 0;
      const isHierarchyCleanupCapture = failureCleanupCaptureAllowed &&
        action === "capture_hierarchy_state" &&
        target === "visual_container" &&
        activeWorkflowTargets.size === 0;
      const isUnverifiedFilterCapture = unverifiedFilterCaptureAllowed &&
        action === "capture_filter_state" &&
        target === "filter" &&
        activeWorkflowTargets.size === 0;
      const isFilterFailureCapture = filterFailureCaptureAllowed &&
        action === "capture_filter_state" &&
        target === "filter" &&
        activeWorkflowTargets.size === 0;
      const isDrillUpRecovery = failureCleanupCaptureAllowed &&
        workflowUnverifiedReason &&
        lastUnverifiedWorkflowAction === "drill_down" &&
        !workflowDrillUpRecoveryUsed &&
        action === "reset_hierarchy" &&
        target === "visual_container" &&
        activeWorkflowTargets.size === 0;
      if (
        state !== "executing" ||
        (failureReason && !isFailureCleanupCapture &&
          !isHierarchyCleanupCapture &&
          !isUnverifiedFilterCapture && !isFilterFailureCapture) ||
        (workflowUnverifiedReason && !isFailureCleanupCapture &&
          !isHierarchyCleanupCapture &&
          !isUnverifiedFilterCapture && !isFilterFailureCapture && !isDrillUpRecovery) ||
        activeStep === null ||
        approvedPlan[activeStep]?.action !== "execute_qa_workflow"
      ) {
        const detail = failureReason || workflowUnverifiedReason ||
          "Nested workflow action has no active approved workflow step.";
        failureReason ||= detail;
        events.push({ state: "workflow_action_blocked", detail, action });
        throw new Error(detail);
      }
      if (isFailureCleanupCapture || isHierarchyCleanupCapture) {
        failureCleanupCaptureAllowed = false;
      }
      if (isUnverifiedFilterCapture) unverifiedFilterCaptureAllowed = false;
      if (isFilterFailureCapture) filterFailureCaptureAllowed = false;
      if (isDrillUpRecovery) workflowDrillUpRecoveryUsed = true;
      if (
        !workflowActions.has(action) &&
        !isDrillUpRecovery &&
        !isFailureCleanupCapture &&
        !isHierarchyCleanupCapture &&
        !isUnverifiedFilterCapture &&
        !isFilterFailureCapture
      ) {
        failureReason = `Nested workflow action '${action}' is not enabled by the approved requirements.`;
        events.push({ state: "workflow_action_blocked", detail: failureReason, action });
        throw new Error(failureReason);
      }
      const allowedTargets = contract.workflowTargetsByAction[action] || [];
      if (!allowedTargets.includes(target)) {
        failureReason = `Nested workflow target '${target}' is not allowed for action '${action}'.`;
        events.push({ state: "workflow_action_blocked", detail: failureReason, action, target });
        throw new Error(failureReason);
      }
      const token = nextWorkflowAction++;
      const guidance = createActionGuidance(
        action,
        target,
        contract.workflowActionEvidence[action] || [],
      );
      activeWorkflowTargets.set(token, {
        action,
        target,
        isFailureCleanupCapture,
        isHierarchyCleanupCapture,
        isDrillUpRecovery,
        guidance,
      });
      events.push({
        state: "workflow_action_authorized",
        workflowActionIndex: token,
        action,
        target,
        parentStepIndex: activeStep,
        guidance,
      });
      return token;
    },
    getWorkflowActionGuidance(token) {
      const approved = activeWorkflowTargets.get(token);
      if (!approved) {
        throw new Error("Cannot read guidance for an unauthorized workflow action.");
      }
      return approved.guidance;
    },
    recordWorkflowAction(token, outcome, evidence = {}, detail = "") {
      const approved = activeWorkflowTargets.get(token);
      if (state !== "executing" || !approved) {
        throw new Error("Cannot record a nested workflow action that was not authorized.");
      }
      activeWorkflowTargets.delete(token);
      const meaningfulFilterVerificationFailure =
        approved.action === "verify_filter_selection" &&
        evidence.filter_selection_observed === true &&
        evidence.other_filters_unchanged === false;
      const missingEvidence = (contract.workflowActionEvidence[approved.action] || [])
        .filter((key) => !Object.hasOwn(evidence, key) ||
          evidence[key] === null || evidence[key] === undefined ||
          (evidence[key] === false && !(
            evidence.render_ready === true &&
            ["filter_selection_observed", "other_filters_unchanged"].includes(key)
          )));
      const filterVerificationObserved = approved.action !== "verify_filter_selection" ||
        (evidence.filter_selection_observed === true &&
          evidence.other_filters_unchanged === true);
      const successful = outcome === "completed" &&
        missingEvidence.length === 0 &&
        !meaningfulFilterVerificationFailure &&
        filterVerificationObserved;
      const stableUnverifiedFilterSelection =
        approved.action === "select_filter_value" &&
        evidence.render_ready === true &&
        missingEvidence.length === 1 &&
        missingEvidence[0] === "selected_filter_value";
      const stableUnverifiedFilterVerification =
        approved.action === "verify_filter_selection" &&
        evidence.render_ready === true &&
        missingEvidence.length === 0 &&
        (evidence.filter_selection_observed === false ||
          evidence.other_filters_unchanged === false);
      const terminalUnverified = outcome === "unverified" &&
        ((["drill_down", "expand_hierarchy"].includes(approved.action) &&
          missingEvidence.length === 1 &&
          missingEvidence[0] === "visual_state_verified" &&
          evidence.render_ready === true) ||
          stableUnverifiedFilterSelection ||
          stableUnverifiedFilterVerification);
      const entry = {
        workflowActionIndex: token,
        action: approved.action,
        target: approved.target,
        outcome: successful ? "completed" : terminalUnverified ? "unverified" : "incomplete",
        evidence,
        missingEvidence,
        detail,
        guidance: approved.guidance,
      };
      workflowOutcomes.push(entry);
      if (terminalUnverified) {
        workflowUnverifiedReason = detail ||
          `Nested workflow action '${approved.action}' could not be verified.`;
        lastUnverifiedWorkflowAction = approved.action;
        if (
          approved.action === "select_filter_value" ||
          approved.action === "verify_filter_selection"
        ) {
          unverifiedFilterCaptureAllowed = true;
        }
        if (
          !approved.isFailureCleanupCapture &&
          !approved.isHierarchyCleanupCapture
        ) {
          failureCleanupCaptureAllowed = true;
        }
      } else if (!successful) {
        const failureDetail = detail ? ` Failure detail: ${detail}.` : "";
        const actionFailureReason = missingEvidence.length
          ? `Nested workflow action '${approved.action}' is missing evidence: ${missingEvidence.join(", ")}.${failureDetail}`
          : detail || `Nested workflow action '${approved.action}' ended as '${outcome}'.`;
        if (
          ["select_filter_value", "verify_filter_selection"].includes(approved.action)
        ) {
          filterFailureCaptureAllowed = true;
        }
        if (
          (approved.isFailureCleanupCapture ||
            approved.isHierarchyCleanupCapture) &&
          failureReason
        ) {
          failureReason += ` Final capture failed: ${actionFailureReason}`;
        } else if (!approved.isHierarchyCleanupCapture) {
          failureReason = actionFailureReason;
        }
        if (
          !approved.isFailureCleanupCapture &&
          !approved.isHierarchyCleanupCapture
        ) {
          failureCleanupCaptureAllowed = true;
        }
      } else if (
        approved.isDrillUpRecovery ||
        approved.isHierarchyCleanupCapture
      ) {
        workflowUnverifiedReason = "";
        lastUnverifiedWorkflowAction = "";
        failureCleanupCaptureAllowed = false;
      }
      events.push({
        state: successful
          ? approved.isDrillUpRecovery
            ? "workflow_action_recovered"
            : "workflow_action_completed"
          : terminalUnverified
            ? "workflow_action_unverified"
            : "workflow_action_failed",
        ...entry,
      });
      return successful || terminalUnverified;
    },
    recordStep(index, outcome, detail = "", evidence = {}) {
      if (state !== "executing" || activeStep !== index) {
        throw new Error("Cannot record an action that was not authorized by the watchdog.");
      }
      const normalizedOutcome = String(outcome || "").trim().toLocaleLowerCase();
      const action = approvedPlan[index].action;
      const missingEvidence = (contract.requiredEvidenceByAction[action] || [])
        .filter((key) => !Object.hasOwn(evidence, key) ||
          evidence[key] === null || evidence[key] === undefined || evidence[key] === false);
      const emptyEvidence = (contract.nonEmptyEvidenceByAction[action] || [])
        .filter((key) => !Array.isArray(evidence[key]) || evidence[key].length === 0)
        .map((key) => `empty:${key}`);
      missingEvidence.push(...emptyEvidence);
      if (action === "execute_qa_workflow" && activeWorkflowTargets.size) {
        missingEvidence.push("unfinished_workflow_actions");
      }
      if (action === "execute_qa_workflow" && failureReason) {
        missingEvidence.push("nested_workflow_failure");
      }
      const successful = successfulOutcomes.has(normalizedOutcome) &&
        missingEvidence.length === 0 &&
        !(action === "execute_qa_workflow" && failureReason);
      stepOutcomes.push({
        stepIndex: index,
        action,
        outcome: successful ? outcome : (missingEvidence.length ? "evidence_incomplete" : outcome),
        detail,
        evidence,
        missingEvidence,
        guidance: stepGuidanceByIndex.get(index),
      });
      activeStep = null;
      nextStep += 1;
      if (!successful) {
        const workflowDetail = action === "execute_qa_workflow" &&
          missingEvidence.includes("workflow_completed")
          ? workflowFailureSummary(detail)
          : "";
        failureReason = action === "execute_qa_workflow" && failureReason
          ? failureReason
          : missingEvidence.length
            ? `Step ${index + 1} is missing required evidence: ${missingEvidence.join(", ")}.` +
              (workflowDetail ? ` Workflow detail: ${workflowDetail}` : "")
            : failureReason || `Step ${index + 1} ended as '${outcome}'.`;
      }
      events.push({
        state: successful ? "step_completed" : "step_failed",
        stepIndex: index,
        action,
        outcome,
        detail,
        missingEvidence,
        guidance: stepGuidanceByIndex.get(index),
      });
      return successful;
    },
    blockRemaining(reason) {
      const detail = reason || failureReason || "Execution stopped before this step.";
      while (nextStep < approvedPlan.length) {
        const index = nextStep;
        const step = approvedPlan[index];
        stepOutcomes.push({
          stepIndex: index,
          action: step.action,
          outcome: "blocked",
          detail,
        });
        nextStep += 1;
        events.push({ state: "step_blocked", stepIndex: index, action: step.action, detail });
      }
      failureReason ||= detail;
    },
    finish(evidenceValidation) {
      if (state === "executing" && !failureReason && nextStep === approvedPlan.length) {
        transition("evidence_validated", "All approved actions have terminal evidence.");
      } else if (state === "executing") {
        failureReason ||= "Not all approved scenario actions have evidence.";
        transition("evidence_incomplete", failureReason);
      } else if (state === "dom_validated" || state === "plan_validated") {
        failureReason ||= "Execution did not enter the approved scenario workflow.";
        transition("evidence_incomplete", failureReason);
      }
      const evidenceValid = evidenceValidation?.valid === true && activeWorkflowTargets.size === 0;
      if (state === "evidence_validated" && evidenceValid) {
        transition("completed", "Plan, DOM, actions, and evidence were validated.");
      } else if (state === "evidence_validated") {
        failureReason = "Final evidence validation failed.";
        transition("incomplete", failureReason);
      } else if (state !== "blocked") {
        transition("incomplete", failureReason);
      }
      return {
        state,
        status: state === "completed" ? "completed" : "incomplete",
        failureReason,
        mode: mode === "audit" ? "audit" : "enforce",
        events,
        steps: stepOutcomes,
        workflowActions: workflowOutcomes,
      };
    },
  };
}
