import assert from "node:assert/strict";
import test from "node:test";
import { activateReportTab } from "../tab_navigation.mjs";

test("retries a blocked page-tab click and confirms selection", async () => {
  let selected = false;
  const clickOptions = [];
  const locator = {
    async getAttribute(name) {
      assert.equal(name, "aria-selected");
      return selected ? "true" : "false";
    },
    nth(index) {
      assert.equal(index, 1);
      return this;
    },
    async click(options) {
      clickOptions.push(options);
      if (options.force) {
        selected = true;
        return;
      }
      throw new Error("pointer click timed out");
    },
  };
  const page = {
    locator(selector) {
      assert.equal(selector, '[role="tab"],[data-page-name]');
      return locator;
    },
    async waitForFunction(_predicate, argument, options) {
      assert.equal(argument.sourceIndex, 1);
      assert.equal(argument.selector, '[role="tab"],[data-page-name]');
      assert.equal(options.timeout, 10_000);
      assert.equal(selected, true);
    },
  };

  await activateReportTab(page, {
    name: "Year Over Year",
    selector: '[role="tab"],[data-page-name]',
    sourceIndex: 1,
  });

  assert.deepEqual(clickOptions, [
    { timeout: 10_000 },
    { timeout: 5_000, force: true },
  ]);
});

test("surfaces tab activation failure instead of continuing on the wrong page", async () => {
  const locator = {
    async getAttribute() {
      return "false";
    },
    nth() {
      return this;
    },
    async click(options) {
      if (options.force) throw new Error("forced click failed");
      throw new Error("pointer click failed");
    },
  };
  const page = {
    locator() {
      return locator;
    },
  };

  await assert.rejects(
    activateReportTab(page, {
      name: "Year Over Year",
      selector: '[role="tab"],[data-page-name]',
      sourceIndex: 1,
    }),
    /Could not activate report tab 'Year Over Year'.*forced click failed/,
  );
});
