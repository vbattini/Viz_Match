import assert from "node:assert/strict";
import test from "node:test";
import {
  createFilterScenarioCoordinator,
  getDefaultRandomFilterCount,
} from "../filter_scenario_coordinator.mjs";

test("computes the default cumulative filter count as floor(n / 2) + 1", () => {
  assert.equal(getDefaultRandomFilterCount(0), 0);
  assert.equal(getDefaultRandomFilterCount(1), 1);
  assert.equal(getDefaultRandomFilterCount(5), 3);
  assert.equal(getDefaultRandomFilterCount(10), 6);
  assert.equal(getDefaultRandomFilterCount(20), 11);
  assert.throws(() => getDefaultRandomFilterCount(-1), /nonnegative integer/i);
});

test("does not calculate the random target from incomplete initial inventories", async () => {
  const coordinator = createFilterScenarioCoordinator({ timeoutMs: 100 });
  const [base, compare] = await Promise.all([
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 0,
      filters: [{ index: 0, name: "Region", options: ["East", "West"] }],
      inventoryComplete: true,
    }),
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 1,
      filters: [{ index: 0, name: "Region", options: ["East", "West"] }],
      inventoryComplete: false,
    }),
  ]);

  assert.deepEqual(base.status, "unavailable");
  assert.deepEqual(compare.status, "unavailable");
  assert.deepEqual(base.filters, []);
  assert.equal(base.targetCount, undefined);
  assert.match(base.detail, /complete initial slicer inventories/i);
});

test("skips visual filters whose name reports an all state", async () => {
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 100,
    random: () => 0,
  });
  const [base, compare] = await Promise.all([
    coordinator.resolve({
      pageName: "Report",
      dashboardIndex: 0,
      filters: [
        { index: 0, name: "Customer Corporation Desc is (All)", options: ["Acme", "Contoso"] },
        { index: 1, name: "Region", options: ["East", "West"] },
      ],
    }),
    coordinator.resolve({
      pageName: "Report",
      dashboardIndex: 1,
      filters: [
        { index: 0, name: "Customer Corporation Desc is (All)", options: ["Acme", "Contoso"] },
        { index: 1, name: "Region", options: ["East", "West"] },
      ],
    }),
  ]);

  assert.equal(base.status, "ready");
  assert.deepEqual(base.filters, [{ index: 1, name: "Region", value: "East" }]);
  assert.deepEqual(compare.filters, [{ index: 1, name: "Region", value: "East" }]);
});

test("coordinates common filter names and values across dashboards", async () => {
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 100,
    random: () => 0,
  });
  const [base, compare] = await Promise.all([
    coordinator.resolve({
      pageName: "Fill Rate Trend",
      dashboardIndex: 0,
      filters: [
        { index: 0, name: "Division, Facility", options: ["East", "West"] },
        { index: 1, name: "Time Hierarchy", options: ["2023", "2024"] },
      ],
    }),
    coordinator.resolve({
      pageName: "Fill Rate Trend Selected",
      dashboardIndex: 1,
      filters: [
        { index: 0, name: "Time Hierarchy", options: ["2024", "2025"] },
        { index: 1, name: "Division, Facility", options: ["West", "North"] },
      ],
    }),
  ]);

  assert.equal(base.status, "ready");
  assert.equal(compare.status, "ready");
  assert.deepEqual(base.filters, [
    { index: 0, name: "Division, Facility", value: "West" },
  ]);
  assert.deepEqual(compare.filters, [
    { index: 1, name: "Division, Facility", value: "West" },
  ]);
  assert.equal(base.targetCount, 2);

  const [baseNext, compareNext] = await Promise.all([
    coordinator.resolve({
      pageName: "Fill Rate Trend",
      dashboardIndex: 0,
      phase: "filter2",
      filters: [{ index: 1, name: "Time Hierarchy", options: ["2023", "2024"] }],
    }),
    coordinator.resolve({
      pageName: "Fill Rate Trend Selected",
      dashboardIndex: 1,
      phase: "filter2",
      filters: [{ index: 0, name: "Time Hierarchy", options: ["2024", "2025"] }],
    }),
  ]);
  assert.deepEqual(baseNext.filters, [
    { index: 1, name: "Time Hierarchy", value: "2024" },
  ]);
  assert.deepEqual(compareNext.filters, [
    { index: 0, name: "Time Hierarchy", value: "2024" },
  ]);
});

