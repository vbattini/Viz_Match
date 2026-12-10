function normalize(value) {
  return String(value || "")
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s+selected$/i, "")
    .replace(/\s+gcp(?=\s*(?:[-–—]|$))/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase();
}

function isBlankFilterOption(value) {
  return /^\(\s*blank\s*\)$/i.test(normalize(value));
}

function isAggregateFilterOption(value) {
  return /^(all|select all|clear all)$/i.test(normalize(value));
}

function isFilterOptionPlaceholder(value) {
  return /^no results found$/i.test(normalize(value));
}

function isAggregateFilterName(value) {
  return /(?:\bis\s*)?\(\s*all\s*\)\s*$/i.test(normalize(value));
}

function randomIndex(length, random) {
  const sample = random();
  if (!Number.isFinite(sample)) {
    throw new TypeError("random must return a finite number.");
  }
  const boundedSample = Math.max(0, Math.min(1 - Number.EPSILON, sample));
  return Math.floor(boundedSample * length);
}

function chooseRandom(items, random) {
  if (!items.length) return null;
  return items.splice(randomIndex(items.length, random), 1)[0];
}

export function getDefaultRandomFilterCount(eligibleFilterCount) {
  if (!Number.isInteger(eligibleFilterCount) || eligibleFilterCount < 0) {
    throw new RangeError("eligibleFilterCount must be a nonnegative integer.");
  }
  return eligibleFilterCount === 0
    ? 0
    : Math.floor(eligibleFilterCount / 2) + 1;
}

function sharedNonblankValues(baseOptions, compareOptions, excludedValues = new Set()) {
  const compareByNormalizedValue = new Map(
    (compareOptions || [])
      .filter((value) =>
        value &&
        !isBlankFilterOption(value) &&
        !isAggregateFilterOption(value) &&
        !isFilterOptionPlaceholder(value),
      )
      .map((value) => [normalize(value), value]),
  );
  const seenValues = new Set();
  return (baseOptions || [])
    .filter((value) => {
      const normalizedValue = normalize(value);
      if (
        !value ||
        !normalizedValue ||
        isBlankFilterOption(value) ||
        isAggregateFilterOption(value) ||
        isFilterOptionPlaceholder(value) ||
        excludedValues.has(normalizedValue) ||
        seenValues.has(normalizedValue) ||
        !compareByNormalizedValue.has(normalizedValue)
      ) return false;
      seenValues.add(normalizedValue);
      return true;
    })
    .map((baseValue) => ({
      baseValue,
      compareValue: compareByNormalizedValue.get(normalize(baseValue)),
    }));
}

function createSharedPlan(submissions, maxFilters, random, excludedNames = []) {
  const baseFilters = submissions.get(0) || [];
  const compareFilters = submissions.get(1) || [];
  const excludedFilterNames = new Set(excludedNames);
  const countNames = (filters) => {
    const counts = new Map();
    for (const filter of filters) {
      const name = normalize(filter.name);
      if (name) counts.set(name, (counts.get(name) || 0) + 1);
    }
    return counts;
  };
  const baseNameCounts = countNames(baseFilters);
  const compareNameCounts = countNames(compareFilters);
  const compareByName = new Map(
    compareFilters.map((filter) => [normalize(filter.name), filter]),
  );
  const sharedFilters = [];

  for (const baseFilter of baseFilters) {
    const name = normalize(baseFilter.name);
    if (
      !name ||
      isAggregateFilterName(name) ||
      baseNameCounts.get(name) !== 1 ||
      compareNameCounts.get(name) !== 1
    ) continue;
    const compareFilter = compareByName.get(name);
    if (!compareFilter) continue;
    const commonValues = sharedNonblankValues(
      baseFilter.options,
      compareFilter.options,
    );
    if (!commonValues.length) continue;
    const selectedValue = chooseRandom(commonValues, random);
    sharedFilters.push({
      indices: [baseFilter.index, compareFilter.index],
      names: [baseFilter.name, compareFilter.name],
      values: [selectedValue.baseValue, selectedValue.compareValue],
    });
  }

  if (!sharedFilters.length) {
    const bothEmpty = baseFilters.length === 0 && compareFilters.length === 0;
    return {
      status: bothEmpty ? "unsupported" : "unavailable",
      detail: bothEmpty
        ? "Neither dashboard exposed an eligible filter."
        : "The dashboards have no matching filter with a common selectable value.",
      filters: [],
      coordinated: true,
      eligibleFilterCount: 0,
      availableFilterCount: 0,
    };
  }

  const remainingFilters = sharedFilters.filter(
    (filter) => !excludedFilterNames.has(normalize(filter.names[0])),
  );
  const eligibleFilterCount = sharedFilters.length;
  if (!remainingFilters.length) {
    return {
      status: "unavailable",
      detail: "No distinct eligible filter remained after prior selections.",
      filters: [],
      coordinated: true,
      eligibleFilterCount,
      availableFilterCount: 0,
    };
  }
  const selectedFilters = [];
  while (remainingFilters.length && selectedFilters.length < maxFilters) {
    selectedFilters.push(chooseRandom(remainingFilters, random));
  }
  return {
    status: "ready",
    detail: "",
    filters: selectedFilters,
    coordinated: true,
    eligibleFilterCount,
    availableFilterCount: remainingFilters.length + selectedFilters.length,
  };
}

