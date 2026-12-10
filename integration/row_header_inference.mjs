function normalizedText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function isTableVisual(visual) {
  const type = String(visual.visualType || "").toLowerCase();
  return type === "table" || type === "matrix" ||
    visual.containsGrid === true ||
    visual.containsTreeGrid === true ||
    visual.containsTable === true;
}

function alignsWithRow(candidate, cell) {
  const candidateX = Number(candidate.x);
  const candidateY = Number(candidate.y);
  const candidateWidth = Number(candidate.width);
  const candidateHeight = Number(candidate.height);
  const cellX = Number(cell.x);
  const cellY = Number(cell.y);
  const cellWidth = Number(cell.width);
  const cellHeight = Number(cell.height);
  if (![candidateX, candidateY, candidateWidth, candidateHeight, cellX, cellY, cellWidth, cellHeight]
    .every(Number.isFinite) || candidateHeight <= 0 || cellHeight <= 0) {
    return false;
  }

  const verticalOverlap = Math.max(
    0,
    Math.min(candidateY + candidateHeight, cellY + cellHeight) -
      Math.max(candidateY, cellY),
  );
  const overlapRatio = verticalOverlap / Math.min(candidateHeight, cellHeight);
  const horizontalGap = cellX - (candidateX + candidateWidth);
  return overlapRatio >= 0.5 &&
    horizontalGap >= -2;
}

function sameOccurrence(first, second) {
  if (normalizedText(first.text || first.textWithLineBreaks) !==
      normalizedText(second.text || second.textWithLineBreaks)) {
    return false;
  }

  const coordinates = ["x", "y", "width", "height"];
  if (!coordinates.every((key) =>
    Number.isFinite(Number(first[key])) && Number.isFinite(Number(second[key]))
  )) {
    return false;
  }
  return coordinates.every((key) => Math.abs(Number(first[key]) - Number(second[key])) <= 2);
}

function visualIdentity(visual) {
  for (const key of [
    "dataVisualId",
    "visualId",
    "id",
    "associatedVisual",
    "visualTitle",
    "title",
    "ariaLabel",
    "name",
  ]) {
    const identity = normalizedText(visual?.[key]);
    if (identity) return identity;
  }
  return null;
}

function nearestTableAssociation(candidate, tableCells) {
  const aligned = tableCells
    .filter((cell) => cell !== candidate && alignsWithRow(candidate, cell))
    .sort((first, second) => Number(first.x) - Number(second.x));
  return aligned.map(visualIdentity).find(Boolean) || null;
}

export function inferVisualRowHeaders(visualContainers, existingRowHeaders = []) {
  if (!Array.isArray(visualContainers)) return existingRowHeaders;

  const rowHeaders = Array.isArray(existingRowHeaders)
    ? existingRowHeaders.filter((header) =>
      normalizedText(typeof header === "string" ? header : header?.text || header?.textWithLineBreaks)
    ).map((header) => typeof header === "string" ? header : { ...header })
    : [];
  const tableCells = visualContainers.filter(isTableVisual);

  for (const header of rowHeaders) {
    if (typeof header !== "object" || header.associatedVisual) continue;
    const associatedVisual = nearestTableAssociation(header, tableCells);
    if (associatedVisual) {
      header.associatedVisual = associatedVisual;
      header.associatedVisualType = tableCells.find((cell) =>
        visualIdentity(cell) === associatedVisual,
      )?.visualType || null;
    }
  }

  for (const candidate of visualContainers) {
    const text = normalizedText(candidate.textWithLineBreaks);
    if (
      !text ||
      candidate.role !== "group" ||
      String(candidate.visualType || "").toLowerCase() !== "unidentified" ||
      candidate.visualTitle ||
      candidate.visualTitleSource ||
      candidate.ariaLabel ||
      candidate.title ||
      candidate.dataVisualType ||
      candidate.containsGrid ||
      candidate.containsTreeGrid ||
      candidate.containsTable ||
      candidate.containsSlicer ||
      candidate.containsTextBox ||
      candidate.isApplicationChrome
    ) {
      continue;
    }

    const sameRowCells = tableCells
      .filter((cell) => cell !== candidate && alignsWithRow(candidate, cell))
      .sort((first, second) => Number(first.x) - Number(second.x));
    const firstCell = sameRowCells[0];
    if (
      sameRowCells.length < 2 ||
      !firstCell ||
      Number(firstCell.x) - (Number(candidate.x) + Number(candidate.width)) >
        Math.max(32, Math.min(Number(candidate.height), Number(firstCell.height)) * 0.75)
    ) {
      continue;
    }

    const inferredHeader = {
      tag: candidate.tag || "div",
      role: "rowheader",
      sourceRole: candidate.role,
      text,
      textWithLineBreaks: candidate.textWithLineBreaks,
      evidenceSource: "textWithLineBreaks",
      associatedVisual: sameRowCells.map(visualIdentity).find(Boolean) || null,
      associatedVisualType: sameRowCells.some(
        (cell) => String(cell.visualType || "").toLowerCase() === "matrix",
      ) ? "Matrix" : "Table",
      neighboringTableCellCount: sameRowCells.length,
      x: candidate.x,
      y: candidate.y,
      width: candidate.width,
      height: candidate.height,
      isApplicationChrome: false,
    };

    if (!rowHeaders.some((header) => sameOccurrence(header, inferredHeader))) {
      rowHeaders.push(inferredHeader);
    }
  }

  return rowHeaders;
}
