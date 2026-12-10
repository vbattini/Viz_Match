const zoomOutSelector = [
  "button[aria-label*='zoom out' i]",
  "[role='button'][aria-label*='zoom out' i]",
  "button[title*='zoom out' i]",
  "[role='button'][title*='zoom out' i]",
  "[role='button'][class*='zoomout' i]",
  "[data-testid*='zoom-out' i]",
].join(", ");
const zoomInSelector = [
  "button[aria-label*='zoom in' i]",
  "[role='button'][aria-label*='zoom in' i]",
  "button[title*='zoom in' i]",
  "[role='button'][title*='zoom in' i]",
  "[role='button'][class*='zoomin' i]",
  "[data-testid*='zoom-in' i]",
].join(", ");

async function hasReportVerticalOverflow(page) {
  return page.evaluate(() => {
    const visualSelector = ".visualContainer,[data-visual-id],[data-visual-container]";
    const isVisible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 &&
        style.display !== "none" && style.visibility !== "hidden";
    };
    const hasVerticalScrollbar = (element, isDocumentScroller = false) => {
      const style = getComputedStyle(element);
      const scrollableOverflow = isDocumentScroller
        ? style.overflowY !== "hidden" && style.overflowY !== "clip"
        : ["auto", "scroll", "overlay"].includes(style.overflowY);
      return scrollableOverflow &&
        element.scrollHeight > element.clientHeight + 2;
    };
    const scrollingElement = document.scrollingElement;
    if (scrollingElement && hasVerticalScrollbar(scrollingElement, true)) return true;

    return [...document.querySelectorAll("*")].some((element) => {
      if (!isVisible(element) || element.closest(visualSelector)) return false;
      if (!hasVerticalScrollbar(element)) return false;
      const identity = [
        element.id,
        typeof element.className === "string" ? element.className : "",
        element.getAttribute("role") || "",
      ].join(" ");
      return /canvas|report|page/i.test(identity) ||
        Boolean(element.querySelector(visualSelector));
    });
  });
}

async function findEnabledZoomControl(page, selector) {
  const controls = page.locator(selector);
  for (let index = 0; index < await controls.count(); index += 1) {
    const control = controls.nth(index);
    if (
      await control.isVisible().catch(() => false) &&
      await control.isEnabled().catch(() => false)
    ) {
      return control;
    }
  }
  return null;
}

export async function fitReportZoomWithoutVerticalScroll(
  page,
  { maxZoomOutSteps = 40, maxZoomInSteps = 40, settleMs = 400 } = {},
) {
  let zoomOutSteps = 0;
  let zoomInSteps = 0;
  let restoreZoomOutSteps = 0;
  let verticalOverflow = await hasReportVerticalOverflow(page);
  while (verticalOverflow && zoomOutSteps < maxZoomOutSteps) {
    const zoomOutControl = await findEnabledZoomControl(page, zoomOutSelector);
    if (!zoomOutControl) {
      return {
        status: "unable_to_fit",
        zoomOutSteps,
        zoomInSteps,
        restoreZoomOutSteps,
        detail: "Vertical scrollbar remains and no enabled Power BI Zoom out control was found.",
      };
    }
    await zoomOutControl.click({ timeout: 2_000 });
    zoomOutSteps += 1;
    await page.waitForTimeout(settleMs);
    verticalOverflow = await hasReportVerticalOverflow(page);
  }

  if (verticalOverflow) {
    return {
      status: "unable_to_fit",
      zoomOutSteps,
      zoomInSteps,
      restoreZoomOutSteps,
      detail: `Vertical scrollbar remains after ${maxZoomOutSteps} zoom-out steps.`,
    };
  }

  while (zoomInSteps < maxZoomInSteps) {
    const zoomInControl = await findEnabledZoomControl(page, zoomInSelector);
    if (!zoomInControl) break;
    await zoomInControl.click({ timeout: 2_000 });
    zoomInSteps += 1;
    await page.waitForTimeout(settleMs);
    if (!(await hasReportVerticalOverflow(page))) continue;

    while (
      await hasReportVerticalOverflow(page) &&
      restoreZoomOutSteps < maxZoomOutSteps
    ) {
      const zoomOutControl = await findEnabledZoomControl(page, zoomOutSelector);
      if (!zoomOutControl) break;
      await zoomOutControl.click({ timeout: 2_000 });
      restoreZoomOutSteps += 1;
      await page.waitForTimeout(settleMs);
    }
    verticalOverflow = await hasReportVerticalOverflow(page);
    if (verticalOverflow) {
      return {
        status: "unable_to_fit",
        zoomOutSteps,
        zoomInSteps,
        restoreZoomOutSteps,
        detail: "Report scrollbar returned after zooming in and could not be cleared.",
      };
    }
    return {
      status: "adjusted",
      zoomOutSteps,
      zoomInSteps,
      restoreZoomOutSteps,
      detail: "Selected the largest tested Power BI zoom that hides the report-level vertical scrollbar.",
    };
  }

  return {
    status: zoomOutSteps || zoomInSteps ? "adjusted" : "already_fitted",
    zoomOutSteps,
    zoomInSteps,
    restoreZoomOutSteps,
    detail: "No report-level vertical scrollbar remains at the largest available tested zoom.",
  };
}
