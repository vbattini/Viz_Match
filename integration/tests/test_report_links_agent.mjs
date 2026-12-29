import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import {
  catchReportLinks,
  createGcpWorkspaceCandidates,
  createSnowflakeWorkspaceCandidates,
  getGcpReportName,
  navigateToHome,
} from "../report_links_agent.mjs";

const HOME_URL = "https://app.powerbi.com/home?ctid=test";
const TEST_TIMEOUT_MS = 2_000;

function workspaceFixture(name, workspaceId, reports = [], models = []) {
  return {
    name,
    workspaceId,
    url: `https://app.powerbi.com/groups/${workspaceId}/list`,
    reports: reports.map((report, index) => ({
      name: report.name,
      id: report.id || `report-${index + 1}`,
      title: report.title || `${report.name} — Power BI`,
      href: report.href || null,
    })),
    models: models.map((model, index) => ({
      name: model.name,
      id: model.id || `model-${index + 1}`,
    })),
  };
}

function homeHtml(workspaces, workspaceNavDelayMs = 0) {
  return `<!doctype html>
    <html><head><meta charset="utf-8"><title>Power BI Home</title></head><body>
      <button role="menuitem" aria-label="Workspaces" id="workspaces"
        style="${workspaceNavDelayMs ? "display:none" : ""}">Workspaces</button>
      <section id="workspace-panel" hidden>
        <h1>Workspaces</h1>
        <input type="text" role="textbox" aria-label="Workspace search">
        <div role="group" aria-label="All" id="workspace-results"></div>
      </section>
      <script>
        const workspaces = ${JSON.stringify(workspaces)};
        const panel = document.querySelector("#workspace-panel");
        const search = panel.querySelector("input");
        const results = panel.querySelector("#workspace-results");
        function renderWorkspaces() {
          results.replaceChildren();
          const query = search.value.toLowerCase();
          workspaces.filter((workspace) => workspace.name.toLowerCase().includes(query))
            .forEach((workspace) => {
              const button = document.createElement("button");
              button.textContent = workspace.name;
              button.addEventListener("click", () => { location.href = workspace.url; });
              results.append(button);
            });
        }
        document.querySelector("#workspaces").addEventListener("click", () => {
          panel.hidden = false;
          renderWorkspaces();
        });
        search.addEventListener("input", renderWorkspaces);
        if (${workspaceNavDelayMs}) {
          setTimeout(() => {
            document.querySelector("#workspaces").style.display = "";
          }, ${workspaceNavDelayMs});
        }
      </script>
    </body></html>`;
}

function workspaceHtml(
  workspace,
  reportSearchEnableDelayMs = 0,
  reportSearchRemainsDisabled = false,
) {
  const enableAfterDelayMs = reportSearchRemainsDisabled ? 0 : reportSearchEnableDelayMs;
  const searchStartsDisabled = reportSearchRemainsDisabled || Boolean(enableAfterDelayMs);
  const rows = [
    ...workspace.reports.map((report) => ({
      type: "Report",
      name: report.name,
      href: report.href || `/groups/${workspace.workspaceId}/reports/${report.id}?experience=power-bi`,
    })),
    ...workspace.models.map((model) => ({
      type: "Semantic model",
      name: model.name,
      href: `/groups/${workspace.workspaceId}/datasets/${model.id}/details`,
    })),
  ];
  return `<!doctype html>
    <html><head><meta charset="utf-8"><title>${workspace.name} - Workspace — Power BI</title></head><body>
      <button role="menuitem" aria-label="Home" id="home">Home</button>
      <input type="text" role="textbox" aria-label="Results update as you type."
        ${searchStartsDisabled ? "disabled" : ""}>
      <table><tbody>
        ${rows.map((row) => `
          <tr role="row" data-name="${row.name}">
            <td>${row.type}</td><td><a href="${row.href}">${row.name}</a></td>
          </tr>`).join("")}
      </tbody></table>
      <script>
        document.querySelector("#home").addEventListener("click", () => {
          location.href = "${HOME_URL}";
        });
        const search = document.querySelector("input");
        search.addEventListener("input", (event) => {
          const query = event.target.value.toLowerCase();
          document.querySelectorAll("tr").forEach((row) => {
            row.hidden = !row.dataset.name.toLowerCase().includes(query);
          });
        });
        if (${enableAfterDelayMs}) {
          setTimeout(() => { search.disabled = false; }, ${enableAfterDelayMs});
        }
      </script>
    </body></html>`;
}

