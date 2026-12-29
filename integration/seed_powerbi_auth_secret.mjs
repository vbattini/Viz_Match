import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  createAuthStateSecretStore,
  normalizeAuthSecretName,
} from "./powerbi_auth_secret.mjs";
import { createLogger } from "./logger.mjs";

const log = createLogger("seed-auth");

const integrationRoot = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(integrationRoot, "..", ".env") });

try {
  const secretName = normalizeAuthSecretName(process.env.PBI_AUTH_SECRET_NAME);
  if (!secretName) {
    throw new Error("Set PBI_AUTH_SECRET_NAME to the full Secret Manager resource name.");
  }

  const configuredStatePath = process.env.POWERBI_STORAGE_STATE?.trim();
  if (!configuredStatePath) {
    throw new Error("Set POWERBI_STORAGE_STATE to a fresh Playwright auth-state file.");
  }

  const storageStatePath = path.isAbsolute(configuredStatePath)
    ? path.resolve(configuredStatePath)
    : path.resolve(integrationRoot, configuredStatePath);
  log.info("Seeding Power BI auth state from storage-state file", {
    file: path.basename(storageStatePath),
    resource: secretName,
  });
  const storageState = JSON.parse(await fs.readFile(storageStatePath, "utf8"));
  const saved = await createAuthStateSecretStore(secretName).save(storageState);

  if (saved) {
    log.info("Power BI auth state seeded in Secret Manager.");
  } else {
    log.info("Power BI auth state already matches the seeded Secret Manager version.");
  }
} catch (error) {
  log.error("Failed to seed Power BI auth state", error);
  throw error;
}
