import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { collectSlicerOptionScrolls } from "../slicer_scroll.mjs";

function slicerWithMoreOptionsMenuPage() {
  return `
    <div class="visualContainer">
      <button id="more-options" role="button" aria-label="More options"
        aria-expanded="false">More options</button>
      <div id="visual-menu" role="menu" style="display:none">
        <div role="menuitemcheckbox" aria-label="Search" aria-checked="false">Search</div>
      </div>
      <div class="slicer">
        <h3 class="slicerTitle">Facility Nbr Desc</h3>
        <button id="slicer-trigger" role="combobox" aria-haspopup="listbox"
          aria-expanded="false" aria-controls="slicer-options">All</button>
      </div>
    </div>
    <div id="slicer-options" role="listbox"
      style="display:none;height:60px;overflow-y:auto">
      <div role="checkbox" aria-checked="false" style="height:24px">1 - GRAND RAPIDS</div>
      <div role="checkbox" aria-checked="false" style="height:24px">2 - SIOUX FALLS</div>
      <div role="checkbox" aria-checked="false" style="height:24px">3 - FARGO</div>
      <div role="checkbox" aria-checked="false" style="height:24px">5 - MINOT</div>
      <div role="checkbox" aria-checked="false" style="height:24px">8 - ST. CLOUD</div>
    </div>
    <script>
      const moreOptions = document.querySelector("#more-options");
      const menu = document.querySelector("#visual-menu");
      const search = menu.querySelector('[aria-label="Search"]');
      moreOptions.addEventListener("click", () => {
        window.moreOptionsClickCount++;
        const opening = menu.style.display === "none";
        menu.style.display = opening ? "block" : "none";
        moreOptions.setAttribute("aria-expanded", String(opening));
      });
      window.moreOptionsClickCount = 0;
      window.searchToggleCount = 0;
      window.selectionChanges = 0;
      search.addEventListener("click", () => window.searchToggleCount++);
      const trigger = document.querySelector("#slicer-trigger");
      const options = document.querySelector("#slicer-options");
      trigger.addEventListener("click", () => {
        const opening = trigger.getAttribute("aria-expanded") !== "true";
        trigger.setAttribute("aria-expanded", String(opening));
        options.style.display = opening ? "block" : "none";
      });
      options.addEventListener("click", () => window.selectionChanges++);
    </script>
  `;
}