test("coordinates ordered filter-plan steps against both live option inventories", async () => {
  const filterPlan = [
    { name: "Relative Time", value: "Last 4 weeks" },
    { name: "Customer Type", value: "W-INDEPENDENT" },
    { name: "Representative Type", value: "ACCOUNT MANAGER" },
    { name: "Retail Representative", value: "BRIAN PEDERSON" },
  ];
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 100,
    filterPlan,
  });
  const dashboardFilters = [
    [
      { index: 0, name: "Relative Time", options: ["Last 4 weeks", "Last 8 weeks"] },
      { index: 1, name: "Customer Type", options: ["W-INDEPENDENT", "CHAIN"] },
      { index: 2, name: "Representative Type", options: ["ACCOUNT MANAGER", "SALES REP"] },
      { index: 3, name: "Retail Representative", options: ["BRIAN PEDERSON", "OTHER REP"] },
    ],
    [
      { index: 3, name: "Retail Representative", options: ["OTHER REP", "BRIAN PEDERSON"] },
      { index: 2, name: "Representative Type", options: ["SALES REP", "ACCOUNT MANAGER"] },
      { index: 0, name: "Relative Time", options: ["Last 4 weeks", "Last 12 weeks"] },
      { index: 1, name: "Customer Type", options: ["CHAIN", "W-INDEPENDENT"] },
    ],
  ];
  const expectedIndices = [[0, 0], [1, 1], [2, 2], [3, 3]];

  for (let stepIndex = 0; stepIndex < filterPlan.length; stepIndex += 1) {
    const [base, compare] = await Promise.all([0, 1].map((dashboardIndex) =>
      coordinator.resolve({
        pageName: "Retention",
        dashboardIndex,
        phase: `plan-step-${stepIndex + 1}`,
        filters: dashboardFilters[dashboardIndex],
      }),
    ));

    assert.equal(base.status, "ready");
    assert.equal(compare.status, "ready");
    assert.deepEqual(base.filters, [{
      index: expectedIndices[stepIndex][0],
      name: filterPlan[stepIndex].name,
      value: filterPlan[stepIndex].value,
    }]);
    assert.deepEqual(compare.filters, [{
      index: expectedIndices[stepIndex][1],
      name: filterPlan[stepIndex].name,
      value: filterPlan[stepIndex].value,
    }]);
  }
});

test("does not coordinate an explicit selection missing from one live inventory", async () => {
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 100,
    filterPlan: [{ name: "Relative Time", value: "Last 4 weeks" }],
  });
  const plans = await Promise.all([
    coordinator.resolve({
      pageName: "Retention",
      dashboardIndex: 0,
      phase: "plan-step-1",
      filters: [{ index: 0, name: "Relative Time", options: ["Last 4 weeks"] }],
    }),
    coordinator.resolve({
      pageName: "Retention",
      dashboardIndex: 1,
      phase: "plan-step-1",
      filters: [{ index: 0, name: "Relative Time", options: ["Last 8 weeks"] }],
    }),
  ]);

  assert.deepEqual(plans.map((plan) => plan.status), ["unavailable", "unavailable"]);
  assert.deepEqual(plans.map((plan) => plan.filters), [[], []]);
  assert.match(plans[0].detail, /not available.*both dashboards/i);
});

test("chooses one random initial filter and reports the cumulative target from shared filters", async () => {
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 100,
    random: () => 0,
  });
  const filters = ["A", "B", "C", "D", "E"].map((name, index) => ({
    index,
    name,
    options: ["North", "South"],
  }));
  const compareFilters = [...filters].reverse().map((filter, index) => ({
    ...filter,
    index,
  }));
  const [base, compare] = await Promise.all([
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 0,
      filters,
    }),
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 1,
      filters: compareFilters,
    }),
  ]);

  assert.equal(base.status, "ready");
  assert.equal(compare.status, "ready");
  assert.deepEqual(base.filters.map((filter) => filter.name), ["A"]);
  assert.deepEqual(compare.filters.map((filter) => filter.name), ["A"]);
  assert.equal(base.eligibleFilterCount, 5);
  assert.equal(base.targetCount, 3);
  assert.equal(compare.targetCount, 3);

  const [baseNext, compareNext] = await Promise.all([
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 0,
      phase: "filter2",
      filters: filters.slice(1),
      inventoryComplete: true,
    }),
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 1,
      phase: "filter2",
      filters: compareFilters.slice(0, -1),
      inventoryComplete: true,
    }),
  ]);
  assert.deepEqual(baseNext.filters.map((filter) => filter.name), ["B"]);
  assert.deepEqual(compareNext.filters.map((filter) => filter.name), ["B"]);
  assert.equal(baseNext.targetCount, 3);
});

