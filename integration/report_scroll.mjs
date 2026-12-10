const scrollTargetAttribute = "data-pbi-report-scroll-target";

export async function captureReportVerticalScroll(
  page,
  capturePosition,
  { maxPositions = 100, settleMs = 150 } = {},
) {
  const targetInfo = await page.evaluate((attribute) => {
    const visualSelector = ".visualContainer,[data-visual-id],[data-visual-container]";
    const isVisible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 &&
        style.display !== "none" && style.visibility !== "hidden";
    };
    const hasVerticalScroll = (element) =>
      element.scrollHeight > element.clientHeight + 2;
    const isScrollable = (element) => {
      const overflow = getComputedStyle(element).overflowY;
      return hasVerticalScroll(element) &&
        ["auto", "scroll", "overlay"].includes(overflow);
    };

    const root = document.scrollingElement;
    const candidates = [...document.querySelectorAll("*")]
      .filter((element) =>
        isVisible(element) &&
        !element.closest(visualSelector) &&
        isScrollable(element) &&
        (/report|page|canvas/i.test(
          `${element.id} ${typeof element.className === "string" ? element.className : ""}`,
        ) || element.querySelector(visualSelector)),
      )
      .sort((left, right) =>
        (right.scrollHeight - right.clientHeight) -
        (left.scrollHeight - left.clientHeight),
      );
    const reportCandidate = candidates.find((element) =>
      /report|page|canvas/i.test(
        `${element.id} ${typeof element.className === "string" ? element.className : ""}`,
      ),
    );
    const target = reportCandidate ||
      (root && hasVerticalScroll(root) ? root : candidates[0] || null);
    if (!target) return null;

    target.setAttribute(attribute, "true");
    return {
      originalTop: target.scrollTop,
      maxScrollTop: Math.max(0, target.scrollHeight - target.clientHeight),
      viewportHeight: target.clientHeight,
    };
  }, scrollTargetAttribute);

  if (!targetInfo || targetInfo.maxScrollTop <= 2) {
    return {
      status: "not_found",
      positions: [],
      detail: "No vertically scrollable report page was found.",
    };
  }

  const target = page.locator(`[${scrollTargetAttribute}="true"]`).first();
  const step = Math.max(80, Math.floor(targetInfo.viewportHeight * 0.8));
  const capturedPositions = [];
  let status = "captured";

  try {
    await target.evaluate((element) => element.scrollTo(0, 0));
    let scrollTop = await target.evaluate((element) => element.scrollTop);
    let currentMaxScrollTop = await target.evaluate(
      (element) => Math.max(0, element.scrollHeight - element.clientHeight),
    );
    for (let index = 0; index < maxPositions; index += 1) {
      if (index > 0) {
        if (scrollTop >= currentMaxScrollTop - 2) break;
        const requestedTop = Math.min(scrollTop + step, currentMaxScrollTop);
        await target.evaluate((element, top) => element.scrollTo(0, top), requestedTop);
        await page.waitForTimeout(settleMs);
        const nextScrollTop = await target.evaluate((element) => element.scrollTop);
        if (nextScrollTop <= scrollTop + 1) {
          status = "partial";
          break;
        }
        scrollTop = nextScrollTop;
      } else {
        await page.waitForTimeout(settleMs);
      }
      currentMaxScrollTop = await target.evaluate(
        (element) => Math.max(0, element.scrollHeight - element.clientHeight),
      );
      await capturePosition({
        index: index + 1,
        scrollTop,
        maxScrollTop: currentMaxScrollTop,
      });
      capturedPositions.push({ index: index + 1, scrollTop });
      currentMaxScrollTop = await target.evaluate(
        (element) => Math.max(0, element.scrollHeight - element.clientHeight),
      );
    }
    const finalMaxScrollTop = await target.evaluate(
      (element) => Math.max(0, element.scrollHeight - element.clientHeight),
    );
    if (
      capturedPositions.length >= maxPositions &&
      scrollTop < finalMaxScrollTop - 2
    ) {
      status = "partial";
    }
  } finally {
    await target.evaluate(
      (element, values) => {
        element.scrollTo(0, values.originalTop);
        element.removeAttribute(values.attribute);
      },
      { originalTop: targetInfo.originalTop, attribute: scrollTargetAttribute },
    );
  }

  return {
    status,
    positions: capturedPositions,
    detail: `Captured ${capturedPositions.length} vertical report positions through ${capturedPositions.at(-1)?.scrollTop || 0}px.`,
  };
}