function reportHtml(report) {
  return `<!doctype html>
    <html><head><meta charset="utf-8"><title>${report.title}</title></head><body>
      <button role="menuitem" aria-label="Home" id="home">Home</button>
      <div class="visualContainer" style="width: 500px; height: 300px">
        <h1>${report.name}</h1>
      </div>
      <script>
        document.querySelector("#home").addEventListener("click", () => {
          location.href = "${HOME_URL}";
        });
      </script>
    </body></html>`;
}

async function createMockPowerBiBrowser(workspaces, options = {}) {
  const browser = await chromium.launch({ headless: true });
  const createContext = async () => {
    const context = await browser.newContext();
    await context.route("https://app.powerbi.com/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/home") {
        await route.fulfill({
          contentType: "text/html",
          body: homeHtml(workspaces, options.workspaceNavDelayMs || 0),
        });
        return;
      }

      const workspace = workspaces.find((candidate) =>
        candidate.workspaceId === url.pathname.match(/^\/groups\/([^/]+)/)?.[1],
      );
      if (!workspace) {
        await route.fulfill({ status: 404, body: "Workspace not found" });
        return;
      }
      if (/\/list\/?$/.test(url.pathname)) {
        await route.fulfill({
          contentType: "text/html",
          body: workspaceHtml(
            workspace,
            options.reportSearchEnableDelayMs || 0,
            options.reportSearchRemainsDisabled === true,
          ),
        });
        return;
      }
      const reportId = url.pathname.match(/\/reports\/([^/]+)/)?.[1];
      const report = workspace.reports.find((candidate) => candidate.id === reportId);
      if (report) {
        await route.fulfill({ contentType: "text/html", body: reportHtml(report) });
        return;
      }
      await route.fulfill({ status: 404, body: "Report not found" });
    });
    return context;
  };
  return { browser, createContext };
}

function defaultWorkspaces() {
  return [
    workspaceFixture(
      "Supply Chain Dashboards",
      "source-workspace",
      [{ name: "LTMO", id: "source-report" }],
      [{ name: "Inventory Insights", id: "source-model" }],
    ),
    workspaceFixture(
      "Tredence Supply Chain Dashboards",
      "gcp-workspace",
      [{ name: "LTMO GCP", id: "gcp-report" }],
      [{ name: "Inventory Insights", id: "gcp-model" }],
    ),
  ];
}

test("adds the spaced GCP suffix once and checks both workspace-name candidates", () => {
  assert.equal(getGcpReportName("LTMO"), "LTMO GCP");
  assert.equal(getGcpReportName("LTMO GCP"), "LTMO GCP");
  assert.deepEqual(
    createGcpWorkspaceCandidates("Supply Chain Dashboards"),
    ["Supply Chain Dashboards", "Tredence Supply Chain Dashboards"],
  );
  assert.deepEqual(
    createGcpWorkspaceCandidates("Tredence Supply Chain Dashboards"),
    ["Tredence Supply Chain Dashboards"],
  );
  assert.deepEqual(
    createSnowflakeWorkspaceCandidates("Tredence Supply Chain Dashboards [DEV]"),
    ["Supply Chain Dashboards"],
  );
  assert.deepEqual(
    createSnowflakeWorkspaceCandidates("Supply Chain Dashboards"),
    ["Supply Chain Dashboards"],
  );
});