test("chooses one random common value when there is one eligible slicer", async () => {
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 100,
    random: () => 0.99,
  });
  const [base, compare] = await Promise.all([
    coordinator.resolve({
      pageName: "Single filter",
      dashboardIndex: 0,
      filters: [{ index: 0, name: "Facility", options: ["North", "South"] }],
    }),
    coordinator.resolve({
      pageName: "Single filter",
      dashboardIndex: 1,
      filters: [{ index: 0, name: "Facility", options: ["North", "South"] }],
    }),
  ]);

  assert.equal(base.status, "ready");
  assert.equal(compare.status, "ready");
  assert.equal(base.eligibleFilterCount, 1);
  assert.equal(base.targetCount, 1);
  assert.deepEqual(base.filters, [
    { index: 0, name: "Facility", value: "South" },
  ]);
  assert.deepEqual(compare.filters, [
    { index: 0, name: "Facility", value: "South" },
  ]);
});

test("retries an alternate shared value when Base rejects the visual result", async () => {
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 1_000,
    random: () => 0,
  });
  const pageName = "Filter retry";
  const initial = await Promise.all([0, 1].map((dashboardIndex) =>
    coordinator.resolve({
      pageName,
      dashboardIndex,
      filters: [{ index: dashboardIndex, name: "Region", options: ["East", "West", "North"] }],
    }),
  ));
  const rejectedValue = initial[0].filters[0].value;
  assert.equal(rejectedValue, "East");

  const rejectedResults = await Promise.all([0, 1].map((dashboardIndex) =>
    coordinator.resolveFilterResult({
      pageName,
      dashboardIndex,
      stepNumber: 1,
      attemptNumber: 1,
      filterName: "Region",
      value: rejectedValue,
      usable: dashboardIndex === 1,
      detail: dashboardIndex === 0 ? "Query has exceeded the available resources." : "",
    }),
  ));
  assert.deepEqual(rejectedResults.map((result) => result.status), ["retry", "retry"]);

  const retries = await Promise.all([0, 1].map((dashboardIndex) =>
    coordinator.resolve({
      pageName,
      dashboardIndex,
      phase: "filter-retry-step-1-attempt-1",
      filters: [{
        index: dashboardIndex,
        name: "Region",
        selectedValue: rejectedValue,
        options: ["East", "West", "North"],
      }],
      inventoryComplete: true,
    }),
  ));
  assert.deepEqual(retries.map((result) => result.status), ["ready", "ready"]);
  assert.deepEqual(retries.map((result) => result.filters[0].value), ["West", "West"]);
  assert.deepEqual(retries.map((result) => result.filters[0].index), [0, 1]);

  const acceptedResults = await Promise.all([0, 1].map((dashboardIndex) =>
    coordinator.resolveFilterResult({
      pageName,
      dashboardIndex,
      stepNumber: 1,
      attemptNumber: 2,
      filterName: "Region",
      value: retries[dashboardIndex].filters[0].value,
      usable: true,
    }),
  ));
  assert.deepEqual(acceptedResults.map((result) => result.status), ["accepted", "accepted"]);
});

test("keeps a random value when Base is usable but Compare rejects the visual result", async () => {
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 1_000,
    random: () => 0,
  });
  const results = await Promise.all([0, 1].map((dashboardIndex) =>
    coordinator.resolveFilterResult({
      pageName: "Compare-only filter error",
      dashboardIndex,
      stepNumber: 1,
      attemptNumber: 1,
      filterName: "Region",
      value: "East",
      usable: dashboardIndex === 0,
      detail: dashboardIndex === 1 ? "Sales reports no data." : "",
    }),
  ));

  assert.deepEqual(results.map((result) => result.status), [
    "compare_difference",
    "compare_difference",
  ]);
  assert.deepEqual(results.map((result) => result.retry), [false, false]);
  assert.match(results[0].detail, /Base Dashboard produced a usable visual state/i);
  assert.match(results[1].detail, /Compare Dashboard: Sales reports no data/i);
});

