import process from "node:process";
import { chromium } from "playwright";
import { PlaywrightAgent } from "@midscene/web";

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
      console.error(`Unknown argument: ${argument}`);
      usage();
      return null;
    }
  }

  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options) return;

  const browser = await chromium.launch({ headless: !options.headed });
  const contextOptions = options.storageState
    ? { storageState: options.storageState }
    : {};
  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();

  try {
    await page.goto(options.url, { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("networkidle", { timeout: 120_000 }).catch(() => {});

    const agent = new PlaywrightAgent(page);
    const result = await agent.ai(options.task);
    console.log(JSON.stringify({ url: options.url, task: options.task, result }, null, 2));
  } finally {
    await context.close();
    await browser.close();
  }
}

await main();
