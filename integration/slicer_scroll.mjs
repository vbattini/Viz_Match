export async function collectSlicerOptionScrolls(page, { filterNames = null } = {}) {
  const requestedFilterNames = Array.isArray(filterNames) && filterNames.length
    ? [...new Set(filterNames.map((name) => String(name || "").replace(/\s+/g, " ").trim()).filter(Boolean))]
    : null;
  const dropdowns = page.locator("[class*='slicer-dropdown-menu' i]");
  const dropdownCount = await dropdowns.count();
  const visibleDropdowns = [];
  for (let index = 0; index < dropdownCount; index += 1) {
    const dropdown = dropdowns.nth(index);
    if (await dropdown.isVisible()) visibleDropdowns.push(dropdown);
  }
  const trustedDropdown = visibleDropdowns.length === 1 ? visibleDropdowns[0] : null;
  let trustedDropdownClicked = false;
  let capture;
  try {
    if (
      trustedDropdown &&
      await trustedDropdown.getAttribute("aria-expanded") !== "true"
    ) {
      await trustedDropdown.click();
      trustedDropdownClicked = true;
    }
    capture = await page.evaluate(async ({
      requestedFilterNames,
      trustedDropdownClicked,
    }) => {
    const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim();
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 &&
        style.display !== "none" && style.visibility !== "hidden" &&
        element.getAttribute("aria-hidden") !== "true";
    };
    const waitForRender = () =>
      new Promise((resolve) => requestAnimationFrame(() =>
        requestAnimationFrame(resolve),
      ));
    const slicerSelector = "[class*='slicer' i]";
    const slicerTitleSelector =
      "[class*='slicerTitle' i],[class*='slicer-header-text' i],[data-visual-type*='slicer' i]";
    const slicerControlSelector = [
      "[role='combobox']",
      "[role='listbox']",
      "[aria-haspopup='listbox']",
      "[aria-expanded]",
      "[class*='slicer-dropdown' i]",
      "[class*='dropdown' i]",
      "[class*='slicerItemContainer' i]",
      "[role='checkbox']",
      "input[type='checkbox']",
      "[role='radio']",
      "input[type='radio']",
    ].join(",");
    const isFilterPaneToggle = (element) => {
      const labels = [
        element.getAttribute("aria-label"),
        element.getAttribute("title"),
        element.textContent,
      ].map(normalize);
      return labels.some((label) =>
        /^(?:show\s*\/\s*hide|show\s+or\s+hide)\s+filter\s+pane$/i.test(label),
      );
    };
    const isSlicerVisual = (element) => {
      if (isFilterPaneToggle(element)) return false;
      const explicitSlicer = /slicer/i.test(element.getAttribute("data-visual-type") || "");
      const hasSlicerClass = element.matches(slicerSelector) ||
        Boolean(element.querySelector(slicerSelector));
      const hasTitle = Boolean(element.querySelector(slicerTitleSelector));
      const hasControl = Boolean(element.querySelector(slicerControlSelector));
      return explicitSlicer || hasControl && (hasTitle || hasSlicerClass) &&
        ![...element.querySelectorAll("*")].some(isFilterPaneToggle);
    };
    const visualRoots = [...document.querySelectorAll(".visualContainer")]
      .filter(isSlicerVisual);
    const roots = visualRoots.length
      ? visualRoots
      : [...document.querySelectorAll(slicerSelector)].filter(
          (element) =>
            !element.parentElement?.closest(slicerSelector) &&
            isSlicerVisual(element) &&
            !isFilterPaneToggle(element),
        );
    const workflowRootSelector = [
      ".visualContainer[class*='slicer' i]",
      ".visualContainer:has([class*='slicer' i])",
      ".visualContainer[data-visual-type*='slicer' i]",
      ".visualContainer:has([data-visual-type*='slicer' i])",
    ].join(",");
    const workflowControlSelector = [
      "[role='combobox']",
      "[role='listbox']",
      "[aria-haspopup='listbox']",
      "[aria-expanded]",
      "[class*='slicer-dropdown' i]",
      "[class*='dropdown' i]",
      "[role='checkbox']",
      "input[type='checkbox']",
      "[role='radio']",
      "input[type='radio']",
    ].join(",");
    const workflowVisualRoots = [...document.querySelectorAll(workflowRootSelector)]
      .filter((element) => element.querySelector(workflowControlSelector));
    const workflowRoots = workflowVisualRoots.length
      ? workflowVisualRoots
      : [...document.querySelectorAll(slicerSelector)].filter(
          (element) =>
            !element.parentElement?.closest(slicerSelector) &&
            !element.querySelector(slicerSelector) &&
            element.querySelector(workflowControlSelector),
        );
    const triggerSelector = [
      "[role='combobox']",
      "[aria-haspopup='listbox']",
      "[aria-expanded]",
      "[class*='slicer-dropdown' i]",
      "[class*='dropdown' i]",
    ].join(",");
    const optionSelector = [
      "[role='option']",
      "[role='checkbox']",
      "[role='radio']",
      "[role='listitem']",
      "[role='treeitem']",
      "[role='menuitemcheckbox']",
      "[class*='slicerItemContainer' i]",
      "label:has(input[type='checkbox'])",
      "label:has(input[type='radio'])",
      "input[type='checkbox']",
      "input[type='radio']",
    ].join(",");
    const visibleSurface = (element) => {
      if (visible(element)) return element;
      if (element.matches("input[type='checkbox'],input[type='radio']")) {
        return [...(element.labels || [])].find(visible) || null;
      }
      return null;
    };
    const selectedState = (element) => {
      const control = element.matches(
        "input[type='checkbox'],input[type='radio'],[role='checkbox'],[role='radio']",
      )
        ? element
        : element.querySelector(
            "input[type='checkbox'],input[type='radio'],[role='checkbox'],[role='radio']",
          );
      const state = control || element;
      const checked = state.getAttribute("aria-checked");
      if (checked === "true" || checked === "false") return checked === "true";
      const selected = state.getAttribute("aria-selected");
      if (selected === "true" || selected === "false") return selected === "true";
      return state instanceof HTMLInputElement &&
        (state.type === "checkbox" || state.type === "radio")
        ? state.checked
        : null;
    };
    const readOptions = (container) => {
      const bounds = container.getBoundingClientRect();
      const candidates = [...container.querySelectorAll(optionSelector)]
        .filter((element) => {
          const surface = visibleSurface(element);
          if (!surface) return false;
          const rect = surface.getBoundingClientRect();
          return rect.bottom > bounds.top && rect.top < bounds.bottom &&
            rect.right > bounds.left && rect.left < bounds.right;
        })
        .map((element) => ({
          element,
          text: normalize(
            element.getAttribute("aria-label") ||
            element.getAttribute("title") ||
            element.innerText ||
            element.textContent ||
            [...(element.labels || [])].map((label) => label.innerText || label.textContent).join(" ") ||
            element.closest("label")?.innerText,
          ),
        }))
        .filter((item) => item.text);
      const options = candidates
        .filter((item) => !candidates.some((other) =>
          other.element !== item.element &&
          other.element.contains(item.element) &&
          other.text === item.text,
        ))
        .map((item) => ({
          text: item.text,
          selected: selectedState(item.element),
        }));
      if (options.length) return options;
      return String(container.innerText || "")
        .split(/\r?\n/)
        .map(normalize)
        .filter(Boolean)
        .map((text) => ({ text, selected: null }));
    };
    const mergeOptions = (current, incoming) => {
      if (!current.length) return [...incoming];
      const key = (item) => `${item.text}\u0000${item.selected}`;
      const limit = Math.min(current.length, incoming.length);
      for (let overlap = limit; overlap > 0; overlap -= 1) {
        const suffix = current.slice(-overlap).map(key);
        const prefix = incoming.slice(0, overlap).map(key);
        if (suffix.every((value, index) => value === prefix[index])) {
          return [...current, ...incoming.slice(overlap)];
        }
      }
      return [...current, ...incoming];
    };

    const requestedNameKeys = requestedFilterNames
      ? new Set(requestedFilterNames.map((name) => normalize(name).toLocaleLowerCase()))
      : null;
    const slicers = [];
    for (const [index, root] of roots.entries()) {
      if (!visible(root)) continue;
      const title = root.querySelector(
        "[role='heading'],[class*='visualTitle' i],[class*='slicerTitle' i]," +
        "[class*='slicer-header-text' i]",
      );
      const visual = root.closest(".visualContainer") || root;
      const name = normalize(
        title?.innerText ||
        root.querySelector("[class*='visual-slicer' i][title]")?.getAttribute("title") ||
        root.querySelector("[aria-label*='clear selection' i][title]")?.getAttribute("title") ||
        visual.getAttribute("aria-label") ||
        visual.getAttribute("data-visual-title") ||
        `Slicer ${index + 1}`,
      );
      if (requestedNameKeys && !requestedNameKeys.has(name.toLocaleLowerCase())) continue;
      const slicerIndex = workflowRoots.indexOf(root);
      const triggers = [...root.querySelectorAll(triggerSelector)]
        .filter((element) =>
          visible(element) &&
          !element.matches(
            "[role='option'],[role='checkbox'],[role='radio'],[role='listitem']," +
            "input[type='checkbox'],input[type='radio']",
          ),
        )
        .sort((left, right) => {
          const score = (element) =>
            (element.getAttribute("role") === "combobox" ? 4 : 0) +
            (element.getAttribute("aria-haspopup") === "listbox" ? 3 : 0) +
            (element.className?.toString().toLowerCase().includes("dropdown") ? 2 : 0) +
            (element.hasAttribute("aria-expanded") ? 1 : 0);
          return score(right) - score(left);
        });
      let trigger = triggers[0] || null;
      const currentRoot = () => {
        if (root.isConnected) return root;
        return [...document.querySelectorAll(".visualContainer")].find((element) => {
          const currentTitle = element.querySelector(
            "[role='heading'],[class*='visualTitle' i],[class*='slicerTitle' i]," +
            "[class*='slicer-header-text' i]",
          );
          return normalize(currentTitle?.innerText) === name;
        }) || root;
      };
      const currentVisual = () => {
        const activeRoot = currentRoot();
        return activeRoot.closest(".visualContainer") || activeRoot;
      };
      const currentTrigger = () => {
        const activeRoot = currentRoot();
        const activeTriggers = [...activeRoot.querySelectorAll(triggerSelector)]
          .filter(visible)
          .sort((left, right) => {
            const score = (element) =>
              (element.getAttribute("role") === "combobox" ? 4 : 0) +
              (element.getAttribute("aria-haspopup") === "listbox" ? 3 : 0) +
              (element.className?.toString().toLowerCase().includes("dropdown") ? 2 : 0) +
              (element.hasAttribute("aria-expanded") ? 1 : 0);
            return score(right) - score(left);
          });
        return activeTriggers[0] || trigger;
      };
      const hasCheckboxOptions = Boolean(
        root.querySelector("[role='checkbox'],input[type='checkbox']"),
      );
      const hasRadioOptions = Boolean(root.querySelector("[role='radio'],input[type='radio']"));
      const selectionControl = triggers[0]
        ? "dropdown"
        : hasCheckboxOptions
          ? "checkbox"
          : hasRadioOptions
            ? "radio"
            : null;
      const getPopupIds = () => {
        const activeTrigger = currentTrigger();
        return activeTrigger
          ? ["aria-controls", "aria-owns"]
            .flatMap((attribute) => (activeTrigger.getAttribute(attribute) || "").split(/\s+/))
            .filter(Boolean)
          : [];
      };
      const linkedPopup = getPopupIds()
        .map((id) => document.getElementById(id))
        .find((element) => element && visible(element));
      const rootListbox = [...root.querySelectorAll("[role='listbox']")].find(visible);
      const initiallyOpen = trigger
        ? currentTrigger()?.getAttribute("aria-expanded") === "true" ||
          Boolean(linkedPopup) ||
          (!currentTrigger()?.hasAttribute("aria-expanded") && Boolean(rootListbox))
        : Boolean(rootListbox);
      const openedByRun = Boolean(
        trigger && (!initiallyOpen || trustedDropdownClicked),
      );
      let listRoot = null;
      let scrollContainer = null;
      let options = [];
      let scrollViews = [];
      let reachedEnd = false;
      let error = "";
      const hasVisibleOptions = (container) => {
        if (!container) return false;
        const elements = [
          ...(container.matches(optionSelector) ? [container] : []),
          ...container.querySelectorAll(optionSelector),
        ];
        return elements.some((element) => Boolean(visibleSurface(element)));
      };
      const activePopup = () => {
        const linked = getPopupIds()
          .map((id) => document.getElementById(id))
          .find((element) => element && visible(element));
        if (linked) return linked;
        const activeVisual = currentVisual();
        const popups = [...document.querySelectorAll(
          ".slicer-dropdown-popup,[class*='dropdown-list' i]",
        )].filter((element) => {
          if (!visible(element)) return false;
          const visual = element.closest(".visualContainer");
          return !visual || visual === activeVisual || activeVisual.contains(visual);
        });
        const triggerRect = currentTrigger()?.getBoundingClientRect();
        if (!triggerRect) return popups[0] || null;
        const distance = (element) => {
          const rect = element.getBoundingClientRect();
          const horizontalGap = Math.max(
            rect.left - triggerRect.right,
            triggerRect.left - rect.right,
            0,
          );
          const verticalGap = Math.max(
            rect.top - triggerRect.bottom,
            triggerRect.top - rect.bottom,
            0,
          );
          return Math.hypot(horizontalGap, verticalGap);
        };
        return popups.sort((left, right) => distance(left) - distance(right))[0] || null;
      };

      try {
        if (openedByRun) {
          if (!trustedDropdownClicked) currentTrigger()?.click();
          let trustedClickFallbackIssued = false;
          for (let attempt = 0; attempt < 60; attempt += 1) {
            await waitForRender();
            const expanded = currentTrigger()?.getAttribute("aria-expanded") === "true";
            const popup = activePopup();
            const localOptions = hasVisibleOptions(currentRoot());
            const popupOptions = hasVisibleOptions(popup);
            const loader = popup?.querySelector("[class*='dropdown-loader' i]");
            const popupLoading = Boolean(loader && visible(loader));
            if (
              trustedDropdownClicked &&
              !trustedClickFallbackIssued &&
              attempt >= 5 &&
              !expanded &&
              !popup &&
              !localOptions &&
              !popupOptions
            ) {
              currentTrigger()?.click();
              trustedClickFallbackIssued = true;
              continue;
            }
            if (expanded && !popupLoading && (localOptions || popupOptions)) break;
            if (expanded && popup && !popupLoading && attempt >= 2) break;
            if (attempt < 59) await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
        const popup = activePopup();
        const activeRoot = currentRoot();
        const activeVisual = currentVisual();
        const popupCandidates = [...document.querySelectorAll(
          ".slicer-dropdown-popup,[class*='dropdown-list' i]",
        )].filter(visible);
        const scopedListboxes = [...activeRoot.querySelectorAll("[role='listbox']")]
          .filter(visible);
        const listboxes = [...document.querySelectorAll("[role='listbox']")]
          .filter((element) => {
            if (!visible(element)) return false;
            const visual = element.closest(".visualContainer");
            return !visual || visual === activeVisual || activeVisual.contains(visual);
          });
        const triggerRect = currentTrigger()?.getBoundingClientRect();
        const distance = (element) => {
          if (!triggerRect) return 0;
          const rect = element.getBoundingClientRect();
          const horizontalGap = Math.max(
            rect.left - triggerRect.right,
            triggerRect.left - rect.right,
            0,
          );
          const verticalGap = Math.max(
            rect.top - triggerRect.bottom,
            triggerRect.top - rect.bottom,
            0,
          );
          return Math.hypot(horizontalGap, verticalGap);
        };
        const nearest = (elements) =>
          [...elements].sort((left, right) => distance(left) - distance(right))[0] || null;
        const listbox = nearest(scopedListboxes) || nearest(listboxes);
        const dropdown = nearest(popupCandidates);
        const scopedOptions = [...activeRoot.querySelectorAll(optionSelector)]
          .filter((element) => Boolean(visibleSurface(element)));
        listRoot = popup || listbox || dropdown ||
          (scopedOptions.length ? activeRoot : null);
        if (!listRoot) {
          throw new Error(
            "No slicer-associated option list was found; unrelated report controls were ignored.",
          );
        }
        const candidates = [listRoot, ...listRoot.querySelectorAll("*")]
          .filter((element) => {
            if (!visible(element) || element === trigger) return false;
            const style = getComputedStyle(element);
            return element.getAttribute("role") === "listbox" ||
              (element.scrollHeight > element.clientHeight + 2 &&
                ["auto", "scroll", "hidden"].includes(style.overflowY));
          })
          .sort((left, right) =>
            Number(right.scrollHeight > right.clientHeight + 2) -
              Number(left.scrollHeight > left.clientHeight + 2) ||
            Number(right.getAttribute("role") === "listbox") -
              Number(left.getAttribute("role") === "listbox"),
          );
        const rawOptionElements = [
          ...(listRoot.matches(optionSelector) ? [listRoot] : []),
          ...listRoot.querySelectorAll(optionSelector),
        ];
        const optionSurfaces = rawOptionElements.map(visibleSurface);
        const visibleOptionCount = new Set(optionSurfaces.filter(Boolean)).size;
        const everyOptionVisible = optionSurfaces.length > 0 &&
          optionSurfaces.every(Boolean);
        scrollContainer = candidates[0] ||
          (visibleOptionCount > 0 && everyOptionVisible ? listRoot : null);
        if (!scrollContainer) {
          throw new Error("No visible slicer option list or vertical scroll container was found.");
        }

        const originalTop = scrollContainer.scrollTop;
        const maxTop = () => Math.max(
          0,
          scrollContainer.scrollHeight - scrollContainer.clientHeight,
        );
        const stepSize = Math.max(40, Math.floor(scrollContainer.clientHeight * 0.8));
        const scrollEndTolerance = 1;
        const recordView = (direction, viewIndex) => {
          const visibleOptions = readOptions(scrollContainer);
          scrollViews.push({
            direction,
            index: viewIndex,
            scrollTop: scrollContainer.scrollTop,
            options: visibleOptions,
          });
          return visibleOptions;
        };
        const waitForScrollSettled = async () => {
          const loadingSelector = [
            "[aria-busy='true']",
            "[role='progressbar']",
            "[class*='loading' i]",
            "[class*='spinner' i]",
            "[class*='loader' i]",
          ].join(",");
          const deadline = Date.now() + 10_000;
          let previousSnapshot = "";
          let stableSamples = 0;
          while (Date.now() < deadline) {
            await waitForRender();
            const loadingElements = [
              ...(listRoot.matches(loadingSelector) ? [listRoot] : []),
              ...listRoot.querySelectorAll(loadingSelector),
            ];
            const loading = loadingElements.some(visible) ||
              /\bloading\b/i.test(listRoot.innerText || "");
            const snapshot = JSON.stringify({
              scrollTop: scrollContainer.scrollTop,
              scrollHeight: scrollContainer.scrollHeight,
              options: readOptions(scrollContainer).map((option) => [
                option.text,
                option.selected,
              ]),
            });
            if (!loading && snapshot === previousSnapshot) {
              stableSamples += 1;
              if (stableSamples >= 2) return true;
            } else {
              stableSamples = 0;
            }
            previousSnapshot = snapshot;
            await new Promise((resolve) => setTimeout(resolve, 75));
          }
          return false;
        };
        scrollContainer.scrollTop = 0;
        if (!(await waitForScrollSettled())) {
          throw new Error("Slicer options did not settle at the start of the scroll.");
        }
        options = recordView(originalTop > 0 ? "Scroll up" : "Start", 0);
        let currentTop = scrollContainer.scrollTop;
        let viewIndex = 0;
        while (true) {
          const scrollLimit = maxTop();
          if (currentTop + scrollEndTolerance >= scrollLimit) {
            reachedEnd = true;
            break;
          }
          const previousTop = currentTop;
          scrollContainer.scrollTop = Math.min(scrollLimit, currentTop + stepSize);
          if (!(await waitForScrollSettled())) {
            throw new Error("Slicer options did not settle while scrolling down.");
          }
          currentTop = scrollContainer.scrollTop;
          options = mergeOptions(options, recordView("Scroll down", viewIndex + 1));
          viewIndex += 1;
          const settledScrollLimit = maxTop();
          if (currentTop + scrollEndTolerance >= settledScrollLimit) {
            reachedEnd = true;
            break;
          }
          if (currentTop <= previousTop) {
            throw new Error(
              `Slicer option scrolling stopped before its end (scrollTop ${currentTop} of ${settledScrollLimit}).`,
            );
          }
        }
        while (currentTop > 0) {
          const previousTop = currentTop;
          scrollContainer.scrollTop = Math.max(0, currentTop - stepSize);
          if (!(await waitForScrollSettled())) {
            throw new Error("Slicer options did not settle while scrolling up.");
          }
          currentTop = scrollContainer.scrollTop;
          recordView("Scroll up", viewIndex + 1);
          viewIndex += 1;
          if (currentTop >= previousTop) {
            throw new Error("Slicer option scrolling stopped before returning to the top.");
          }
        }
        const returnedToTop = currentTop === 0;
        scrollContainer.scrollTop = Math.min(originalTop, maxTop());
        if (!(await waitForScrollSettled())) {
          throw new Error("Slicer options did not settle after restoring the scroll position.");
        }
        reachedEnd = reachedEnd && returnedToTop;
      } catch (captureError) {
        error = captureError instanceof Error ? captureError.message : String(captureError);
      } finally {
        const activeTrigger = currentTrigger();
        if (activeTrigger && (openedByRun || initiallyOpen)) {
          activeTrigger.click();
          await waitForRender();
        }
      }

      const finalTrigger = currentTrigger();
      const closedAfterCapture = !finalTrigger ||
        (finalTrigger.hasAttribute("aria-expanded")
          ? finalTrigger.getAttribute("aria-expanded") === "false"
          : !listRoot || !visible(listRoot));
      slicers.push({
        index: slicerIndex,
        name,
        triggerFound: Boolean(triggers[0]),
        selectionControl,
        initiallyOpen,
        openedByRun,
        closedAfterCapture,
        options,
        scrollViews,
        complete: Boolean(scrollContainer && reachedEnd && options.length && !error),
        error,
      });
    }

    const slicerCounts = new Map();
    for (const slicer of slicers) {
      const key = slicer.name.toLocaleLowerCase();
      slicerCounts.set(key, (slicerCounts.get(key) || 0) + 1);
    }
    const missingRequestedFilters = requestedFilterNames
      ? requestedFilterNames.filter((name) =>
        !slicerCounts.has(normalize(name).toLocaleLowerCase()),
      )
      : [];
    const ambiguousRequestedFilters = requestedFilterNames
      ? requestedFilterNames.filter((name) =>
        (slicerCounts.get(normalize(name).toLocaleLowerCase()) || 0) > 1,
      )
      : [];
    const allRequestedSlicersComplete = requestedFilterNames
      ? missingRequestedFilters.length === 0 &&
        ambiguousRequestedFilters.length === 0 &&
        slicers.length === requestedFilterNames.length &&
        slicers.every((slicer) => slicer.complete)
      : slicers.length > 0 && slicers.every((slicer) => slicer.complete);
    const complete = allRequestedSlicersComplete;
    const optionNote = requestedFilterNames
      ? complete
        ? "Requested slicer options were captured while scrolling down and back up; slicers were closed without selecting options."
        : [
          missingRequestedFilters.length
            ? `Requested slicer(s) not found: ${missingRequestedFilters.join(", ")}.`
            : "",
          ambiguousRequestedFilters.length
            ? `Requested slicer name(s) are ambiguous: ${ambiguousRequestedFilters.join(", ")}.`
            : "",
          slicers.some((slicer) => !slicer.complete)
            ? "One or more requested slicer option lists could not be fully captured."
            : "",
        ].filter(Boolean).join(" ")
      : slicers.length
        ? complete
          ? "Slicer options were captured while scrolling down and back up; slicers were closed without selecting options."
          : "One or more slicer option lists could not be fully captured. Review per-slicer errors and scroll evidence."
        : "No slicer visuals were detected on this page.";
    return {
      source: "live_vertical_slicer_scroll",
      directions: ["Scroll down", "Scroll up"],
      slicerCount: slicers.length,
      complete,
      requestedFilterNames,
      missingRequestedFilters,
      ambiguousRequestedFilters,
      note: optionNote,
      slicers,
    };
    }, { requestedFilterNames, trustedDropdownClicked });
  } finally {
    const backdrops = page.locator(
      ".cdk-overlay-backdrop.cdk-overlay-backdrop-showing",
    );
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const dropdownOpen = trustedDropdown &&
        await trustedDropdown.getAttribute("aria-expanded") === "true";
      if (!dropdownOpen && await backdrops.count() === 0) break;
      await page.keyboard.press("Escape");
    }
    if (await backdrops.count() === 1 && await backdrops.first().isVisible()) {
      await backdrops.first().click({ timeout: 1_000 });
    }
  }
  if (trustedDropdown && capture) {
    const dropdownSlicers = capture.slicers.filter(
      (slicer) => slicer.selectionControl === "dropdown",
    );
    if (dropdownSlicers.length === 1) {
      const closed = await trustedDropdown.getAttribute("aria-expanded") === "false";
      dropdownSlicers[0].closedAfterCapture = closed;
      if (!closed) {
        dropdownSlicers[0].complete = false;
        dropdownSlicers[0].error ||= "Slicer dropdown remained open after option capture.";
        capture.note = `${capture.note} The slicer dropdown remained open after capture.`;
      }
      capture.complete = capture.complete && capture.slicers.every(
        (slicer) => slicer.complete,
      );
    }
  }
  if (capture && await page.locator(
    ".cdk-overlay-backdrop.cdk-overlay-backdrop-showing",
  ).count() > 0) {
    capture.complete = false;
    for (const slicer of capture.slicers) {
      slicer.complete = false;
      slicer.error ||= "A Power BI overlay remained open after option capture.";
    }
    capture.note = `${capture.note} A Power BI overlay remained open after option capture.`;
  }
  return capture;
}