test("captures slicer options in both scroll directions without changing selections", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
    <style>input[type="radio"] { position: absolute; width: 0; height: 0; }</style>
    <div class="visualContainer">
      <div class="slicer">
        <h3 class="slicerTitle">Facility Nbr Desc</h3>
        <button id="slicer-trigger" role="combobox" aria-haspopup="listbox"
          aria-expanded="false" aria-controls="slicer-options">All</button>
      </div>
    </div>
    <div id="slicer-options" role="listbox"
      style="display:none; height:60px; overflow-y:auto; border:1px solid">
      <div role="checkbox" aria-checked="false" style="height:24px">1 - GRAND RAPIDS</div>
      <div role="checkbox" aria-checked="false" style="height:24px">2 - SIOUX FALLS</div>
      <div role="checkbox" aria-checked="false" style="height:24px">3 - FARGO</div>
      <div role="checkbox" aria-checked="false" style="height:24px">5 - MINOT</div>
      <div role="checkbox" aria-checked="false" style="height:24px">8 - ST. CLOUD</div>
    </div>
    <script>
      const trigger = document.querySelector("#slicer-trigger");
      const options = document.querySelector("#slicer-options");
      trigger.addEventListener("click", () => {
        const opening = options.style.display === "none";
        options.style.display = opening ? "block" : "none";
        trigger.setAttribute("aria-expanded", String(opening));
      });
      window.selectionChanges = 0;
      options.addEventListener("click", () => window.selectionChanges++);
    </script>
    `);

    const capture = await collectSlicerOptionScrolls(page);

    assert.equal(capture.complete, true);
    assert.equal(capture.slicerCount, 1);
    assert.equal(capture.slicers[0].name, "Facility Nbr Desc");
    assert.deepEqual(
      capture.slicers[0].options.map((option) => option.text),
      [
        "1 - GRAND RAPIDS",
        "2 - SIOUX FALLS",
        "3 - FARGO",
        "5 - MINOT",
        "8 - ST. CLOUD",
      ],
    );
    assert.ok(capture.slicers[0].scrollViews.some((view) => view.direction === "Scroll down"));
    assert.ok(capture.slicers[0].scrollViews.some((view) => view.direction === "Scroll up"));
    assert.equal(capture.slicers[0].closedAfterCapture, true);
    assert.equal(await page.locator("#slicer-options").isVisible(), false);
    assert.equal(await page.evaluate(() => window.selectionChanges), 0);
  } finally {
    await browser.close();
  }
});

test("captures options by scrolling without opening More options", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(slicerWithMoreOptionsMenuPage());

    const capture = await collectSlicerOptionScrolls(page);

    assert.equal(capture.complete, true, capture.slicers[0]?.error);
    assert.equal(await page.locator("#visual-menu").isVisible(), false);
    assert.equal(await page.evaluate(() => window.moreOptionsClickCount), 0);
    assert.equal(await page.evaluate(() => window.searchToggleCount), 0);
    assert.equal(await page.evaluate(() => window.selectionChanges), 0);

    await page.locator("#slicer-trigger").click();
    assert.equal(await page.locator("#slicer-trigger").getAttribute("aria-expanded"), "true");
  } finally {
    await browser.close();
  }
});

test("treats sub-pixel scroll-limit rounding as the end of a slicer list", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicer">
          <h3 class="slicerTitle">Facility Nbr Desc</h3>
          <button role="combobox" aria-haspopup="listbox" aria-expanded="false"
            aria-controls="slicer-options">All</button>
        </div>
      </div>
      <div id="slicer-options" role="listbox"
        style="display:none;height:60px;overflow-y:auto">
        <div role="checkbox" aria-checked="false" style="height:24px">Option 1</div>
        <div role="checkbox" aria-checked="false" style="height:24px">Option 2</div>
        <div role="checkbox" aria-checked="false" style="height:24px">Option 3</div>
        <div role="checkbox" aria-checked="false" style="height:24px">Option 4</div>
        <div role="checkbox" aria-checked="false" style="height:24px">Option 5</div>
      </div>
      <script>
        const trigger = document.querySelector("[role='combobox']");
        const options = document.querySelector("#slicer-options");
        trigger.addEventListener("click", () => {
          const opening = trigger.getAttribute("aria-expanded") !== "true";
          trigger.setAttribute("aria-expanded", String(opening));
          options.style.display = opening ? "block" : "none";
        });
        Object.defineProperty(options, "scrollHeight", {
          configurable: true,
          get() {
            return Math.max(this.clientHeight, this.children.length * 24) + 0.25;
          },
        });
      </script>
    `);

    const capture = await collectSlicerOptionScrolls(page);
    const downViews = capture.slicers[0].scrollViews.filter(
      (view) => view.direction === "Scroll down",
    );

    assert.equal(capture.complete, true, capture.slicers[0]?.error);
    assert.deepEqual(
      capture.slicers[0].options.map((option) => option.text),
      ["Option 1", "Option 2", "Option 3", "Option 4", "Option 5"],
    );
    assert.ok(downViews.length < 10, `Repeated ${downViews.length} scroll attempts.`);
  } finally {
    await browser.close();
  }
});

test("ignores chart axis zoom controls that only resemble slicers", async () => {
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

    const capture = await collectSlicerOptionScrolls(page);

    assert.equal(capture.slicerCount, 0);
  } finally {
    await browser.close();
  }
});

