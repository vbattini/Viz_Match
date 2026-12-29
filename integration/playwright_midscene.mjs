import process from "node:process";
import { chromium } from "playwright";
import { PlaywrightAgent } from "@midscene/web";
import { createLogger } from "./logger.mjs";

const log = createLogger("midscene-cli");

// stdout is reserved for the final JSON result, so route INFO diagnostics to stderr.
function logDiagnostic(...args) {
  const stdoutLog = console.log;
  console.log = console.error;
  try {
    log.info(...args);
  } finally {
    console.log = stdoutLog;
  }
}

function sanitizedPageLocation(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return `${url.hostname}${url.pathname}`;
  } catch {
    return "unknown page";
  }
}

function usage() {
  console.error(
    "Usage: node integration\\playwright_midscene.mjs <PowerBI URL> [--storage-state path] [--headed] [--task text]",
  );
  process.exitCode = 2;
}

function parseArgs(argv) {
  const [url, ...rest] = argv;
  if (!url || url.startsWith("--")) {
    usage();
    return null;
  }

  const options = {
    url,
    headed: false,
    storageState: process.env.POWERBI_STORAGE_STATE,
    task:
      process.env.MIDSCENE_TASK ||
      "Describe the visible Power BI report page and list its visual titles.",
  };

  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (argument === "--headed") {
      options.headed = true;
    } else if (argument === "--storage-state") {
      options.storageState = rest[++index];
    } else if (argument === "--task") {
      options.task = rest[++index];
    } else {
      log.warn("Unknown CLI argument", { argument });
      usage();
      return null;
    }
  }

  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options) return;

  logDiagnostic("Starting Midscene Power BI run", {
    location: sanitizedPageLocation(options.url),
    headed: options.headed,
    hasStorageState: Boolean(options.storageState),
  });
  const browser = await chromium.launch({ headless: !options.headed });
  const contextOptions = options.storageState
    ? { storageState: options.storageState }
    : {};
  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();

  try {
    await page.goto(options.url, { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("networkidle", { timeout: 120_000 }).catch(() => {});
    logDiagnostic("Power BI page loaded", {
      location: sanitizedPageLocation(page.url()),
    });

    const agent = new PlaywrightAgent(page);
    const result = await agent.ai(options.task);
    logDiagnostic("Midscene task completed", { resultType: typeof result });
    console.log(JSON.stringify({ url: options.url, task: options.task, result }, null, 2));
  } catch (error) {
    log.error("Midscene Power BI run failed", error);
    throw error;
  } finally {
    await context.close();
    await browser.close();
    logDiagnostic("Closed browser context");
  }
}

await main();
