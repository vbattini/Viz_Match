import assert from "node:assert/strict";
import test from "node:test";
import { runDashboardsConcurrently } from "../dashboard_concurrency.mjs";

test("processes both dashboards concurrently and preserves input order", async () => {
  let activeWorkers = 0;
  let maximumActiveWorkers = 0;
  const reports = await runDashboardsConcurrently(
    ["base-report", "compare-report"],
    async (url, dashboardIndex) => {
      activeWorkers += 1;
      maximumActiveWorkers = Math.max(maximumActiveWorkers, activeWorkers);
      await new Promise((resolve) => setTimeout(resolve, 30));
      activeWorkers -= 1;
      return { url, dashboardIndex };
    },
  );

  assert.equal(maximumActiveWorkers, 2);
  assert.deepEqual(reports, [
    { url: "base-report", dashboardIndex: 0 },
    { url: "compare-report", dashboardIndex: 1 },
  ]);
});

test("waits for the other dashboard before reporting a failure", async () => {
  let otherDashboardFinished = false;
  const run = runDashboardsConcurrently(
    ["base-report", "compare-report"],
    async (_url, dashboardIndex) => {
      if (dashboardIndex === 0) throw new Error("Report navigation returned HTTP 503.");
      await new Promise((resolve) => setTimeout(resolve, 25));
      otherDashboardFinished = true;
      return "captured";
    },
  );

  await assert.rejects(run, /Dashboard 1: Report navigation returned HTTP 503/);
  assert.equal(otherDashboardFinished, true);
});
