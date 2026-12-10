import assert from "node:assert/strict";
import test from "node:test";

import { inferVisualRowHeaders } from "../row_header_inference.mjs";

const rowLabel = {
  role: "group",
  visualType: "Unidentified",
  visualTitle: null,
  visualTitleSource: null,
  ariaLabel: "",
  title: "",
  dataVisualType: "",
  containsGrid: false,
  containsTreeGrid: false,
  containsTable: false,
  containsSlicer: false,
  containsTextBox: false,
  isApplicationChrome: false,
  textWithLineBreaks: "\n\n\n\n\n\n IPLH - Core Store",
  x: 469,
  y: 985,
  width: 111,
  height: 46,
};

const tableCells = [
  { role: "group", visualType: "Table", containsGrid: true, x: 603, y: 986, width: 216, height: 47 },
  { role: "group", visualType: "Table", containsGrid: true, x: 828, y: 986, width: 218, height: 47 },
  { role: "group", visualType: "Table", containsGrid: true, x: 1052, y: 986, width: 210, height: 47 },
];

test("infers textWithLineBreaks as a row header beside table cells", () => {
  const rowHeaders = inferVisualRowHeaders([rowLabel, ...tableCells]);

  assert.equal(rowHeaders.length, 1);
  assert.equal(rowHeaders[0].text, "IPLH - Core Store");
  assert.equal(rowHeaders[0].role, "rowheader");
  assert.equal(rowHeaders[0].sourceRole, "group");
  assert.equal(rowHeaders[0].evidenceSource, "textWithLineBreaks");
  assert.equal(rowHeaders[0].associatedVisualType, "Table");
});

test("associates an inferred row header with the nearest table visual", () => {
  const identifiedCells = tableCells.map((cell, index) => ({
    ...cell,
    id: `table-segment-${index}`,
    associatedVisual: "Store Summary",
  }));
  const rowHeaders = inferVisualRowHeaders([rowLabel, ...identifiedCells]);

  assert.equal(rowHeaders.length, 1);
  assert.equal(rowHeaders[0].associatedVisual, "table-segment-0");
});

test("adds the nearby table association to an existing unassociated row header", () => {
  const existingHeader = {
    role: "rowheader",
    text: "IPLH - Core Store",
    x: rowLabel.x,
    y: rowLabel.y,
    width: rowLabel.width,
    height: rowLabel.height,
  };
  const identifiedCells = tableCells.map((cell) => ({
    ...cell,
    associatedVisual: "Store Summary",
  }));
  const rowHeaders = inferVisualRowHeaders([rowLabel, ...identifiedCells], [existingHeader]);

  assert.equal(rowHeaders.length, 1);
  assert.equal(rowHeaders[0].associatedVisual, "Store Summary");
});

test("does not infer titles or text without adjacent table-row evidence", () => {
  const titledLabel = { ...rowLabel, visualTitle: "IPLH - Core Store" };
  const distantCells = tableCells.map((cell) => ({ ...cell, y: cell.y + 100 }));

  assert.deepEqual(
    inferVisualRowHeaders([titledLabel, ...tableCells]),
    [],
  );
  assert.deepEqual(
    inferVisualRowHeaders([rowLabel, ...distantCells]),
    [],
  );
});

test("deduplicates the same semantic row-header occurrence", () => {
  const semanticHeader = {
    role: "rowheader",
    text: "IPLH - Core Store",
    x: 469,
    y: 985,
    width: 111,
    height: 46,
  };

  const rowHeaders = inferVisualRowHeaders(
    [rowLabel, ...tableCells],
    [semanticHeader],
  );

  assert.equal(rowHeaders.length, 1);
  assert.equal(rowHeaders[0].role, "rowheader");
});

test("ignores empty semantic row-header elements", () => {
  const rowHeaders = inferVisualRowHeaders(
    [rowLabel, ...tableCells],
    [{ role: "rowheader", text: "" }],
  );

  assert.equal(rowHeaders.length, 1);
  assert.equal(rowHeaders[0].text, "IPLH - Core Store");
});
