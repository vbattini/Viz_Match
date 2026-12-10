import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { collectFilterDescriptors } from "../filter_capture.mjs";

test("captures named slicers and filter-pane cards without ARIA filter roles", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="filterPane">
        <button role="button" aria-label="Show/hide filter pane">
          Show/hide filter pane
        </button>
      </div>
      <div class="visualContainer">
        <div class="slicerContainer">
          <div class="slicerTitle">Facility Nbr Desc</div>
          <button class="slicer-dropdown-menu">All</button>
        </div>
      </div>
      <div class="filterPane">
        <div class="filterCard">
          <div class="filterCardHeader">Region</div>
          <div class="filterCardValue">North</div>
        </div>
        <div class="filterCard">
          <div class="filterCardHeader">Fiscal Year</div>
          <div class="filterCardValue">2026</div>
        </div>
      </div>
    `);

    const filters = await collectFilterDescriptors(page);

    assert.deepEqual(
      filters.map(({ filterName, selection, filterType }) => ({
        filterName,
        selection,
        filterType,
      })),
      [
        { filterName: "Facility Nbr Desc", selection: "All", filterType: "slicer" },
        { filterName: "Region", selection: "North", filterType: "filter-pane" },
        { filterName: "Fiscal Year", selection: "2026", filterType: "filter-pane" },
      ],
    );
  } finally {
    await browser.close();
  }
});

test("captures a slicer declared by its visual type without slicer classes", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div data-visual-type="slicer">
        <h2 role="heading">Facility Nbr Desc</h2>
        <div role="combobox">All</div>
      </div>
    `);

    const filters = await collectFilterDescriptors(page);

    assert.deepEqual(
      filters.map(({ filterName, selection, filterType }) => ({
        filterName,
        selection,
        filterType,
      })),
      [{ filterName: "Facility Nbr Desc", selection: "All", filterType: "slicer" }],
    );
  } finally {
    await browser.close();
  }
});

test("captures a named slicer combobox when visual metadata is absent", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <h2 role="heading">Facility Nbr Desc</h2>
        <div role="combobox" aria-label="Facility Nbr Desc">All</div>
      </div>
    `);

    const filters = await collectFilterDescriptors(page);

    assert.deepEqual(
      filters.map(({ filterName, selection, filterType }) => ({
        filterName,
        selection,
        filterType,
      })),
      [{ filterName: "Facility Nbr Desc", selection: "All", filterType: "slicer" }],
    );
  } finally {
    await browser.close();
  }
});

test("captures a grouped slicer when its control exposes underlying field names", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <h2 role="heading">Year, Period, Week</h2>
        <div role="combobox" aria-label="FISCAL_YEAR, FISCAL_PERIOD, FISCAL_WEEK">All</div>
      </div>
    `);

    const filters = await collectFilterDescriptors(page);

    assert.deepEqual(
      filters.map(({ filterName, selection, filterType }) => ({
        filterName,
        selection,
        filterType,
      })),
      [{ filterName: "Year, Period, Week", selection: "All", filterType: "slicer" }],
    );
  } finally {
    await browser.close();
  }
});

test("does not report a line chart axis range slider as a filter", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer" aria-label="Fill Rate by Fiscal Week">
        <h3 class="visualTitle">Fill Rate</h3>
        <div class="chart-lines"></div>
        <div class="axis-slicer">
          <div role="slider" aria-label="Fill Rate" aria-valuetext="0% to 100%"></div>
        </div>
      </div>
    `);

    assert.deepEqual(await collectFilterDescriptors(page), []);
  } finally {
    await browser.close();
  }
});

test("does not treat the report-wide reset command as a filter", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <button role="button"
        aria-label="Reset filters, slicers, and other data view changes you've made">
      </button>
    `);

    assert.deepEqual(await collectFilterDescriptors(page), []);
  } finally {
    await browser.close();
  }
});

test("does not report an open slicer dropdown popup as another slicer", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicer">
          <div class="slicerTitle">Relative Time</div>
          <button role="combobox" aria-expanded="true">Previous Period</button>
        </div>
      </div>
      <div class="slicer-dropdown-popup" role="listbox">
        <div role="option" aria-selected="true">Previous Period</div>
        <div role="option">Last 13 weeks</div>
      </div>
    `);

    const filters = await collectFilterDescriptors(page);

    assert.deepEqual(
      filters.map(({ filterName, selection }) => ({ filterName, selection })),
      [{ filterName: "Relative Time", selection: "Previous Period" }],
    );
  } finally {
    await browser.close();
  }
});
