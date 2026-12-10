import fs from "node:fs";

const scenarioContract = JSON.parse(
  fs.readFileSync(new URL("./scenario_contract.json", import.meta.url), "utf8"),
);
const scenarioDiscoveryRequirements = scenarioContract.scenarioDiscoveryRequirements;
const fullScenarioWorkflowBaseRequirements =
  scenarioContract.fullScenarioWorkflowBaseRequirements;
const defaultWorkflowPhases = scenarioContract.defaultWorkflowPhases;
const workflowPhaseRequirements = scenarioContract.workflowPhaseRequirements;

export function resolveRequirements(requirements, {
  scenarioDiscovery = false,
  fullScenarioWorkflow = false,
  workflowPhases,
  filterPlan = false,
} = {}) {
  let resolved = [...requirements];

  if (fullScenarioWorkflow) {
    resolved.push(
      ...scenarioDiscoveryRequirements,
      ...fullScenarioWorkflowBaseRequirements,
    );
    const selectedPhases = workflowPhases ?? defaultWorkflowPhases;
    for (const phase of selectedPhases) {
      const phaseRequirements = workflowPhaseRequirements[phase] || [];
      resolved.push(...(
        filterPlan && phase === "filterScenarios"
          ? phaseRequirements.filter((requirement) => requirement !== "filterOptions")
          : phaseRequirements
      ));
    }
  }

  if (scenarioDiscovery) {
    const includesFilterInventory = resolved.includes("filters") ||
      resolved.includes("filterOptions");
    resolved = resolved.filter(
      (requirement) => requirement !== "values" && requirement !== "filterOptions",
    );
    resolved.push(...scenarioDiscoveryRequirements);
    if (includesFilterInventory) resolved.push("filters");
  }

  return [...new Set(resolved)];
}

export function applySkippedRequirements(requirements, skippedRequirements = {}, {
  fullScenarioWorkflow = false,
  workflowPhases,
} = {}) {
  const requiredHeaderEvidence = new Set();
  if (fullScenarioWorkflow) {
    for (const phase of workflowPhases ?? defaultWorkflowPhases) {
      for (const requirement of workflowPhaseRequirements[phase] || []) {
        if (requirement === "columnHeaders" || requirement === "rowHeaders") {
          requiredHeaderEvidence.add(requirement);
        }
      }
    }
  }

  return requirements.filter(
    (requirement) => (
      !Object.hasOwn(skippedRequirements, requirement) ||
      requiredHeaderEvidence.has(requirement)
    ),
  );
}