test("excludes the Show/hide filter pane control from slicer discovery", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer filterPane">
        <button role="button" aria-label="Show/hide filter pane">
          Show/hide filter pane
        </button>
      </div>
      <div class="visualContainer">
        <div class="slicer">
          <h3 class="slicerTitle">Customer Type</h3>
          <button role="combobox" aria-haspopup="listbox"
            aria-expanded="false">All</button>
        </div>
      </div>
    `);

    const capture = await collectSlicerOptionScrolls(page);

    assert.equal(capture.slicerCount, 1);
    assert.equal(capture.slicers[0].name, "Customer Type");
  } finally {
    await browser.close();
  }
});

test("discovers visible radio slicer options without requiring a dropdown", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicer">
          <h3 class="slicer-header-text">Division, Facility</h3>
          <button class="slicer-dropdown-menu" role="combobox"
            aria-haspopup="listbox" aria-expanded="false"
            aria-controls="division-options">All</button>
        </div>
      </div>
      <div id="division-options" role="listbox"
        style="display:none; height:60px; overflow-y:auto">
        <div role="option" aria-selected="false">Division A</div>
        <div role="option" aria-selected="false">Division B</div>
      </div>
      <div class="visualContainer">
        <div class="slicer">
          <h3 class="slicer-header-text">Time Selection</h3>
          <label><input type="radio" name="time" value="Fiscal Week" checked>Fiscal Week</label>
          <label><input type="radio" name="time" value="Fiscal Period">Fiscal Period</label>
        </div>
      </div>
      <script>
        const trigger = document.querySelector("[role=combobox]");
        const options = document.querySelector("#division-options");
        trigger.addEventListener("click", () => {
          const opening = trigger.getAttribute("aria-expanded") !== "true";
          trigger.setAttribute("aria-expanded", String(opening));
          options.style.display = opening ? "block" : "none";
        });
      </script>
    `);

    const capture = await collectSlicerOptionScrolls(page);

    assert.equal(capture.complete, true);
    assert.equal(capture.slicerCount, 2);
    const radioSlicer = capture.slicers.find((slicer) => slicer.name === "Time Selection");
    assert.equal(radioSlicer.selectionControl, "radio");
    assert.equal(radioSlicer.triggerFound, false);
    assert.deepEqual(
      radioSlicer.options.map(({ text, selected }) => ({ text, selected })),
      [
        { text: "Fiscal Week", selected: true },
        { text: "Fiscal Period", selected: false },
      ],
    );
  } finally {
    await browser.close();
  }
});

test("captures dropdown options when the open list has no scroll container", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicer">
          <h3 class="slicerTitle">Time Hierarchy</h3>
          <button role="combobox" aria-haspopup="listbox" aria-expanded="false"
            aria-controls="closed-options">All</button>
        </div>
      </div>
      <div id="time-options" class="dropdown-list" style="display:none">
        <div role="option" aria-selected="false">Fiscal Week</div>
        <div role="option" aria-selected="false">Fiscal Period</div>
      </div>
      <script>
        const trigger = document.querySelector("[role=combobox]");
        const options = document.querySelector("#time-options");
        trigger.addEventListener("click", () => {
          const opening = trigger.getAttribute("aria-expanded") !== "true";
          trigger.setAttribute("aria-expanded", String(opening));
          trigger.setAttribute("aria-controls", opening ? "time-options" : "closed-options");
          options.style.display = opening ? "block" : "none";
        });
      </script>
    `);

    const capture = await collectSlicerOptionScrolls(page);

    assert.equal(capture.complete, true);
    assert.equal(capture.slicers[0].selectionControl, "dropdown");
    assert.equal(capture.slicers[0].complete, true);
    assert.deepEqual(
      capture.slicers[0].options.map((option) => option.text),
      ["Fiscal Week", "Fiscal Period"],
    );
    assert.equal(await page.locator("#time-options").isVisible(), false);
  } finally {
    await browser.close();
  }
});

test("waits for options loaded by scrolling before declaring the inventory complete", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicer">
          <h3 class="slicerTitle">Dynamic Filter</h3>
          <button role="combobox" aria-haspopup="listbox" aria-expanded="false"
            aria-controls="dynamic-options">All</button>
        </div>
      </div>
      <div id="dynamic-options" class="slicer-dropdown-popup" role="listbox"
        style="display:none;height:60px;overflow-y:auto">
        <div role="option" style="display:block;height:30px">Option 1</div>
        <div role="option" style="display:block;height:30px">Option 2</div>
        <div role="option" style="display:block;height:30px">Option 3</div>
      </div>
      <script>
        const trigger = document.querySelector("[role=combobox]");
        const list = document.querySelector("#dynamic-options");
        trigger.addEventListener("click", () => {
          const opening = trigger.getAttribute("aria-expanded") !== "true";
          trigger.setAttribute("aria-expanded", String(opening));
          list.style.display = opening ? "block" : "none";
        });
        window.optionsLoaded = false;
        list.addEventListener("scroll", () => {
          if (list.scrollTop <= 0 || window.optionsLoaded) return;
          list.setAttribute("aria-busy", "true");
          setTimeout(() => {
            for (let index = 4; index <= 8; index += 1) {
              const option = document.createElement("div");
              option.setAttribute("role", "option");
              option.style.cssText = "display:block;height:30px";
              option.textContent = "Option " + index;
              list.appendChild(option);
            }
            window.optionsLoaded = true;
            list.removeAttribute("aria-busy");
          }, 120);
        });
      </script>
    `);

    const capture = await collectSlicerOptionScrolls(page);

    assert.equal(await page.evaluate(() => window.optionsLoaded), true);
    assert.equal(capture.complete, true, capture.slicers[0]?.error);
    assert.deepEqual(
      capture.slicers[0].options.map((option) => option.text),
      Array.from({ length: 8 }, (_, index) => `Option ${index + 1}`),
    );
    assert.ok(
      capture.slicers[0].scrollViews.some((view) =>
        view.options.some((option) => option.text === "Option 8"),
      ),
    );
  } finally {
    await browser.close();
  }
});