test("marks a random filter retry exhausted when all shared values were tried", async () => {
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 1_000,
    random: () => 0,
  });
  const pageName = "Filter retry exhausted";
  const initial = await Promise.all([0, 1].map((dashboardIndex) =>
    coordinator.resolve({
      pageName,
      dashboardIndex,
      filters: [{ index: dashboardIndex, name: "Region", options: ["East"] }],
    }),
  ));
  const value = initial[0].filters[0].value;
  await Promise.all([0, 1].map((dashboardIndex) =>
    coordinator.resolveFilterResult({
      pageName,
      dashboardIndex,
      stepNumber: 1,
      attemptNumber: 1,
      filterName: "Region",
      value,
      usable: false,
      detail: "No rows were returned.",
    }),
  ));

  const exhausted = await Promise.all([0, 1].map((dashboardIndex) =>
    coordinator.resolve({
      pageName,
      dashboardIndex,
      phase: "filter-retry-step-1-attempt-1",
      filters: [{
        index: dashboardIndex,
        name: "Region",
        selectedValue: value,
        options: ["East"],
      }],
      inventoryComplete: true,
    }),
  ));
  assert.deepEqual(exhausted.map((result) => result.status), ["exhausted", "exhausted"]);
  assert.match(exhausted[0].detail, /every common nonblank value/i);
});

test("randomly chooses distinct shared filters and values on each cumulative step", async () => {
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 100,
    random: () => 0.999,
  });
  const [base, compare] = await Promise.all([
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 0,
      filters: [
        { index: 0, name: "Region", options: ["East", "West"] },
        { index: 1, name: "Time", options: ["2024", "2025"] },
        { index: 2, name: "Department", options: ["Grocery", "RX"] },
      ],
    }),
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 1,
      filters: [
        { index: 2, name: "Department", options: ["RX", "Grocery"] },
        { index: 1, name: "Time", options: ["2025", "2024"] },
        { index: 0, name: "Region", options: ["West", "East"] },
      ],
    }),
  ]);

  assert.deepEqual(base.filters, [
    { index: 2, name: "Department", value: "RX" },
  ]);
  assert.deepEqual(compare.filters, [
    { index: 2, name: "Department", value: "RX" },
  ]);
  assert.equal(base.targetCount, 2);

  const [baseNext, compareNext] = await Promise.all([
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 0,
      phase: "filter2",
      filters: [
        { index: 0, name: "Region", options: ["East", "West"] },
        { index: 1, name: "Time", options: ["2024", "2025"] },
      ],
      inventoryComplete: true,
    }),
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 1,
      phase: "filter2",
      filters: [
        { index: 1, name: "Time", options: ["2025", "2024"] },
        { index: 0, name: "Region", options: ["West", "East"] },
      ],
      inventoryComplete: true,
    }),
  ]);
  assert.deepEqual(baseNext.filters, [
    { index: 1, name: "Time", value: "2025" },
  ]);
  assert.deepEqual(compareNext.filters, [
    { index: 1, name: "Time", value: "2025" },
  ]);
  assert.equal(baseNext.targetCount, 2);
});

test("coordinates Filter 2 from post-Filter-1 options independently of the initial plan", async () => {
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 100,
    random: () => 0,
  });
  const initialPlans = await Promise.all([
    coordinator.resolve({
      pageName: "Fill Rate Trend",
      dashboardIndex: 0,
      filters: [
        { index: 0, name: "Date", options: ["Sunday", "Monday"] },
        { index: 1, name: "Item", options: ["Old Item", "Current Item"] },
      ],
    }),
    coordinator.resolve({
      pageName: "Fill Rate Trend",
      dashboardIndex: 1,
      filters: [
        { index: 0, name: "Date", options: ["Sunday", "Monday"] },
        { index: 1, name: "Item", options: ["Old Item", "Current Item"] },
      ],
    }),
  ]);
  assert.deepEqual(initialPlans.map((plan) => plan.filters[0].name), ["Date", "Date"]);

  const postFilterPlans = await Promise.all([
    coordinator.resolve({
      pageName: "Fill Rate Trend",
      dashboardIndex: 0,
      phase: "filter2",
      filters: [{ index: 1, name: "Item", options: ["Current Item"] }],
    }),
    coordinator.resolve({
      pageName: "Fill Rate Trend",
      dashboardIndex: 1,
      phase: "filter2",
      filters: [{ index: 2, name: "Item", options: ["Current Item", "New Item"] }],
    }),
  ]);

  assert.equal(postFilterPlans[0].coordinated, true);
  assert.deepEqual(postFilterPlans.map((plan) => plan.filters), [
    [{ index: 1, name: "Item", value: "Current Item" }],
    [{ index: 2, name: "Item", value: "Current Item" }],
  ]);
});

