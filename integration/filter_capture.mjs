export async function collectFilterDescriptors(page) {
  return page.evaluate(() => {
    const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 &&
        style.display !== "none" && style.visibility !== "hidden" &&
        element.getAttribute("aria-hidden") !== "true";
    };
    const text = (element) => clean(element.innerText || element.textContent);
    const accessibleLabel = (element) => {
      const labelledBy = String(element.getAttribute("aria-labelledby") || "")
        .split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map(text)
        .join(" ");
      return clean(
        element.getAttribute("aria-label") ||
        labelledBy ||
        element.labels?.[0]?.innerText ||
        element.getAttribute("title") ||
        "",
      );
    };
    const slicerSelector = "[class*='slicer' i]";
    const slicerVisualSelector = "[data-visual-type*='slicer' i]";
    const visualSelector = ".visualContainer,[data-visual-id],[data-visual-type]";
    const visualTitleSelector =
      "[role='heading'],[data-visual-title],[class*='visualTitle' i],h1,h2,h3,h4,h5,h6";
    const semanticSlicerControlSelector = [
      "[role='combobox']",
      "[role='listbox']",
      "[aria-haspopup='listbox']",
      "select",
    ].join(",");
    const slicerPopupSelector = ".slicer-dropdown-popup,[class*='dropdown-list' i]";
    const filterCardSelector = [
      "[class*='filtercard' i]",
      "[class*='filter-card' i]",
      "[data-testid*='filter' i]",
    ].join(",");
    const filterPaneSelector = "[class*='filterpane' i],[class*='filter-pane' i]";
    const controlSelector = [
      "[role='combobox']",
      "[role='listbox']",
      "[aria-haspopup='listbox']",
      "button[aria-label*='filter' i]",
      "[role='button'][aria-label*='filter' i]",
      "input[aria-label*='filter' i]",
      "button[aria-label*='slicer' i]",
      "[role='button'][aria-label*='slicer' i]",
      "select",
    ].join(",");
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
    const isFilterCard = (element) => element.matches(filterCardSelector);
    const isGlobalResetControl = (element) =>
      /\breset\b.*\bfilters?\b/i.test(
        `${element.getAttribute("aria-label") || ""} ${element.getAttribute("title") || ""}`,
      );
    const isFilterPaneToggle = (element) =>
      element.matches("button,[role='button']") &&
      /\b(?:show|hide)\b.{0,24}\bfilters?\s+pane\b/i.test(
        `${element.getAttribute("aria-label") || ""} ` +
        `${element.getAttribute("title") || ""} ${text(element)}`,
      );
    const isFilterPaneToggleName = (value) =>
      /^(?:show\s*\/\s*hide|show\s+or\s+hide|show|hide)\s+(?:the\s+)?filters?\s+pane$/i
        .test(clean(value));
    const classText = (element) =>
      typeof element.className === "string" ? element.className : "";
    const topmostAncestor = (element, selector, boundary) => {
      let root = element.matches(selector) ? element : null;
      for (let parent = element.parentElement; parent && parent !== boundary; parent = parent.parentElement) {
        if (parent.matches(selector)) root = parent;
      }
      return root;
    };
    const isSlicerRoot = (element) => {
      if (!element) return false;
      if (/slicer/i.test(element.getAttribute("data-visual-type") || "")) return true;
      const hasSlicerClass = element.matches(slicerSelector) ||
        Boolean(element.querySelector(slicerSelector));
      const hasSlicerControl = element.matches(slicerControlSelector) ||
        Boolean(element.querySelector(slicerControlSelector));
      return hasSlicerClass && hasSlicerControl;
    };
    const normalizeLabelWords = (value) =>
      clean(value)
        .toLocaleLowerCase()
        .replace(/[\W_]+/g, " ")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    const slicerLabelsMatch = (controlLabel, visualLabel) => {
      if (
        normalizeLabelWords(controlLabel).join(" ") ===
        normalizeLabelWords(visualLabel).join(" ")
      ) {
        return true;
      }

      const controlParts = String(controlLabel).split(",").map(normalizeLabelWords);
      const visualParts = String(visualLabel).split(",").map(normalizeLabelWords);
      if (
        controlParts.length < 2 ||
        controlParts.length !== visualParts.length ||
        controlParts.some((part) => !part.length) ||
        visualParts.some((part) => !part.length)
      ) {
        return false;
      }

      let commonPrefixLength = 0;
      while (
        controlParts[0][commonPrefixLength] &&
        controlParts.every(
          (part) => part[commonPrefixLength] === controlParts[0][commonPrefixLength],
        )
      ) {
        commonPrefixLength += 1;
      }
      return commonPrefixLength > 0 && controlParts.every(
        (part, index) =>
          part.slice(commonPrefixLength).join(" ") === visualParts[index].join(" "),
      );
    };
    const isNamedSlicerControl = (element, visual) => {
      if (!visual || !element.matches(semanticSlicerControlSelector)) return false;
      const controlLabel = accessibleLabel(element);
      const visualTitle = [...visual.querySelectorAll(visualTitleSelector)].find(visible);
      const visualLabel = clean(
        visual.getAttribute("aria-label") || (visualTitle && text(visualTitle)) || "",
      );
      return Boolean(
        controlLabel &&
        visualLabel &&
        slicerLabelsMatch(controlLabel, visualLabel),
      );
    };
    const candidates = [
      ...document.querySelectorAll(
        `${slicerSelector},${slicerVisualSelector},${filterCardSelector},` +
          `${filterPaneSelector},${controlSelector}`,
      ),
    ].filter((element) =>
      visible(element) &&
      !element.closest(slicerPopupSelector) &&
      !isGlobalResetControl(element) &&
      !isFilterPaneToggle(element),
    );
    const roots = new Set();
    for (const element of candidates) {
      if (
        element.matches(filterPaneSelector) &&
        element.querySelector(filterCardSelector)
      ) {
        continue;
      }
      const filterCard = topmostAncestor(element, filterCardSelector);
      const filterPane = filterCard
        ? null
        : element.closest(filterPaneSelector);
      const visual = element.closest(visualSelector);
      const slicer = topmostAncestor(element, slicerSelector, visual);
      const slicerVisual = element.closest(slicerVisualSelector);
      const semanticSlicerRoot = isNamedSlicerControl(element, visual) ? visual : null;
      const confirmedSlicer = isSlicerRoot(slicer)
        ? slicer
        : isSlicerRoot(slicerVisual)
          ? slicerVisual
          : semanticSlicerRoot;
      if (visual && !filterCard && !filterPane && !confirmedSlicer) continue;
      if (slicer && !confirmedSlicer && !filterCard && !filterPane) continue;
      const root = filterCard || filterPane || confirmedSlicer || element;
      if (visible(root)) roots.add(root);
    }

    return [...roots].map((root) => {
      const visual = root.closest(visualSelector);
      const semanticLabel = root.querySelector(
        "[role='heading'],[class*='slicerTitle' i],[class*='filterCardTitle' i]," +
          "[class*='slicer-header-text' i]," +
        "[class*='filterCardHeader' i],[class*='filterName' i]",
      );
      const rootAriaLabel = root.getAttribute("aria-label") || "";
      const rootTitle = root.getAttribute("title") || "";
      const textLines = String(root.innerText || root.textContent || "")
        .split(/\r?\n/)
        .map(clean)
        .filter(Boolean);
      const filterName = clean(
        semanticLabel && text(semanticLabel) ||
        rootAriaLabel ||
        rootTitle ||
        textLines[0] ||
        "",
      );
      const valueSelector = [
        "[role='combobox']",
        "[role='listbox']",
        "[aria-haspopup='listbox']",
        "select",
        "[class*='slicer-dropdown' i]",
        "[class*='slicer-restatement' i]",
        "[class*='filterCardValue' i]",
        "[class*='filter-value' i]",
        "[class*='selected' i]",
      ].join(",");
      const controls = [
        ...(root.matches(valueSelector) ? [root] : []),
        ...root.querySelectorAll(valueSelector),
      ].filter(visible);
      const selectedOptions = [
        ...root.querySelectorAll(
          "[aria-selected='true'],[aria-checked='true'],input:checked",
        ),
      ]
        .map((option) => clean(
          option.getAttribute("aria-label") ||
          option.labels?.[0]?.innerText ||
          text(option),
        ))
        .filter(Boolean);
      const controlValues = controls
        .map((control) => clean(
          control.getAttribute("aria-valuetext") ||
          control.value ||
          text(control),
        ))
        .filter(Boolean);
      const fallbackValues = textLines.filter(
        (line) => line.toLocaleLowerCase() !== filterName.toLocaleLowerCase(),
      );
      const hasSelectionOptions = Boolean(root.querySelector(
        "[role='radio'],input[type='radio'],[role='checkbox'],input[type='checkbox'],[role='option']",
      ));
      const selection = [...new Set(
        selectedOptions.length
          ? selectedOptions
          : controlValues.length
            ? controlValues
            : hasSelectionOptions
              ? []
              : fallbackValues,
      )].join(", ");
      const rect = root.getBoundingClientRect();
      const role = root.getAttribute("role") || "";
      const ariaLabel = rootAriaLabel || root.querySelector("[aria-label]")?.getAttribute("aria-label") || "";
      const title = rootTitle || root.querySelector("[title]")?.getAttribute("title") || "";
      const associatedVisual = visual
        ? visual.getAttribute("data-visual-id") ||
          visual.getAttribute("aria-label") ||
          text(visual).slice(0, 200)
        : null;
      const isSlicer =
        isSlicerRoot(root) ||
        (root === visual &&
          [...root.querySelectorAll(semanticSlicerControlSelector)]
            .some((control) => isNamedSlicerControl(control, visual)));
      const filterType = root.matches(filterCardSelector) || root.matches(filterPaneSelector)
        ? "filter-pane"
        : isSlicer
          ? "slicer"
          : "filter-control";

      return {
        tag: root.tagName.toLowerCase(),
        role,
        ariaLabel,
        title,
        name: root.getAttribute("name") || "",
        text: text(root).slice(0, 500),
        id: root.id || "",
        className: classText(root).slice(0, 300),
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        associatedVisual,
        filterType,
        filterName,
        selection,
      };
    }).filter((item) =>
      item.filterName && !isFilterPaneToggleName(item.filterName),
    );
  });
}
