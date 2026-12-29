import { createLogger } from "./logger.mjs";

const log = createLogger("dashboard-concurrency");

export function runDashboardsConcurrently(urls, processDashboard) {
  log.info("Starting concurrent dashboard capture", { dashboards: urls.length });
  return Promise.all(
    urls.map((url, dashboardIndex) =>
      Promise.resolve()
        .then(() => processDashboard(url, dashboardIndex))
        .then(
          (value) => ({ status: "fulfilled", value }),
          (reason) => ({ status: "rejected", reason, dashboardIndex }),
        ),
    ),
  ).then((results) => {
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length) {
      log.error("Concurrent dashboard capture failed", {
        dashboards: results.length,
        failures: failures.length,
      });
      const details = failures.map((failure) => {
        const detail = failure.reason instanceof Error
          ? failure.reason.message
          : String(failure.reason);
        return `Dashboard ${failure.dashboardIndex + 1}: ${detail}`;
      });
      const error = new Error(`Dashboard capture failed. ${details.join(" | ")}`);
      if (failures.length === 1 && Number.isInteger(failures[0].reason?.statusCode)) {
        error.statusCode = failures[0].reason.statusCode;
      }
      throw error;
    }
    log.info("Concurrent dashboard capture completed", {
      dashboards: results.length,
    });
    return results.map((result) => result.value);
  });
}