test("waits for delayed options to settle when opening a slicer", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicer">
          <h3 class="slicerTitle">Time Period</h3>
          <button role="combobox" aria-haspopup="listbox" aria-expanded="false"
            aria-controls="period-options">All</button>
        </div>
      </div>
      <div id="period-options" role="listbox"
        style="display:none;height:60px;overflow-y:auto">
        <div role="option" style="height:30px">Loading</div>
      </div>
      <script>
        const trigger = document.querySelector("[role=combobox]");
        const list = document.querySelector("#period-options");
        window.optionsLoaded = false;
        trigger.addEventListener("click", () => {
          const opening = trigger.getAttribute("aria-expanded") !== "true";
          trigger.setAttribute("aria-expanded", String(opening));
          list.style.display = opening ? "block" : "none";
          if (!opening) return;
          list.setAttribute("aria-busy", "true");
          setTimeout(() => {
            list.innerHTML = '<div role="option">Week 01</div>';
            list.removeAttribute("aria-busy");
            window.optionsLoaded = true;
          }, 2500);
        });
      </script>
    `);

    const capture = await collectSlicerOptionScrolls(page);

    assert.equal(await page.evaluate(() => window.optionsLoaded), true);
    assert.equal(capture.complete, true, capture.slicers[0]?.error);
    assert.deepEqual(
      capture.slicers[0].options.map((option) => option.text),
      ["Week 01"],
    );
  } finally {
    await browser.close();
  }
});

test("does not mistake table row-selection checkboxes for slicer options", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const tableRows = Array.from({ length: 20 }, () =>
      '<div role="checkbox" aria-label="Select Row" style="height:24px">Select Row</div>',
    ).join("");
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicer">
          <h3 class="slicerTitle">Facility Nbr Desc</h3>
          <button id="slicer-trigger" role="combobox" aria-haspopup="listbox"
            aria-expanded="false">All</button>
        </div>
      </div>
      <div class="visualContainer" aria-label="Detail table">
        <div class="table-scroll" style="height:60px;overflow-y:auto">
          ${tableRows}
        </div>
      </div>
      <script>
        const trigger = document.querySelector("#slicer-trigger");
        trigger.addEventListener("click", () => {
          trigger.setAttribute(
            "aria-expanded",
            String(trigger.getAttribute("aria-expanded") !== "true"),
          );
        });
      </script>
    `);

    const capture = await collectSlicerOptionScrolls(page);

    assert.equal(capture.complete, false);
    assert.equal(capture.slicers[0].complete, false);
    assert.match(
      capture.slicers[0].error,
      /No slicer-associated option list was found/,
    );
    assert.deepEqual(capture.slicers[0].options, []);
    assert.equal(capture.slicers[0].closedAfterCapture, true);
  } finally {
    await browser.close();
  }
});

