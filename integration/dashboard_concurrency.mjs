export function runDashboardsConcurrently(urls, processDashboard) {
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
    return results.map((result) => result.value);
  });
}
