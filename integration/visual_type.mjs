function normalizeSignal(value) {
  return String(value || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase();
}

const typePatterns = [
  [/\b100\s*(?:%|percent)\s*stacked\s+bar(?:\s+chart)?\b/, "100% Stacked Bar Chart"],
  [/\bstacked\s+bar(?:\s+chart)?\b/, "Stacked Bar Chart"],
  [/\bclustered\s+bar(?:\s+chart)?\b/, "Clustered Bar Chart"],
  [/\bbar\s+chart\b/, "Bar Chart"],
  [/\b100\s*(?:%|percent)\s*stacked\s+column(?:\s+chart)?\b/, "100% Stacked Column Chart"],
  [/\bstacked\s+column(?:\s+chart)?\b/, "Stacked Column Chart"],
  [/\bclustered\s+column(?:\s+chart)?\b/, "Clustered Column Chart"],
  [/\bcolumn\s+chart\b/, "Column Chart"],
  [/\bline\s+chart\b/, "Line Chart"],
  [/\barea\s+chart\b/, "Area Chart"],
  [/\btreemap\b/, "Treemap"],
  [/\bdonut\s+chart\b/, "Donut Chart"],
  [/\bpie\s+chart\b/, "Pie Chart"],
  [/\bscatter\s+plot\b/, "Scatter Plot"],
  [/\bbubble\s+chart\b/, "Bubble Chart"],
  [/\bcombo\s+chart\b/, "Combo Chart"],
  [/\bwaterfall\s+chart\b/, "Waterfall Chart"],
  [/\bfunnel\s+chart\b/, "Funnel Chart"],
  [/\bribbon\s+chart\b/, "Ribbon Chart"],
  [/\bfilled\s+map\b/, "Filled Map"],
  [/\bmap\b/, "Map"],
  [/\bheat\s*map\b/, "Heatmap"],
  [/\bhistogram\b/, "Histogram"],
  [/\bgauge\b/, "Gauge"],
  [/\bkpi\b/, "KPI"],
  [/\bcard\b/, "KPI Card"],
  [/\bmatrix\b/, "Matrix"],
  [/\btable\b/, "Table"],
  [/\bslicer\b|\bdropdown\b/, "Slicer / Dropdown"],
  [/\bparagraph\b|\btext\s*box\b|\btextbox\b/, "Paragraph / Text Box"],
];

const shortTypeAliases = new Map([
  ["bar", "Bar Chart"],
  ["column", "Column Chart"],
  ["line", "Line Chart"],
  ["area", "Area Chart"],
  ["donut", "Donut Chart"],
  ["pie", "Pie Chart"],
  ["scatter", "Scatter Plot"],
  ["bubble", "Bubble Chart"],
  ["combo", "Combo Chart"],
  ["waterfall", "Waterfall Chart"],
  ["funnel", "Funnel Chart"],
  ["ribbon", "Ribbon Chart"],
  ["card", "KPI Card"],
]);

function classifySignal(value, source, allowShortNames) {
  const signal = normalizeSignal(value);
  if (!signal) return null;
  for (const [pattern, type] of typePatterns) {
    if (pattern.test(signal)) {
      return { type, evidence: source, confidence: source === "data-visual-type" ? "high" : "medium" };
    }
  }
  if (allowShortNames && shortTypeAliases.has(signal)) {
    return {
      type: shortTypeAliases.get(signal),
      evidence: source,
      confidence: source === "data-visual-type" ? "high" : "medium",
    };
  }
  return null;
}

function hasParagraphContent(visual) {
  const rawText = String(visual.textWithLineBreaks || visual.text || "");
  const structuredGrid = visual.containsTable || visual.containsGrid || visual.containsTreeGrid;
  const lines = rawText.split(/\r?\n/).map((line) => line.trim());
  const nonEmptyLines = lines.filter(Boolean);
  const proseLines = lines.filter((line) => line.length >= 45 && /\s/.test(line));
  const wordCount = rawText.trim().split(/\s+/).filter(Boolean).length;
  const sentenceCount = (rawText.match(/[.!?](?:\s|$)/g) || []).length;
  const listItemCount = lines.filter((line) => /^(?:\d+[.)]|[-*•])\s+/.test(line)).length;
  return (
    (wordCount >= 25 && sentenceCount >= 2 &&
      (proseLines.length >= 2 || sentenceCount >= 3)) ||
    (wordCount >= 12 && listItemCount >= 2) ||
    (!structuredGrid && wordCount >= 12 && rawText.length >= 75 && nonEmptyLines.length >= 3) ||
    (!structuredGrid && wordCount >= 35 && proseLines.some((line) => line.length >= 120))
  );
}

