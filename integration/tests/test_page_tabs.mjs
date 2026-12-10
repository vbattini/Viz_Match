import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanReportPageName,
  openPagesPaneIfNeeded,
  resolveScenarioPlanForPage,
  withReportPageFallback,
} from "../page_tabs.mjs";

test("treats a report without discoverable page tabs as one Report page", () => {
  assert.deepEqual(withReportPageFallback([]), [
    { index: 0, sourceIndex: -1, name: "Report", selector: null },
  ]);
});

test("preserves discovered report pages without adding a fallback", () => {
  const tabs = [{ index: 0, sourceIndex: 0, name: "Overview", selector: "[role=tab]" }];
  assert.equal(withReportPageFallback(tabs), tabs);
});

test("removes only a trailing Selected state from report page names", () => {
  assert.equal(cleanReportPageName("LTMO Selected"), "LTMO");
  assert.equal(cleanReportPageName("  LTMO   sElEcTeD  "), "LTMO");
  assert.equal(cleanReportPageName("Selected"), "Selected");
  assert.equal(cleanReportPageName("Selected Overview"), "Selected Overview");
  assert.equal(cleanReportPageName("LTMO Selected Summary"), "LTMO Selected Summary");
});

test("uses a read-only plan fallback when a report page has no generated scenario", () => {
  assert.deepEqual(
    resolveScenarioPlanForPage("Page 2", [{ page: "Page 1", steps: [{ action: "extract_dom" }] }], []),
    { steps: [], status: "missing" },
  );
});

test("matches selected report page names to their generated scenario", () => {
  const steps = [{ action: "extract_dom" }];
  assert.deepEqual(
    resolveScenarioPlanForPage(
      "Overview",
      [{ page: "Overview Selected", steps }],
      [],
    ),
    { steps, status: "matched" },
  );
});

test("does not read attributes when the Pages pane toggle is absent", async () => {
  const calls = [];
  const locator = {
    first() {
      return this;
    },
    async count() {
      return 0;
    },
    async getAttribute() {
      calls.push("getAttribute");
      throw new Error("Should not inspect a missing locator.");
    },
  };
  const page = {
    locator() {
      return locator;
    },
  };

  const opened = await openPagesPaneIfNeeded(page, async () => {
    calls.push("waitForVisibleTabs");
  });

  assert.equal(opened, false);
  assert.deepEqual(calls, []);
});

test("opens the Pages pane only when its visible toggle requests it", async () => {
  const calls = [];
  const locator = {
    first() {
      return this;
    },
    async count() {
      return 1;
    },
    async getAttribute(name) {
      return name === "aria-label" ? "Show Pages pane" : null;
    },
    async isVisible() {
      return true;
    },
    async click() {
      calls.push("click");
    },
  };
  const page = {
    locator() {
      return locator;
    },
  };

  const opened = await openPagesPaneIfNeeded(page, async () => {
    calls.push("waitForVisibleTabs");
  });

  assert.equal(opened, true);
  assert.deepEqual(calls, ["click", "waitForVisibleTabs"]);
});