test("marks a completed random plan exhausted when no distinct shared filter remains", async () => {
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 100,
    random: () => 0,
  });
  const [baseInitial, compareInitial] = await Promise.all([
    coordinator.resolve({
      pageName: "Fill Rate Trend",
      dashboardIndex: 0,
      filters: [
        { index: 0, name: "Date", options: ["Sunday", "Monday"] },
        { index: 1, name: "Item", options: ["Old Item", "Current Item"] },
      ],
      inventoryComplete: true,
    }),
    coordinator.resolve({
      pageName: "Fill Rate Trend",
      dashboardIndex: 1,
      filters: [
        { index: 0, name: "Date", options: ["Sunday", "Monday"] },
        { index: 1, name: "Item", options: ["Old Item", "Current Item"] },
      ],
      inventoryComplete: true,
    }),
  ]);
  assert.equal(baseInitial.targetCount, 2);
  assert.deepEqual(baseInitial.filters.map((filter) => filter.name), ["Date"]);
  assert.deepEqual(compareInitial.filters.map((filter) => filter.name), ["Date"]);

  const [baseNext, compareNext] = await Promise.all([
    coordinator.resolve({
      pageName: "Fill Rate Trend",
      dashboardIndex: 0,
      phase: "filter2",
      filters: [],
      inventoryComplete: true,
    }),
    coordinator.resolve({
      pageName: "Fill Rate Trend",
      dashboardIndex: 1,
      phase: "filter2",
      filters: [],
      inventoryComplete: true,
    }),
  ]);
  assert.deepEqual([baseNext.status, compareNext.status], ["exhausted", "exhausted"]);
  assert.deepEqual([baseNext.targetCount, compareNext.targetCount], [2, 2]);
});

test("reports a coordinated Filter 2 with no common post-Filter-1 value", async () => {
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 100,
  });
  const plans = await Promise.all([
    coordinator.resolve({
      pageName: "Fill Rate by Item",
      dashboardIndex: 0,
      phase: "filter2",
      filters: [{ index: 1, name: "Item", options: ["Base-only"] }],
    }),
    coordinator.resolve({
      pageName: "Fill Rate by Item",
      dashboardIndex: 1,
      phase: "filter2",
      filters: [{ index: 1, name: "Item", options: ["Compare-only"] }],
    }),
  ]);

  assert.deepEqual(plans.map((plan) => plan.status), ["unavailable", "unavailable"]);
  assert.deepEqual(plans.map((plan) => plan.filters), [[], []]);
  assert.ok(plans.every((plan) => plan.coordinated));
});

test("keeps Filter 2 coordination bounded by the configured timeout", async () => {
  const coordinator = createFilterScenarioCoordinator({ timeoutMs: 5 });
  const plan = await coordinator.resolve({
    pageName: "Fill Rate Trend",
    dashboardIndex: 0,
    phase: "filter2",
    filters: [{ index: 1, name: "Item", options: ["Produce"] }],
  });

  assert.equal(plan.status, "unavailable");
  assert.equal(plan.coordinated, false);
  assert.match(plan.detail, /coordination timeout/i);
});

test("coordinates Base and GCP pages whose titles differ by the GCP marker", async () => {
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 100,
  });
  const [base, compare] = await Promise.all([
    coordinator.resolve({
      pageName: "Retail Statistics by Chain (Stores Only) - Report",
      dashboardIndex: 0,
      filters: [{ index: 0, name: "Facility", options: ["East", "West"] }],
    }),
    coordinator.resolve({
      pageName: "Retail Statistics by Chain (Stores Only) GCP - Report",
      dashboardIndex: 1,
      filters: [{ index: 1, name: "Facility", options: ["West", "North"] }],
    }),
  ]);

  assert.equal(base.status, "ready");
  assert.equal(compare.status, "ready");
  assert.deepEqual(base.filters, [
    { index: 0, name: "Facility", value: "West" },
  ]);
  assert.deepEqual(compare.filters, [
    { index: 1, name: "Facility", value: "West" },
  ]);
});

test("does not invent a selection when dashboards have no common filter value", async () => {
  const coordinator = createFilterScenarioCoordinator({ timeoutMs: 100 });
  const [base, compare] = await Promise.all([
    coordinator.resolve({
      pageName: "Year Over Year",
      dashboardIndex: 0,
      filters: [{ index: 0, name: "Year", options: ["2023"] }],
    }),
    coordinator.resolve({
      pageName: "Year Over Year",
      dashboardIndex: 1,
      filters: [{ index: 0, name: "Year", options: ["2027"] }],
    }),
  ]);

  assert.equal(base.status, "unavailable");
  assert.equal(compare.status, "unavailable");
  assert.deepEqual(base.filters, []);
  assert.deepEqual(compare.filters, []);
});