test("discovers both visible report links concurrently and verifies final URLs", async () => {
  const { browser, createContext } = await createMockPowerBiBrowser(defaultWorkspaces());
  let activeContexts = 0;
  let maximumActiveContexts = 0;
  const concurrentContextFactory = async () => {
    const context = await createContext();
    activeContexts += 1;
    maximumActiveContexts = Math.max(maximumActiveContexts, activeContexts);
    context.once("close", () => { activeContexts -= 1; });
    return context;
  };

  try {
    const result = await catchReportLinks({
      createContext: concurrentContextFactory,
      workspaceName: "Supply Chain Dashboards",
      semanticModelName: "Inventory Insights",
      reportName: "LTMO",
      homeUrl: HOME_URL,
      timeoutMs: TEST_TIMEOUT_MS,
      reportSettleMs: 1,
      renderWaiter: async () => ({ ready: true }),
    });

    assert.equal(result.status, "PASS");
    assert.equal(result.source.verified, true);
    assert.equal(result.source.workspace_id, "source-workspace");
    assert.equal(result.source.semantic_model_id, null);
    assert.equal(result.source.report_id, "source-report");
    assert.equal(result.source.report_title, "LTMO — Power BI");
    assert.equal(result.source.report_url, result.source_report_url);
    assert.equal(result.source.report_href, "/groups/source-workspace/reports/source-report?experience=power-bi");
    assert.equal(result.target.verified, true);
    assert.equal(result.target.workspace_name, "Tredence Supply Chain Dashboards");
    assert.equal(result.target.report_name, "LTMO GCP");
    assert.equal(result.target.report_id, "gcp-report");
    assert.equal(result.target.report_url, result.target_report_url);
    assert.equal(maximumActiveContexts, 2);
  } finally {
    await browser.close();
  }
});

test("discovers report links sequentially when sharing a browser profile", async () => {
  const { browser, createContext } = await createMockPowerBiBrowser(defaultWorkspaces());
  let activeContexts = 0;
  let maximumActiveContexts = 0;
  const sequentialContextFactory = async () => {
    const context = await createContext();
    activeContexts += 1;
    maximumActiveContexts = Math.max(maximumActiveContexts, activeContexts);
    context.once("close", () => { activeContexts -= 1; });
    return context;
  };

  try {
    const result = await catchReportLinks({
      createContext: sequentialContextFactory,
      workspaceName: "Supply Chain Dashboards",
      semanticModelName: "Inventory Insights",
      reportName: "LTMO",
      homeUrl: HOME_URL,
      timeoutMs: TEST_TIMEOUT_MS,
      reportSettleMs: 1,
      renderWaiter: async () => ({ ready: true }),
      sequential: true,
    });

    assert.equal(result.status, "PASS");
    assert.equal(maximumActiveContexts, 1);
  } finally {
    await browser.close();
  }
});

test("uses workspace and report names for lookup; semantic model is metadata only", async () => {
  const workspaces = [
    workspaceFixture(
      "Supply Chain Dashboards",
      "source-workspace",
      [{ name: "Active Items", id: "source-report" }],
    ),
    workspaceFixture(
      "Tredence Supply Chain Dashboards",
      "gcp-workspace",
      [{ name: "Active Items GCP", id: "gcp-report" }],
    ),
  ];
  const { browser, createContext } = await createMockPowerBiBrowser(workspaces);
  try {
    const result = await catchReportLinks({
      createContext,
      workspaceName: "Supply Chain Dashboards",
      semanticModelName: "Wholesale Data Model",
      reportName: "Active Items",
      homeUrl: HOME_URL,
      timeoutMs: TEST_TIMEOUT_MS,
      reportSettleMs: 1,
      renderWaiter: async () => ({ ready: true }),
    });

    assert.equal(result.status, "PASS");
    assert.equal(result.source.report_name, "Active Items");
    assert.equal(result.source.semantic_model_name, "Wholesale Data Model");
    assert.equal(result.source.semantic_model_id, null);
    assert.equal(result.target.report_name, "Active Items GCP");
    assert.equal(result.target.semantic_model_name, "Wholesale Data Model");
    assert.equal(result.target.semantic_model_id, null);
  } finally {
    await browser.close();
  }
});

