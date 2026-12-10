export function cleanReportPageName(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s+Selected$/i, "")
    .trim();
}

export function withReportPageFallback(tabs) {
  return tabs.length
    ? tabs
    : [{ index: 0, sourceIndex: -1, name: "Report", selector: null }];
}

export function resolveScenarioPlanForPage(pageName, scenarioPlans, scenarioSteps) {
  if (!Array.isArray(scenarioPlans)) {
    return { steps: scenarioSteps, status: "not_requested" };
  }
  const normalizePageName = (value) =>
    cleanReportPageName(value).toLocaleLowerCase();
  const pagePlan = scenarioPlans.find(
    (plan) => normalizePageName(plan?.page) === normalizePageName(pageName),
  );
  return pagePlan
    ? { steps: pagePlan.steps, status: "matched" }
    : { steps: [], status: "missing" };
}

export async function openPagesPaneIfNeeded(page, waitForVisibleTabs) {
  const toggle = page.locator(
    "button[aria-label*='Pages pane' i], [title*='Pages pane' i]",
  ).first();
  if (!(await toggle.count())) return false;

  const toggleLabel =
    await toggle.getAttribute("aria-label", { timeout: 2_000 }) ||
    await toggle.getAttribute("title", { timeout: 2_000 }) ||
    "";
  if (!(await toggle.isVisible()) || !/show|open/i.test(toggleLabel)) return false;

  await toggle.click({ timeout: 5_000 });
  await waitForVisibleTabs();
  return true;
}