function hasTimeSeriesLineChartEvidence(visual) {
  const rawText = String(visual.textWithLineBreaks || visual.text || "");
  const lines = rawText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const timeAxis = /\b(?:fiscal\s+week|fiscal\s+period|fiscal\s+year|weekly|monthly|quarterly|date)\b/i
    .test(rawText);
  const percentTicks = lines.filter((line) => /^\d+(?:\.\d+)?%$/.test(line)).length;
  const categoryTicks = lines.filter((line) =>
    /^\d{1,2}$/.test(line) || /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(line)
  ).length;
  const width = Number(visual.width) || 0;
  const height = Number(visual.height) || 0;
  return (
    !visual.containsTable &&
    !visual.containsGrid &&
    !visual.containsTreeGrid &&
    !visual.containsSlicer &&
    timeAxis &&
    /\bfill\s+rate\b/i.test(rawText) &&
    percentTicks >= 3 &&
    categoryTicks >= 3 &&
    (!width || !height || width > height)
  );
}

function hasMetricCardEvidence(visual) {
  if (
    visual.containsTable ||
    visual.containsGrid ||
    visual.containsTreeGrid ||
    visual.containsSlicer
  ) {
    return false;
  }
  const rawText = String(visual.textWithLineBreaks || visual.text || "");
  const lines = rawText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const title = normalizeSignal(visual.visualTitle || visual.ariaLabel || visual.title);
  const hasTitle = Boolean(title) || lines.some((line) => !isMetricValue(line));
  return (
    hasTitle &&
    lines.length >= 2 &&
    lines.length <= 4 &&
    rawText.length <= 100 &&
    lines.filter(isMetricValue).length >= 1 &&
    lines.filter(isMetricValue).length <= 2
  );
}

function isMetricValue(value) {
  const normalized = String(value || "").trim();
  return /^(?:[$€£]\s*)?[-+]?\(?\d[\d,]*(?:\.\d+)?\s*(?:%|[KMBT])?\)?$/i.test(normalized);
}

function hasSingleMetric(visual) {
  if (
    !visual.containsGrid ||
    visual.containsTable ||
    visual.containsTreeGrid ||
    visual.containsHierarchicalRows
  ) {
    return false;
  }
  const lines = String(visual.textWithLineBreaks || visual.text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const title = normalizeSignal(visual.visualTitle || visual.ariaLabel || visual.title);
  const contentLines = title
    ? lines.filter((line) => normalizeSignal(line) !== title)
    : lines.filter((line) => !isMetricValue(line));
  return contentLines.length <= 1 && lines.some(isMetricValue);
}

function hasCorroboratedHierarchyEvidence(visual) {
  const hasGrid = visual.containsGrid || visual.containsTable;
  const hasRowHeaders = Number(visual.rowHeaderCount) > 0 ||
    visual.containsRowHeaders === true;
  const hasColumnHeaders = Number(visual.columnHeaderCount) > 0 ||
    visual.containsColumnHeaders === true;
  const hasExpandEvidence = visual.containsExpandableRows ||
    visual.containsHierarchyControls;
  return hasGrid && hasRowHeaders && hasColumnHeaders && hasExpandEvidence;
}

export function classifyVisualType(visual = {}) {
  const signals = [
    [visual.dataVisualType, "data-visual-type", true],
    [visual.ariaLabel, "accessible label", false],
    [visual.title, "title attribute", false],
    [visual.className, "visual classes", true],
  ];
  for (const [value, source, allowShortNames] of signals) {
    const detected = classifySignal(value, source, allowShortNames);
    if (detected) return detected;
  }

  if (visual.containsSlicer) {
    return { type: "Slicer / Dropdown", evidence: "slicer control semantics", confidence: "high" };
  }
  if (visual.containsSearchInput) {
    return { type: "Search Input", evidence: "search input semantics", confidence: "high" };
  }
  if (visual.containsTextBox) {
    return { type: "Paragraph / Text Box", evidence: "text-box semantics", confidence: "high" };
  }
  if (hasTimeSeriesLineChartEvidence(visual)) {
    return {
      type: "Line Chart",
      evidence: "time-series axes and repeated percentage values",
      confidence: "medium",
    };
  }
  if (hasMetricCardEvidence(visual)) {
    return { type: "KPI Card", evidence: "single metric card content", confidence: "medium" };
  }
  if (hasParagraphContent(visual)) {
    return { type: "Paragraph / Text Box", evidence: "visible paragraph text", confidence: "medium" };
  }
  if (hasSingleMetric(visual)) {
    return { type: "KPI Card", evidence: "single displayed metric", confidence: "high" };
  }
  if (visual.containsTreeGrid || visual.containsHierarchicalRows) {
    return { type: "Matrix", evidence: "hierarchical grid semantics", confidence: "high" };
  }
  if (hasCorroboratedHierarchyEvidence(visual)) {
    return {
      type: "Matrix",
      evidence: "grid with row and column headers plus hierarchy controls",
      confidence: "medium",
    };
  }
  if (visual.containsTable || visual.containsGrid) {
    return { type: "Table", evidence: "table/grid semantics", confidence: "high" };
  }
  return {
    type: "Unidentified",
    evidence: "visual type is not exposed by available DOM evidence",
    confidence: "low",
  };
}