test("waits for a disabled report search field to become enabled", async () => {
  const { browser, createContext } = await createMockPowerBiBrowser(
    defaultWorkspaces(),
    { reportSearchEnableDelayMs: 150 },
  );
  try {
    const result = await catchReportLinks({
      createContext,
      workspaceName: "Tredence Supply Chain Dashboards",
      semanticModelName: "Inventory Insights",
      reportName: "LTMO",
      homeUrl: HOME_URL,
      timeoutMs: TEST_TIMEOUT_MS,
      reportSettleMs: 1,
      renderWaiter: async () => ({ ready: true }),
    });

    assert.equal(result.status, "PASS");
    assert.equal(result.source.verified, true);
    assert.equal(result.target.verified, true);
  } finally {
    await browser.close();
  }
});

test("discovers visible report links when the report search field stays disabled", async () => {
  const { browser, createContext } = await createMockPowerBiBrowser(
    defaultWorkspaces(),
    { reportSearchRemainsDisabled: true },
  );
  try {
    const result = await catchReportLinks({
      createContext,
      workspaceName: "Tredence Supply Chain Dashboards",
      semanticModelName: "Inventory Insights",
      reportName: "LTMO",
      homeUrl: HOME_URL,
      timeoutMs: TEST_TIMEOUT_MS,
      reportSettleMs: 1,
      renderWaiter: async () => ({ ready: true }),
    });

    assert.equal(result.status, "PASS", JSON.stringify(result.errors));
    assert.equal(result.source.verified, true);
    assert.equal(result.target.verified, true);
  } finally {
    await browser.close();
  }
});

test("does not claim a report is absent when search is disabled and it is not visible", async () => {
  const workspaces = [
    workspaceFixture(
      "Supply Chain Dashboards",
      "source-workspace",
      [{ name: "Active Items", id: "source-report" }],
    ),
    workspaceFixture(
      "Tredence Supply Chain Dashboards",
      "gcp-workspace",
      [{ name: "Other GCP Report", id: "other-gcp-report" }],
    ),
  ];
  const { browser, createContext } = await createMockPowerBiBrowser(
    workspaces,
    { reportSearchRemainsDisabled: true },
  );
  try {
    const result = await catchReportLinks({
      createContext,
      workspaceName: "Tredence Supply Chain Dashboards",
      semanticModelName: "Inventory Insights",
      reportName: "Active Items",
      homeUrl: HOME_URL,
      timeoutMs: TEST_TIMEOUT_MS,
      reportSettleMs: 1,
      renderWaiter: async () => ({ ready: true }),
    });

    assert.equal(result.status, "UNABLE TO VERIFY");
    assert.equal(result.source.verified, true);
    assert.equal(result.target.status, "UNABLE TO VERIFY");
    assert.match(result.target.error, /report search field was unavailable or remained disabled/);
  } finally {
    await browser.close();
  }
});

test("derives the Snowflake workspace from a Tredence GCP workspace input", async () => {
  const workspaces = [
    workspaceFixture(
      "Supply Chain Dashboards",
      "source-workspace",
      [{ name: "Active Items", id: "source-report" }],
    ),
    workspaceFixture(
      "Tredence Supply Chain Dashboards [DEV]",
      "gcp-dev-workspace",
      [{ name: "Active Items GCP", id: "gcp-report" }],
    ),
  ];
  const { browser, createContext } = await createMockPowerBiBrowser(workspaces);
  try {
    const result = await catchReportLinks({
      createContext,
      workspaceName: "Tredence Supply Chain Dashboards [DEV]",
      semanticModelName: "Inventory Insights",
      reportName: "Active Items",
      homeUrl: HOME_URL,
      timeoutMs: TEST_TIMEOUT_MS,
      reportSettleMs: 1,
      renderWaiter: async () => ({ ready: true }),
    });

    assert.equal(result.status, "PASS");
    assert.equal(result.source.workspace_name, "Supply Chain Dashboards");
    assert.equal(result.source.workspace_id, "source-workspace");
    assert.equal(result.target.workspace_name, "Tredence Supply Chain Dashboards [DEV]");
    assert.equal(result.target.workspace_id, "gcp-dev-workspace");
  } finally {
    await browser.close();
  }
});

