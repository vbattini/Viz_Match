import assert from "node:assert/strict";
import test from "node:test";
import { classifyVisualType } from "../visual_type.mjs";

test("classifies explicit visual types and accessible chart labels", () => {
  assert.deepEqual(
    classifyVisualType({ dataVisualType: "treemap" }),
    { type: "Treemap", evidence: "data-visual-type", confidence: "high" },
  );
  assert.deepEqual(
    classifyVisualType({ ariaLabel: "Stacked bar chart of units by department" }),
    { type: "Stacked Bar Chart", evidence: "accessible label", confidence: "medium" },
  );
  assert.deepEqual(
    classifyVisualType({ ariaLabel: "Line chart of monthly orders" }),
    { type: "Line Chart", evidence: "accessible label", confidence: "medium" },
  );
  assert.deepEqual(
    classifyVisualType({ dataVisualType: "KPI" }),
    { type: "KPI", evidence: "data-visual-type", confidence: "high" },
  );
  assert.equal(
    classifyVisualType({ ariaLabel: "Line items by month" }).type,
    "Unidentified",
  );
});

test("uses table and hierarchy semantics to distinguish tables from matrices", () => {
  assert.deepEqual(
    classifyVisualType({ containsGrid: true }),
    { type: "Table", evidence: "table/grid semantics", confidence: "high" },
  );
  assert.deepEqual(
    classifyVisualType({ containsTreeGrid: true }),
    { type: "Matrix", evidence: "hierarchical grid semantics", confidence: "high" },
  );
  assert.deepEqual(
    classifyVisualType({
      containsGrid: true,
      rowHeaderCount: 2,
      columnHeaderCount: 2,
      containsExpandableRows: true,
    }),
    {
      type: "Matrix",
      evidence: "grid with row and column headers plus hierarchy controls",
      confidence: "medium",
    },
  );
  assert.deepEqual(
    classifyVisualType({
      containsGrid: true,
      rowHeaderCount: 2,
      columnHeaderCount: 2,
    }),
    { type: "Table", evidence: "table/grid semantics", confidence: "high" },
  );
});

test("recognizes KPI cards and search inputs instead of generic grids", () => {
  assert.deepEqual(
    classifyVisualType({
      visualTitle: "Total Totes",
      textWithLineBreaks: "Total Totes\n\n5.09K",
      containsGrid: true,
    }),
    { type: "KPI Card", evidence: "single displayed metric", confidence: "high" },
  );
  assert.deepEqual(
    classifyVisualType({
      textWithLineBreaks: "SKUs Needing Photos\n\n192",
      containsGrid: true,
    }),
    { type: "KPI Card", evidence: "single displayed metric", confidence: "high" },
  );
  assert.deepEqual(
    classifyVisualType({ containsSearchInput: true }),
    { type: "Search Input", evidence: "search input semantics", confidence: "high" },
  );
  assert.deepEqual(
    classifyVisualType({
      visualTitle: "Fill Rate",
      textWithLineBreaks: "Fill Rate\n87.1%\n4 Week Avg: 86.2%(+1.11%)",
      width: 326,
      height: 138,
    }),
    { type: "KPI Card", evidence: "single metric card content", confidence: "medium" },
  );
  assert.deepEqual(
    classifyVisualType({ textWithLineBreaks: "85.0%\nYTD Fill Rate", width: 322, height: 108 }),
    { type: "KPI Card", evidence: "single metric card content", confidence: "medium" },
  );
});

test("recognizes line charts from time-series axes before paragraph text", () => {
  const text = [
    "Fill Rate",
    "0%",
    "50%",
    "100%",
    "Fiscal Week",
    ...Array.from({ length: 44 }, (_, index) => String(index + 1).padStart(2, "0")),
    "Fill Rate",
    "Vendor Adj Fill Rate",
  ].join("\n");
  assert.deepEqual(
    classifyVisualType({ textWithLineBreaks: text, width: 1317, height: 372 }),
    {
      type: "Line Chart",
      evidence: "time-series axes and repeated percentage values",
      confidence: "medium",
    },
  );
});

test("recognizes explanatory paragraph text and leaves unsupported types unidentified", () => {
  const paragraph = [
    "This definition explains how the recommended cap is calculated from expected movement.",
    "The value is rounded to a whole number so the result can be used for planning.",
  ].join("\n");
  assert.deepEqual(
    classifyVisualType({ text: paragraph }),
    { type: "Paragraph / Text Box", evidence: "visible paragraph text", confidence: "medium" },
  );
  assert.deepEqual(
    classifyVisualType({
      textWithLineBreaks:
        "Items that appear on this tab\n1. Lack a unique image in Bynder\n2. Are currently slotted in the Brightpick cell",
      containsHierarchicalRows: true,
    }),
    { type: "Paragraph / Text Box", evidence: "visible paragraph text", confidence: "medium" },
  );
  assert.deepEqual(
    classifyVisualType({
      textWithLineBreaks:
        "Glossary / Mathematical Definitions:\n\n" +
        "Cases per tote (Inline Cap) -\n\n" +
        "Calculated by multiplying the ship unit dimensions by the units per case.",
      containsHierarchicalRows: true,
    }),
    { type: "Paragraph / Text Box", evidence: "visible paragraph text", confidence: "medium" },
  );
  assert.deepEqual(
    classifyVisualType({
      textWithLineBreaks:
        "Items that appear on this tab\n\n" +
        "Lack a unique image in Bynder\n\n" +
        "Are currently slotted in the Brightpick cell",
      containsHierarchicalRows: true,
    }),
    { type: "Paragraph / Text Box", evidence: "visible paragraph text", confidence: "medium" },
  );
  assert.deepEqual(
    classifyVisualType({ ariaLabel: "Total Totes", text: "123" }),
    {
      type: "Unidentified",
      evidence: "visual type is not exposed by available DOM evidence",
      confidence: "low",
    },
  );
});