test("closes a trusted-click dropdown when its overlay intercepts trigger clicks", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(500);
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicer">
          <h3 class="slicerTitle">Facility Nbr Desc</h3>
          <button class="slicer-dropdown-menu" role="combobox"
            aria-haspopup="listbox" aria-expanded="false">All</button>
        </div>
      </div>
      <div id="dropdown-backdrop" class="cdk-overlay-backdrop"></div>
      <div id="slicer-options" class="slicer-dropdown-popup" role="listbox"
        style="display:none;height:60px;overflow-y:auto;position:fixed;top:50px;left:0;z-index:11">
        <div role="option" style="height:24px">1 - GRAND RAPIDS</div>
        <div role="option" style="height:24px">2 - SIOUX FALLS</div>
        <div role="option" style="height:24px">3 - FARGO</div>
      </div>
      <style>
        #dropdown-backdrop {
          display: none;
          position: fixed;
          inset: 0;
          z-index: 10;
          background: transparent;
        }
      </style>
      <script>
        const trigger = document.querySelector(".slicer-dropdown-menu");
        const backdrop = document.querySelector("#dropdown-backdrop");
        const options = document.querySelector("#slicer-options");
        const closeDropdown = () => {
          trigger.setAttribute("aria-expanded", "false");
          options.style.display = "none";
          backdrop.style.display = "none";
          backdrop.classList.remove("cdk-overlay-backdrop-showing");
        };
        trigger.addEventListener("click", (event) => {
          if (!event.isTrusted) return;
          const opening = trigger.getAttribute("aria-expanded") !== "true";
          trigger.setAttribute("aria-expanded", String(opening));
          options.style.display = opening ? "block" : "none";
          backdrop.style.display = opening ? "block" : "none";
          backdrop.classList.toggle("cdk-overlay-backdrop-showing", opening);
        });
        backdrop.addEventListener("click", closeDropdown);
        document.addEventListener("keydown", (event) => {
          if (event.key === "Escape") {
            window.closeMethod = "escape";
            closeDropdown();
          }
        });
      </script>
    `);

    const capture = await collectSlicerOptionScrolls(page);

    assert.equal(capture.complete, true, capture.slicers[0]?.error);
    assert.deepEqual(
      capture.slicers[0].options.map((option) => option.text),
      ["1 - GRAND RAPIDS", "2 - SIOUX FALLS", "3 - FARGO"],
    );
    assert.equal(await page.locator(".slicer-dropdown-menu").getAttribute("aria-expanded"), "false");
    assert.equal(await page.locator("#dropdown-backdrop").isVisible(), false);
    assert.equal(await page.evaluate(() => window.closeMethod), "escape");
  } finally {
    await browser.close();
  }
});

test("uses one trusted click for a visible dropdown with a hidden clone", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(1_000);
    await page.setContent(`
      <div class="visualContainer">
        <div class="slicer">
          <h3 class="slicerTitle">Facility Nbr Desc</h3>
          <button id="visible-trigger" class="slicer-dropdown-menu" role="combobox"
            aria-haspopup="listbox" aria-expanded="false"
            aria-controls="slicer-options">All</button>
          <button class="slicer-dropdown-menu" role="combobox"
            aria-haspopup="listbox" aria-expanded="false"
            style="display:none">Hidden clone</button>
        </div>
      </div>
      <div id="slicer-options" class="slicer-dropdown-popup" role="listbox"
        style="display:none;height:60px;overflow-y:auto">
        <div role="option" style="height:24px">1 - GRAND RAPIDS</div>
        <div role="option" style="height:24px">2 - SIOUX FALLS</div>
        <div role="option" style="height:24px">3 - FARGO</div>
      </div>
      <script>
        const trigger = document.querySelector("#visible-trigger");
        const options = document.querySelector("#slicer-options");
        let openTimer;
        window.trustedClicks = 0;
        window.syntheticClicks = 0;
        trigger.addEventListener("click", (event) => {
          if (event.isTrusted) {
            window.trustedClicks += 1;
            openTimer = setTimeout(() => {
              trigger.setAttribute("aria-expanded", "true");
              options.style.display = "block";
            }, 75);
            return;
          }
          window.syntheticClicks += 1;
          clearTimeout(openTimer);
          trigger.setAttribute("aria-expanded", "false");
          options.style.display = "none";
        });
      </script>
    `);

    const capture = await collectSlicerOptionScrolls(page);

    assert.equal(capture.complete, true, capture.slicers[0]?.error);
    assert.equal(capture.slicers[0].openedByRun, true);
    assert.equal(capture.slicers[0].closedAfterCapture, true);
    assert.deepEqual(
      capture.slicers[0].options.map((option) => option.text),
      ["1 - GRAND RAPIDS", "2 - SIOUX FALLS", "3 - FARGO"],
    );
    assert.equal(await page.evaluate(() => window.trustedClicks), 1);
    assert.equal(await page.evaluate(() => window.syntheticClicks), 1);
  } finally {
    await browser.close();
  }
});