test("matches a unique GCP workspace with a recognized environment suffix", async () => {
  const workspaces = [
    workspaceFixture(
      "Supply Chain Dashboards",
      "source-workspace",
      [{ name: "Active Items", id: "source-report" }],
    ),
    workspaceFixture(
      "Tredence Supply Chain Dashboards [DEV]",
      "gcp-dev-workspace",
      [{ name: "Active Items GCP", id: "gcp-report" }],
    ),
  ];
  const { browser, createContext } = await createMockPowerBiBrowser(workspaces);
  try {
    const result = await catchReportLinks({
      createContext,
      workspaceName: "Supply Chain Dashboards",
      semanticModelName: "Inventory Insights",
      reportName: "Active Items",
      homeUrl: HOME_URL,
      timeoutMs: TEST_TIMEOUT_MS,
      reportSettleMs: 1,
      renderWaiter: async () => ({ ready: true }),
    });

    assert.equal(result.status, "PASS");
    assert.equal(result.target.workspace_name, "Tredence Supply Chain Dashboards [DEV]");
    assert.equal(result.target.workspace_id, "gcp-dev-workspace");
    assert.equal(result.target.report_id, "gcp-report");
  } finally {
    await browser.close();
  }
});

test("prefers an exact GCP workspace name over its environment-suffixed variant", async () => {
  const workspaces = [
    workspaceFixture(
      "Supply Chain Dashboards",
      "source-workspace",
      [{ name: "Active Items", id: "source-report" }],
    ),
    workspaceFixture(
      "Tredence Supply Chain Dashboards",
      "gcp-workspace",
      [{ name: "Active Items GCP", id: "gcp-report" }],
    ),
    workspaceFixture(
      "Tredence Supply Chain Dashboards [DEV]",
      "gcp-dev-workspace",
      [{ name: "Active Items GCP", id: "gcp-dev-report" }],
    ),
  ];
  const { browser, createContext } = await createMockPowerBiBrowser(workspaces);
  try {
    const result = await catchReportLinks({
      createContext,
      workspaceName: "Supply Chain Dashboards",
      semanticModelName: "Inventory Insights",
      reportName: "Active Items",
      homeUrl: HOME_URL,
      timeoutMs: TEST_TIMEOUT_MS,
      reportSettleMs: 1,
      renderWaiter: async () => ({ ready: true }),
    });

    assert.equal(result.status, "PASS");
    assert.equal(result.target.workspace_name, "Tredence Supply Chain Dashboards");
    assert.equal(result.target.workspace_id, "gcp-workspace");
    assert.equal(result.target.report_id, "gcp-report");
  } finally {
    await browser.close();
  }
});

test("waits for delayed Power BI Home navigation before reporting unavailable", async () => {
  const { browser, createContext } = await createMockPowerBiBrowser(
    defaultWorkspaces(),
    { workspaceNavDelayMs: 300 },
  );
  try {
    const result = await catchReportLinks({
      createContext,
      workspaceName: "Supply Chain Dashboards",
      semanticModelName: "Inventory Insights",
      reportName: "LTMO",
      homeUrl: HOME_URL,
      timeoutMs: TEST_TIMEOUT_MS,
      reportSettleMs: 1,
      renderWaiter: async () => ({ ready: true }),
    });

    assert.equal(result.status, "PASS");
    assert.equal(result.source.verified, true);
    assert.equal(result.target.verified, true);
  } finally {
    await browser.close();
  }
});

test("waits for interactive Microsoft sign-in and confirms the Workspaces shell", async () => {
  const startedAt = Date.now();
  let currentUrl = "https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize";
  let authenticated = false;
  const page = {
    url: () => currentUrl,
    getByRole(role, { name }) {
      return {
        first() {
          return this;
        },
        async isVisible() {
          return role === "menuitem" && name === "Workspaces" &&
            currentUrl.startsWith("https://app.powerbi.com/home");
        },
      };
    },
    async waitForTimeout(timeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(timeoutMs, 20)));
      if (Date.now() - startedAt >= 40) currentUrl = HOME_URL;
    },
  };

  await navigateToHome(
    page,
    HOME_URL,
    TEST_TIMEOUT_MS,
    1_000,
    () => { authenticated = true; },
  );

  assert.equal(authenticated, true);
});