function createRequestedPlan(submissions, filterPlan, stepIndex) {
  const requested = filterPlan[stepIndex];
  if (!requested) {
    return {
      status: "unavailable",
      detail: `Filter plan step ${stepIndex + 1} was not provided.`,
      filters: [],
      coordinated: true,
    };
  }
  const requestedName = normalize(requested.name);
  const requestedValue = normalize(requested.value);
  const matches = [0, 1].map((dashboardIndex) => {
    const filters = submissions.get(dashboardIndex) || [];
    const matchingFilters = filters.filter(
      (filter) => normalize(filter.name) === requestedName,
    );
    if (matchingFilters.length !== 1) return null;
    const filter = matchingFilters[0];
    const option = (filter.options || []).find(
      (value) => normalize(value) === requestedValue,
    );
    return option === undefined
      ? null
      : { index: filter.index, name: filter.name, value: option };
  });
  if (!matches[0] || !matches[1]) {
    return {
      status: "unavailable",
      detail: `Requested filter plan step ${stepIndex + 1} (${requested.name} = ${requested.value}) ` +
        "was not available as one unambiguous selectable value on both dashboards.",
      filters: [],
      coordinated: true,
    };
  }
  return {
    status: "ready",
    detail: "",
    filters: [{
      indices: matches.map((filter) => filter.index),
      names: matches.map((filter) => filter.name),
      values: matches.map((filter) => filter.value),
    }],
    coordinated: true,
  };
}

