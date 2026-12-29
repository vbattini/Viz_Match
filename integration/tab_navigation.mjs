import { createLogger } from "./logger.mjs";

const log = createLogger("tab-navigation");

export async function activateReportTab(page, tab) {
  log.info("Activating report tab", { tab: tab.name, sourceIndex: tab.sourceIndex });
  const locator = page.locator(tab.selector).nth(tab.sourceIndex);
  if (await locator.getAttribute("aria-selected") === "true") {
    log.info("Report tab already selected", { tab: tab.name });
    return;
  }

  let pointerClickError;
  try {
    await locator.click({ timeout: 10_000 });
  } catch (error) {
    pointerClickError = error;
    log.warn("Pointer click failed; retrying with forced click", { tab: tab.name });
  }

  if (await locator.getAttribute("aria-selected") !== "true") {
    try {
      await locator.click({ timeout: 5_000, force: true });
    } catch (error) {
      const pointerDetail = pointerClickError instanceof Error
        ? pointerClickError.message
        : "pointer click did not select the tab";
      const forcedDetail = error instanceof Error ? error.message : String(error);
      log.error("Could not activate report tab", { tab: tab.name });
      throw new Error(
        `Could not activate report tab '${tab.name}'. ` +
        `Pointer click: ${pointerDetail}. Forced click: ${forcedDetail}`,
      );
    }
  }

  try {
    await page.waitForFunction(
      ({ selector, sourceIndex }) => {
        const tabs = document.querySelectorAll(selector);
        return tabs[sourceIndex]?.getAttribute("aria-selected") === "true";
      },
      { selector: tab.selector, sourceIndex: tab.sourceIndex },
      { timeout: 10_000 },
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    log.error("Report tab did not become selected after activation", { tab: tab.name });
    throw new Error(
      `Report tab '${tab.name}' did not become selected after activation: ${detail}`,
    );
  }
  log.info("Report tab activated", { tab: tab.name });
}