test("passes the interactive authentication timeout through environment discovery", async () => {
  const result = await catchReportLinks({
    createContext: async () => ({
      async newPage() {
        return {
          setDefaultTimeout() {},
          setDefaultNavigationTimeout() {},
          async goto() {},
          url: () => "https://login.microsoftonline.com/tenant/authorize",
          getByRole() {
            return {
              first() {
                return this;
              },
              async isVisible() {
                return false;
              },
            };
          },
          async waitForTimeout() {},
        };
      },
      async close() {},
    }),
    workspaceName: "Supply Chain Inventory Management",
    reportName: "LTMO",
    homeUrl: HOME_URL,
    timeoutMs: 1,
    interactiveAuthTimeoutMs: 1,
  });

  assert.equal(result.status, "UNABLE TO VERIFY");
  assert.match(result.errors.join(" "), /Complete Microsoft sign-in/);
  assert.doesNotMatch(
    result.errors.join(" "),
    /interactiveAuthTimeoutMs is not defined/,
  );
});

test("reports tenant account rejection immediately instead of waiting for auth timeout", async () => {
  let waitCalls = 0;
  const page = {
    url: () => "https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize",
    getByRole() {
      return {
        first() {
          return this;
        },
        async isVisible() {
          return false;
        },
      };
    },
    getByText() {
      return {
        first() {
          return this;
        },
        async isVisible() {
          return true;
        },
      };
    },
    async waitForTimeout() {
      waitCalls += 1;
    },
  };

  await assert.rejects(
    navigateToHome(page, HOME_URL, 300_000, 300_000),
    /Microsoft rejected the selected account because it is not a member of this Power BI tenant/,
  );
  assert.equal(waitCalls, 0);
});

test("returns authenticated-state setup failures without report URLs", async () => {
  const result = await catchReportLinks({
    createContext: async () => {
      throw new Error("The configured POWERBI_STORAGE_STATE file was not found.");
    },
    workspaceName: "Supply Chain Dashboards",
    semanticModelName: "Inventory Insights",
    reportName: "LTMO",
    homeUrl: HOME_URL,
  });

  assert.equal(result.status, "UNABLE TO VERIFY");
  assert.equal(result.source_report_url, null);
  assert.equal(result.target_report_url, null);
  assert.match(result.errors.join(" "), /POWERBI_STORAGE_STATE file was not found/);
});

test("ignores an exact semantic-model link when the report has the same name", async () => {
  const workspaces = [
    workspaceFixture(
      "Supply Chain Dashboards",
      "source-workspace",
      [{ name: "Inventory Insights", id: "source-report" }],
      [{ name: "Inventory Insights", id: "source-model" }],
    ),
    workspaceFixture(
      "Tredence Supply Chain Dashboards",
      "gcp-workspace",
      [{ name: "Inventory Insights GCP", id: "gcp-report" }],
      [{ name: "Inventory Insights", id: "gcp-model" }],
    ),
  ];
  const { browser, createContext } = await createMockPowerBiBrowser(workspaces);
  try {
    const result = await catchReportLinks({
      createContext,
      workspaceName: "Supply Chain Dashboards",
      semanticModelName: "Inventory Insights",
      reportName: "Inventory Insights",
      homeUrl: HOME_URL,
      timeoutMs: TEST_TIMEOUT_MS,
      reportSettleMs: 1,
      renderWaiter: async () => ({ ready: true }),
    });

    assert.equal(result.status, "PASS");
    assert.equal(result.source.report_id, "source-report");
    assert.equal(result.target.report_id, "gcp-report");
  } finally {
    await browser.close();
  }
});

test("does not return either comparison URL when one report is missing", async () => {
  const workspaces = defaultWorkspaces();
  workspaces[1].reports = [];
  const { browser, createContext } = await createMockPowerBiBrowser(workspaces);
  try {
    const result = await catchReportLinks({
      createContext,
      workspaceName: "Supply Chain Dashboards",
      semanticModelName: "Inventory Insights",
      reportName: "LTMO",
      homeUrl: HOME_URL,
      timeoutMs: TEST_TIMEOUT_MS,
      reportSettleMs: 1,
      renderWaiter: async () => ({ ready: true }),
    });

    assert.equal(result.status, "FAIL");
    assert.equal(result.source.verified, true);
    assert.equal(result.target.status, "FAIL");
    assert.match(result.target.error, /LTMO GCP.*not found/);
    assert.equal(result.source_report_url, null);
    assert.equal(result.target_report_url, null);
  } finally {
    await browser.close();
  }
});