test("never plans the (Blank) option when a nonblank value is available", async () => {
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 100,
  });
  const [base, compare] = await Promise.all([
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 0,
      filters: [{ index: 0, name: "Department", options: ["(Blank)", "Produce"] }],
    }),
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 1,
      filters: [{ index: 0, name: "Department", options: ["(blank)", "Produce"] }],
    }),
  ]);

  assert.equal(base.status, "ready");
  assert.equal(compare.status, "ready");
  assert.deepEqual(base.filters, [
    { index: 0, name: "Department", value: "Produce" },
  ]);
  assert.deepEqual(compare.filters, [
    { index: 0, name: "Department", value: "Produce" },
  ]);
});

test("excludes aggregate options from common filter values", async () => {
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 100,
  });
  const [base, compare] = await Promise.all([
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 0,
      filters: [{
        index: 0,
        name: "Department",
        options: ["(Blank)", "All", "Select all", "Produce"],
      }],
    }),
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 1,
      filters: [{
        index: 0,
        name: "Department",
        options: ["(blank)", "All", "Select all", "Produce"],
      }],
    }),
  ]);

  assert.equal(base.status, "ready");
  assert.deepEqual(base.filters, [
    { index: 0, name: "Department", value: "Produce" },
  ]);
  assert.deepEqual(compare.filters, [
    { index: 0, name: "Department", value: "Produce" },
  ]);
});

test("does not plan duplicate ambiguous slicer names as distinct filters", async () => {
  const coordinator = createFilterScenarioCoordinator({
    timeoutMs: 100,
    random: () => 0,
  });
  const [base, compare] = await Promise.all([
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 0,
      filters: [
        { index: 0, name: "Region", options: ["East", "West"] },
        { index: 1, name: "Department", options: ["Produce", "Grocery"] },
        { index: 2, name: "Department", options: ["Produce", "Grocery"] },
      ],
    }),
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 1,
      filters: [
        { index: 0, name: "Region", options: ["East", "West"] },
        { index: 1, name: "Department", options: ["Produce", "Grocery"] },
      ],
    }),
  ]);

  assert.equal(base.status, "ready");
  assert.deepEqual(base.filters, [
    { index: 0, name: "Region", value: "East" },
  ]);
  assert.deepEqual(compare.filters, [
    { index: 0, name: "Region", value: "East" },
  ]);
});

test("does not plan a filter when (Blank) is its only common value", async () => {
  const coordinator = createFilterScenarioCoordinator({ timeoutMs: 100 });
  const [base, compare] = await Promise.all([
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 0,
      filters: [{ index: 0, name: "Department", options: ["(Blank)"] }],
    }),
    coordinator.resolve({
      pageName: "Example page",
      dashboardIndex: 1,
      filters: [{ index: 0, name: "Department", options: ["(Blank)"] }],
    }),
  ]);

  assert.equal(base.status, "unavailable");
  assert.equal(compare.status, "unavailable");
  assert.deepEqual(base.filters, []);
  assert.deepEqual(compare.filters, []);
});

test("returns explicitly when the paired dashboard never reaches filter planning", async () => {
  const coordinator = createFilterScenarioCoordinator({ timeoutMs: 5 });
  const plan = await coordinator.resolve({
    pageName: "Segment Trending",
    dashboardIndex: 0,
    filters: [{ index: 0, name: "Division", options: ["East"] }],
  });

  assert.equal(plan.status, "unavailable");
  assert.match(plan.detail, /coordination timeout/i);
});

test("fails pending coordination immediately when the paired dashboard stops", async () => {
  const coordinator = createFilterScenarioCoordinator({ timeoutMs: 5_000 });
  const waiting = coordinator.resolve({
    pageName: "Report",
    dashboardIndex: 0,
    filters: [],
  });

  coordinator.fail({
    pageName: "Report",
    dashboardIndex: 1,
    detail: "Dashboard 2 workflow failed before filter planning.",
  });

  const plan = await Promise.race([
    waiting,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("coordination did not fail fast")), 100),
    ),
  ]);
  assert.equal(plan.status, "unavailable");
  assert.match(plan.detail, /Dashboard 2 workflow failed/);
});
