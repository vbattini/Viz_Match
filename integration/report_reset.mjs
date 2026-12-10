import { waitForReportRender } from "./scenario_workflow.mjs";

const resetButtonName =
  /^Reset filters, slicers, and other data view changes/i;
const resetConfirmationPrompt =
  /Do you want to reset filters, slicers, and other data view changes you've made\?/i;

export async function resetReportViewToDefault(
  page,
  settleMs,
  timeoutMs,
  agent = null,
  assumeUnchanged = false,
) {
  const resetLabelPrefix =
    "Reset filters, slicers, and other data view changes";
  const resetSelector =
    `button[aria-label^='${resetLabelPrefix}']`;
  const findVisibleCandidates = async () => {
    const candidates = [];
    for (const frame of page.frames()) {
      const roleButtons = frame.getByRole("button", { name: resetButtonName });
      const roleCount = await roleButtons.count();
      const visibleRoleButtons = [];
      for (let index = 0; index < roleCount; index += 1) {
        const candidate = roleButtons.nth(index);
        if (await candidate.isVisible()) visibleRoleButtons.push(candidate);
      }
      if (visibleRoleButtons.length > 0) {
        candidates.push(...visibleRoleButtons);
        continue;
      }

      const ariaLabelButtons = frame.locator(resetSelector);
      const ariaLabelCount = await ariaLabelButtons.count();
      for (let index = 0; index < ariaLabelCount; index += 1) {
        const candidate = ariaLabelButtons.nth(index);
        if (await candidate.isVisible()) candidates.push(candidate);
      }
    }
    return candidates;
  };

  let visibleCandidates = await findVisibleCandidates();
  if (visibleCandidates.length === 0) {
    await Promise.all(page.frames().map(async (frame) => {
      try {
        await frame.locator(resetSelector).first().waitFor({
          state: "visible",
          timeout: Math.min(timeoutMs, 5_000),
        });
      } catch (error) {
        if (error?.name !== "TimeoutError") throw error;
      }
    }));
    visibleCandidates = await findVisibleCandidates();
  }
  let resetButton = visibleCandidates[0] || null;
  if (visibleCandidates.length === 0) {
    const domCandidates = [];
    for (const frame of page.frames()) {
      const count = await frame.evaluate((labelPrefix) => {
        const visible = (element) => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return rect.width > 0 && rect.height > 0 &&
            style.display !== "none" && style.visibility !== "hidden" &&
            element.getAttribute("aria-hidden") !== "true";
        };
        return [...document.querySelectorAll("button[aria-label]")]
          .filter((element) =>
            element.getAttribute("aria-label").startsWith(labelPrefix) &&
            visible(element)
          ).length;
      }, resetLabelPrefix);
      if (count === 1) {
        const handle = await frame.evaluateHandle((labelPrefix) => {
          const visible = (element) => {
            const rect = element.getBoundingClientRect();
            const style = getComputedStyle(element);
            return rect.width > 0 && rect.height > 0 &&
              style.display !== "none" && style.visibility !== "hidden" &&
              element.getAttribute("aria-hidden") !== "true";
          };
          return [...document.querySelectorAll("button[aria-label]")]
            .find((element) =>
              element.getAttribute("aria-label").startsWith(labelPrefix) &&
              visible(element)
            ) || null;
        }, resetLabelPrefix);
        const element = handle.asElement();
        if (element && await element.isVisible()) domCandidates.push(element);
        else await handle.dispose();
      } else if (count > 1) {
        throw new Error(
          `Expected one visible Power BI reset-to-default control, found ${count} in a report frame.`,
        );
      }
    }
    if (domCandidates.length > 1) {
      throw new Error(
        `Expected one visible Power BI reset-to-default control, found ${domCandidates.length} across report frames.`,
      );
    }
    if (domCandidates.length === 1) resetButton = domCandidates[0];
  }
  if (!resetButton) {
    if (assumeUnchanged) {
      return {
        status: "already_default",
        detail: "The untouched report page has no view changes to reset.",
      };
    }
    return {
      status: "unavailable",
      detail: "Power BI reset-to-default control was not found.",
    };
  }
  if (visibleCandidates.length > 1) {
    throw new Error(
      `Expected one visible Power BI reset-to-default control, found ${visibleCandidates.length}.`,
    );
  }

  if (!(await resetButton.isEnabled())) {
    return {
      status: "already_default",
      detail: "Reset control is disabled; there are no report view changes to reset.",
    };
  }

  const confirmationDialog = page
    .getByRole("dialog")
    .filter({ hasText: resetConfirmationPrompt });

  if (agent) {
    await agent.ai(
      "On this Power BI report page, click the green toolbar button for " +
      "'Reset filters, slicers, and other data view changes you've made'. " +
      "If a 'Reset to default' confirmation dialog appears, click its Reset " +
      "button. Do not click Cancel or change any other report controls.",
    );
    if (await confirmationDialog.isVisible()) {
      return {
        status: "unable_to_verify",
        detail: "Midscene left the Power BI reset confirmation dialog open.",
      };
    }
  } else {
    await resetButton.click({ timeout: 10_000 });
    let confirmationVisible = false;
    try {
      await confirmationDialog.waitFor({ state: "visible", timeout: 2_000 });
      confirmationVisible = true;
    } catch (error) {
      if (error?.name !== "TimeoutError") throw error;
    }
    if (confirmationVisible) {
      const confirmButtons = confirmationDialog.getByRole("button", { name: /^Reset$/i });
      const confirmCount = await confirmButtons.count();
      if (confirmCount !== 1) {
        throw new Error(
          `Expected one Reset confirmation button, found ${confirmCount}.`,
        );
      }
      await confirmButtons.click({ timeout: 10_000 });
    } else if (await page.getByText(resetConfirmationPrompt).isVisible()) {
      throw new Error("Reset confirmation appeared without an accessible dialog.");
    }
  }

  const readiness = await waitForReportRender(page, settleMs, timeoutMs);
  if (!readiness.ready) {
    return {
      status: "unable_to_verify",
      detail: readiness.detail,
    };
  }

  return {
    status: "reset",
    detail: "Power BI reset-to-default completed and visuals settled.",
    stableForMs: readiness.stableForMs,
  };
}