test("rejects duplicate exact report links instead of guessing", async () => {
  const workspaces = defaultWorkspaces();
  workspaces[0].reports.push({ name: "LTMO", id: "duplicate-source-report", title: "LTMO — Power BI" });
  const { browser, createContext } = await createMockPowerBiBrowser(workspaces);
  try {
    const result = await catchReportLinks({
      createContext,
      workspaceName: "Supply Chain Dashboards",
      semanticModelName: "Inventory Insights",
      reportName: "LTMO",
      homeUrl: HOME_URL,
      timeoutMs: TEST_TIMEOUT_MS,
      reportSettleMs: 1,
      renderWaiter: async () => ({ ready: true }),
    });

    assert.equal(result.status, "UNABLE TO VERIFY");
    assert.equal(result.source.status, "UNABLE TO VERIFY");
    assert.match(result.source.error, /Multiple exact reports named 'LTMO'/);
    assert.equal(result.source_report_url, null);
    assert.equal(result.target_report_url, null);
  } finally {
    await browser.close();
  }
});

test("marks a visible report with an invalid href as unverified", async () => {
  const workspaces = defaultWorkspaces();
  workspaces[0].reports[0].href = "javascript:void(0)";
  const { browser, createContext } = await createMockPowerBiBrowser(workspaces);
  try {
    const result = await catchReportLinks({
      createContext,
      workspaceName: "Supply Chain Dashboards",
      semanticModelName: "Inventory Insights",
      reportName: "LTMO",
      homeUrl: HOME_URL,
      timeoutMs: TEST_TIMEOUT_MS,
      reportSettleMs: 1,
      renderWaiter: async () => ({ ready: true }),
    });

    assert.equal(result.status, "UNABLE TO VERIFY");
    assert.equal(result.source.status, "UNABLE TO VERIFY");
    assert.match(result.source.error, /invalid.*href/);
    assert.equal(result.source_report_url, null);
    assert.equal(result.target_report_url, null);
  } finally {
    await browser.close();
  }
});

test("fails if the clicked report title does not match the requested report", async () => {
  const workspaces = defaultWorkspaces();
  workspaces[0].reports[0].title = "Different Report — Power BI";
  const { browser, createContext } = await createMockPowerBiBrowser(workspaces);
  try {
    const result = await catchReportLinks({
      createContext,
      workspaceName: "Supply Chain Dashboards",
      semanticModelName: "Inventory Insights",
      reportName: "LTMO",
      homeUrl: HOME_URL,
      timeoutMs: TEST_TIMEOUT_MS,
      reportSettleMs: 1,
      renderWaiter: async () => ({ ready: true }),
    });

    assert.equal(result.status, "FAIL");
    assert.equal(result.source.verified, false);
    assert.match(result.source.error, /did not verify 'LTMO'/);
    assert.equal(result.source_report_url, null);
    assert.equal(result.target_report_url, null);
  } finally {
    await browser.close();
  }
});

test("discovers reports without semantic-model metadata", async () => {
  const { browser, createContext } = await createMockPowerBiBrowser(defaultWorkspaces());
  try {
    const result = await catchReportLinks({
      createContext,
      workspaceName: "Supply Chain Dashboards",
      reportName: "LTMO",
      homeUrl: HOME_URL,
      timeoutMs: TEST_TIMEOUT_MS,
      reportSettleMs: 1,
      renderWaiter: async () => ({ ready: true }),
    });

    assert.equal(result.status, "PASS");
    assert.equal(result.source.semantic_model_name, "");
    assert.equal(result.target.semantic_model_name, "");
    assert.ok(result.source_report_url);
    assert.ok(result.target_report_url);
  } finally {
    await browser.close();
  }
});