export function createFilterScenarioCoordinator({
  timeoutMs = 300_000,
  random = Math.random,
  filterPlan = null,
} = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("timeoutMs must be a positive finite number.");
  }
  if (typeof random !== "function") {
    throw new TypeError("random must be a function.");
  }
  if (filterPlan !== null) {
    if (!Array.isArray(filterPlan) || filterPlan.length < 1 || filterPlan.length > 12) {
      throw new RangeError("filterPlan must contain between 1 and 12 selections.");
    }
    const names = new Set();
    for (const [index, step] of filterPlan.entries()) {
      const name = String(step?.name || "").trim();
      const value = String(step?.value || "").trim();
      const normalizedName = normalize(name);
      if (!name || !value) {
        throw new TypeError(`filterPlan step ${index + 1} needs a slicer name and value.`);
      }
      if (names.has(normalizedName)) {
        throw new TypeError("filterPlan slicer names must be unique.");
      }
      if (isAggregateFilterOption(value) || isBlankFilterOption(value)) {
        throw new TypeError("filterPlan values must be specific nonblank selections.");
      }
      names.add(normalizedName);
    }
  }

  const pending = new Map();
  const failures = new Map();
  const randomPlans = new Map();
  const filterRetryStates = new Map();

  return {
    fail({ pageName, dashboardIndex, phase = "initial", detail }) {
      if (dashboardIndex !== 0 && dashboardIndex !== 1) {
        throw new RangeError("dashboardIndex must be 0 or 1.");
      }
      const pageKey = normalize(pageName);
      if (!pageKey) throw new Error("A page name is required to coordinate filter scenarios.");
      const phaseKey = normalize(phase);
      const filterResultPhase = /^filter-result-step-\d+-attempt-\d+$/.test(phaseKey);
      const filterAttemptMatch = phaseKey.match(
        /^filter-(?:result|retry)-step-(\d+)-attempt-\d+$/,
      );
      if (!["initial", "filter2"].includes(phaseKey) &&
        !/^plan-step-\d+$/.test(phaseKey) &&
        !filterResultPhase &&
        !filterAttemptMatch) {
        throw new RangeError(
          "phase must be 'initial', 'filter2', a plan step, or a filter result/retry attempt.",
        );
      }
      const coordinationKey = `${pageKey}::${phaseKey}`;
      if (filterAttemptMatch) {
        filterRetryStates.delete(`${pageKey}::step-${filterAttemptMatch[1]}`);
      }
      const failure = {
        status: "unavailable",
        detail: detail || "The other dashboard could not complete its workflow before filter planning.",
        filters: [],
        coordinated: false,
      };
      failures.set(`${coordinationKey}::${dashboardIndex}`, failure);
      const entry = pending.get(coordinationKey);
      if (entry && entry.submissions.size < 2) {
        if (entry.timeout) clearTimeout(entry.timeout);
        pending.delete(coordinationKey);
        entry.finish(failure);
      }
    },
    resolveFilterResult({
      pageName,
      dashboardIndex,
      stepNumber,
      attemptNumber,
      filterName,
      value,
      usable,
      detail = "",
    }) {
      if (dashboardIndex !== 0 && dashboardIndex !== 1) {
        throw new RangeError("dashboardIndex must be 0 or 1.");
      }
      if (!Number.isInteger(stepNumber) || stepNumber < 1) {
        throw new RangeError("stepNumber must be a positive integer.");
      }
      if (!Number.isInteger(attemptNumber) || attemptNumber < 1) {
        throw new RangeError("attemptNumber must be a positive integer.");
      }
      if (typeof usable !== "boolean") {
        throw new TypeError("usable must be a boolean.");
      }
      const pageKey = normalize(pageName);
      const normalizedFilterName = normalize(filterName);
      const normalizedValue = normalize(value);
      if (!pageKey || !normalizedFilterName || !normalizedValue) {
        throw new Error("A page, filter name, and selected value are required for result coordination.");
      }
      const phaseKey = `filter-result-step-${stepNumber}-attempt-${attemptNumber}`;
      const coordinationKey = `${pageKey}::${phaseKey}`;
      const retryStateKey = `${pageKey}::step-${stepNumber}`;
      const otherFailure = failures.get(
        `${coordinationKey}::${dashboardIndex === 0 ? 1 : 0}`,
      );
      if (otherFailure) return Promise.resolve(otherFailure);

      let entry = pending.get(coordinationKey);
      if (!entry) {
        entry = {
          submissions: new Map(),
          resultStates: new Map(),
          promise: null,
          finish: null,
          timeout: null,
        };
        entry.promise = new Promise((resolve) => {
          entry.finish = resolve;
        });
        entry.timeout = setTimeout(() => {
          if (pending.get(coordinationKey) === entry) pending.delete(coordinationKey);
          filterRetryStates.delete(retryStateKey);
          entry.finish({
            status: "unavailable",
            retry: false,
            detail: "The paired dashboard did not finish validating the selected filter value before the coordination timeout.",
          });
        }, timeoutMs);
        pending.set(coordinationKey, entry);
      }

      if (entry.submissions.has(dashboardIndex)) {
        clearTimeout(entry.timeout);
        pending.delete(coordinationKey);
        filterRetryStates.delete(retryStateKey);
        const duplicate = {
          status: "unavailable",
          retry: false,
          detail: "Multiple filter workflows reached result validation for the same dashboard page and attempt.",
        };
        entry.finish(duplicate);
        return entry.promise.then(() => duplicate);
      }

      entry.submissions.set(dashboardIndex, true);
      entry.resultStates.set(dashboardIndex, {
        filterName: normalizedFilterName,
        value: normalizedValue,
        usable,
        detail,
      });
      if (entry.submissions.size === 2) {
        clearTimeout(entry.timeout);
        pending.delete(coordinationKey);
        const base = entry.resultStates.get(0);
        const compare = entry.resultStates.get(1);
        let result;
        if (
          !base ||
          !compare ||
          base.filterName !== compare.filterName ||
          base.value !== compare.value
        ) {
          filterRetryStates.delete(retryStateKey);
          result = {
            status: "unavailable",
            retry: false,
            detail: "The paired dashboards did not validate the same filter name and value.",
          };
        } else if (base.usable && compare.usable) {
          filterRetryStates.delete(retryStateKey);
          result = { status: "accepted", retry: false, detail: "" };
        } else if (base.usable) {
          filterRetryStates.delete(retryStateKey);
          result = {
            status: "compare_difference",
            retry: false,
            detail: "Base Dashboard produced a usable visual state, but Compare Dashboard " +
              `produced an unusable visual state. Compare Dashboard: ${
                compare.detail || "the selected filter produced an unusable visual state"
              }`,
          };
        } else {
          const failuresOn = [base, compare]
            .map((state, index) => state.usable
              ? null
              : `Dashboard ${index + 1}: ${state.detail || "the selected filter produced an unusable visual state"}`)
            .filter(Boolean);
          result = {
            status: "retry",
            retry: true,
            detail: `Base Dashboard produced an unusable visual state. ${failuresOn.join("; ")}`,
          };
        }
        entry.finish(result);
      }

      return entry.promise;
    },
    resolve({
      pageName,
      dashboardIndex,
      filters,
      phase = "initial",
      inventoryComplete = true,
    }) {
      if (dashboardIndex !== 0 && dashboardIndex !== 1) {
        throw new RangeError("dashboardIndex must be 0 or 1.");
      }
      const pageKey = normalize(pageName);
      if (!pageKey) throw new Error("A page name is required to coordinate filter scenarios.");
      const phaseKey = normalize(phase);
      const planStepMatch = phaseKey.match(/^plan-step-(\d+)$/);
      const filterRetryMatch = phaseKey.match(
        /^filter-retry-step-(\d+)-attempt-(\d+)$/,
      );
      if (!["initial", "filter2"].includes(phaseKey) &&
        !planStepMatch &&
        !filterRetryMatch) {
        throw new RangeError(
          "phase must be 'initial', 'filter2', a plan step, or a filter retry attempt.",
        );
      }
      const coordinationKey = `${pageKey}::${phaseKey}`;
      const otherFailure = failures.get(`${coordinationKey}::${dashboardIndex === 0 ? 1 : 0}`);
      if (otherFailure) {
        return Promise.resolve(otherFailure);
      }

      let entry = pending.get(coordinationKey);
      if (!entry) {
        entry = {
          submissions: new Map(),
          inventoryCompleteness: new Map(),
          promise: null,
          finish: null,
          timeout: null,
        };
        entry.promise = new Promise((resolve) => {
          entry.finish = resolve;
        });
        entry.timeout = setTimeout(() => {
          if (pending.get(coordinationKey) === entry) pending.delete(coordinationKey);
          entry.finish({
            status: "unavailable",
            detail: "The other dashboard did not reach filter planning before the coordination timeout.",
            filters: [],
            coordinated: false,
          });
        }, timeoutMs);
        pending.set(coordinationKey, entry);
      }

      if (entry.submissions.has(dashboardIndex)) {
        clearTimeout(entry.timeout);
        pending.delete(coordinationKey);
        entry.finish({
          status: "unavailable",
          detail: "Multiple filter workflows reached coordination for the same dashboard page.",
          filters: [],
          coordinated: false,
        });
        return entry.promise.then(() => ({
          status: "unavailable",
          detail: "Multiple filter workflows reached coordination for the same dashboard page.",
          filters: [],
          coordinated: false,
        }));
      }

      entry.submissions.set(dashboardIndex, filters);
      entry.inventoryCompleteness.set(dashboardIndex, inventoryComplete === true);
      if (entry.submissions.size === 2) {
        clearTimeout(entry.timeout);
        pending.delete(coordinationKey);
        let sharedPlan;
        if (planStepMatch) {
          sharedPlan = createRequestedPlan(
            entry.submissions,
            filterPlan || [],
            Number(planStepMatch[1]) - 1,
          );
        } else if (filterRetryMatch) {
          const stepNumber = Number(filterRetryMatch[1]);
          const retryStateKey = `${pageKey}::step-${stepNumber}`;
          const randomPlan = randomPlans.get(pageKey);
          const baseFilters = entry.submissions.get(0) || [];
          const compareFilters = entry.submissions.get(1) || [];
          const baseFilter = baseFilters.length === 1 ? baseFilters[0] : null;
          const compareFilter = compareFilters.length === 1 ? compareFilters[0] : null;
          const retryState = filterRetryStates.get(retryStateKey) || {
            filterName: normalize(baseFilter?.name),
            attemptedValues: new Set(),
          };
          if (!randomPlan || stepNumber > randomPlan.targetCount) {
            sharedPlan = {
              status: "unavailable",
              detail: "The random cumulative filter step was not available for value retry.",
              filters: [],
              coordinated: true,
            };
            filterRetryStates.delete(retryStateKey);
          } else if (
            !baseFilter ||
            !compareFilter ||
            !normalize(baseFilter.name) ||
            normalize(baseFilter.name) !== normalize(compareFilter.name) ||
            normalize(baseFilter.name) !== retryState.filterName ||
            !normalize(baseFilter.selectedValue) ||
            normalize(baseFilter.selectedValue) !== normalize(compareFilter.selectedValue)
          ) {
            sharedPlan = {
              status: "unavailable",
              detail: "The paired dashboards did not provide the same selected filter and value for retry.",
              filters: [],
              coordinated: true,
            };
            filterRetryStates.delete(retryStateKey);
          } else if (![0, 1].every(
            (index) => entry.inventoryCompleteness.get(index) === true,
          )) {
            sharedPlan = {
              status: "unavailable",
              detail: `The current options for '${baseFilter.name}' were incomplete, so no alternate value was selected.`,
              filters: [],
              coordinated: true,
            };
            filterRetryStates.delete(retryStateKey);
          } else {
            retryState.attemptedValues.add(normalize(baseFilter.selectedValue));
            const commonValues = sharedNonblankValues(
              baseFilter.options,
              compareFilter.options,
              retryState.attemptedValues,
            );
            if (!commonValues.length) {
              sharedPlan = {
                status: "exhausted",
                detail: `Every common nonblank value for '${baseFilter.name}' was tried without a usable visual result.`,
                filters: [],
                coordinated: true,
                availableFilterCount: 0,
              };
              filterRetryStates.delete(retryStateKey);
            } else {
              const nextValue = chooseRandom(commonValues, random);
              filterRetryStates.set(retryStateKey, retryState);
              sharedPlan = {
                status: "ready",
                detail: "",
                retry: true,
                filters: [{
                  indices: [baseFilter.index, compareFilter.index],
                  names: [baseFilter.name, compareFilter.name],
                  values: [nextValue.baseValue, nextValue.compareValue],
                }],
                coordinated: true,
                availableFilterCount: commonValues.length,
              };
            }
          }
        } else if (phaseKey === "initial") {
          const inventoriesComplete = [0, 1].every(
            (index) => entry.inventoryCompleteness.get(index) === true,
          );
          if (!inventoriesComplete) {
            sharedPlan = {
              status: "unavailable",
              detail: "The complete initial slicer inventories were not available, so the random filter count could not be determined.",
              filters: [],
              coordinated: true,
              eligibleFilterCount: 0,
              availableFilterCount: 0,
            };
          } else {
            sharedPlan = createSharedPlan(
              entry.submissions,
              1,
              random,
            );
            if (sharedPlan.status === "ready") {
              const targetCount = getDefaultRandomFilterCount(
                sharedPlan.eligibleFilterCount,
              );
              const selectedNames = new Set(
                sharedPlan.filters.map((filter) => normalize(filter.names[0])),
              );
              randomPlans.set(pageKey, {
                targetCount,
                eligibleFilterCount: sharedPlan.eligibleFilterCount,
                selectedNames,
              });
              sharedPlan.targetCount = targetCount;
            }
          }
        } else {
          const randomPlan = randomPlans.get(pageKey);
          if (!randomPlan) {
            sharedPlan = {
              status: "unavailable",
              detail: "The initial random filter selection was not established.",
              filters: [],
              coordinated: true,
            };
          } else {
            sharedPlan = createSharedPlan(
              entry.submissions,
              1,
              random,
              randomPlan.selectedNames,
            );
            sharedPlan.targetCount = randomPlan.targetCount;
            sharedPlan.eligibleFilterCount = randomPlan.eligibleFilterCount;
            if (sharedPlan.status === "ready") {
              for (const filter of sharedPlan.filters) {
                randomPlan.selectedNames.add(normalize(filter.names[0]));
              }
            } else if ([0, 1].every(
              (index) => entry.inventoryCompleteness.get(index) === true,
            )) {
              sharedPlan.status = "exhausted";
              sharedPlan.detail =
                "No distinct eligible filter with a common nonblank value remained in the complete current inventories.";
            }
          }
        }
        entry.finish(sharedPlan);
      }

      return entry.promise.then((sharedPlan) => ({
        status: sharedPlan.status,
        detail: sharedPlan.detail,
        filters: sharedPlan.filters.map((filter) => ({
          index: filter.indices[dashboardIndex],
          name: filter.names[dashboardIndex],
          value: filter.values[dashboardIndex],
        })),
        coordinated: sharedPlan.coordinated,
        ...(Number.isInteger(sharedPlan.targetCount)
          ? { targetCount: sharedPlan.targetCount }
          : {}),
        ...(Number.isInteger(sharedPlan.eligibleFilterCount)
          ? { eligibleFilterCount: sharedPlan.eligibleFilterCount }
          : {}),
        ...(Number.isInteger(sharedPlan.availableFilterCount)
          ? { availableFilterCount: sharedPlan.availableFilterCount }
          : {}),
        ...(sharedPlan.retry === true ? { retry: true } : {}),
      }));
    },
  };
}
