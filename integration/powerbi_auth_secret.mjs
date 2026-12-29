import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { createLogger } from "./logger.mjs";

const log = createLogger("auth-secret");

const MAX_SECRET_PAYLOAD_BYTES = 64 * 1024;
const BROTLI_PAYLOAD_HEADER = Buffer.from("PBI_AUTH_STATE_BROTLI\n", "ascii");
const SECRET_RESOURCE_NAME_PATTERN =
  /^projects\/[A-Za-z0-9][A-Za-z0-9._:-]*\/secrets\/[A-Za-z0-9_-]+$/;

export function normalizeAuthSecretName(value) {
  const secretName = typeof value === "string" ? value.trim() : "";
  if (!secretName) return null;
  if (!SECRET_RESOURCE_NAME_PATTERN.test(secretName)) {
    log.error("Invalid Power BI auth secret resource name");
    throw new Error(
      "PBI_AUTH_SECRET_NAME must be a full Secret Manager resource name, such as projects/<project-id>/secrets/<secret-id>.",
    );
  }
  return secretName;
}

function validateStorageState(value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !Array.isArray(value.cookies) ||
    !Array.isArray(value.origins)
  ) {
    throw new Error(
      "Power BI auth state must be Playwright storage-state JSON with cookies and origins arrays.",
    );
  }
  return value;
}

function serializeStorageState(value) {
  const serialized = Buffer.from(
    JSON.stringify(validateStorageState(value)),
    "utf8",
  );
  if (serialized.byteLength <= MAX_SECRET_PAYLOAD_BYTES) {
    log.info("Serialized Power BI auth state", { bytes: serialized.byteLength, compressed: false });
    return serialized;
  }

  const compressed = Buffer.concat([
    BROTLI_PAYLOAD_HEADER,
    brotliCompressSync(serialized),
  ]);
  if (compressed.byteLength > MAX_SECRET_PAYLOAD_BYTES) {
    log.error("Power BI auth state exceeds secret payload limit after compression", {
      bytes: compressed.byteLength,
      limitBytes: MAX_SECRET_PAYLOAD_BYTES,
    });
    throw new Error(
      "Power BI auth state exceeds Google Secret Manager's 64 KiB secret payload limit, even after Brotli compression.",
    );
  }
  log.info("Compressed Power BI auth state with Brotli", {
    uncompressedBytes: serialized.byteLength,
    compressedBytes: compressed.byteLength,
  });
  return compressed;
}

function parseStorageState(data) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (payload.byteLength > MAX_SECRET_PAYLOAD_BYTES) {
    log.error("Power BI auth secret payload exceeds size limit", {
      bytes: payload.byteLength,
      limitBytes: MAX_SECRET_PAYLOAD_BYTES,
    });
    throw new Error(
      "Power BI auth state exceeds Google Secret Manager's 64 KiB secret payload limit.",
    );
  }

  let serialized = payload;
  if (payload.subarray(0, BROTLI_PAYLOAD_HEADER.byteLength).equals(BROTLI_PAYLOAD_HEADER)) {
    try {
      serialized = brotliDecompressSync(
        payload.subarray(BROTLI_PAYLOAD_HEADER.byteLength),
      );
      log.info("Decompressed Brotli-encoded Power BI auth state", {
        compressedBytes: payload.byteLength,
        bytes: serialized.byteLength,
      });
    } catch {
      log.error("Power BI auth secret contains invalid Brotli-compressed state");
      throw new Error(
        "The configured Power BI auth secret contains invalid Brotli-compressed state.",
      );
    }
  }

  let state;
  try {
    state = JSON.parse(serialized.toString("utf8"));
  } catch {
    log.error("Power BI auth secret does not contain valid JSON");
    throw new Error("The configured Power BI auth secret does not contain valid JSON.");
  }
  validateStorageState(state);
  log.info("Parsed Power BI auth state", {
    cookies: state.cookies.length,
    origins: state.origins.length,
  });
  return state;
}

export function createAuthStateSecretStore(secretName, client) {
  const resourceName = normalizeAuthSecretName(secretName);
  if (!resourceName) {
    throw new Error("A full PBI_AUTH_SECRET_NAME resource is required.");
  }

  let secretManagerClient = client;
  let lastPayload;
  let writeQueue = Promise.resolve();
  const getClient = () => {
    if (!secretManagerClient) {
      secretManagerClient = new SecretManagerServiceClient();
    }
    return secretManagerClient;
  };

  log.info("Created Power BI auth secret store", { resource: resourceName });

  return {
    async load() {
      log.info("Loading Power BI auth state from Secret Manager", { resource: resourceName });
      const [version] = await getClient().accessSecretVersion({
        name: `${resourceName}/versions/latest`,
      });
      if (version?.payload?.data === undefined || version.payload.data === null) {
        log.error("Power BI auth secret version has no payload", { resource: resourceName });
        throw new Error("The configured Power BI auth secret version has no payload.");
      }

      const state = parseStorageState(version.payload.data);
      lastPayload = serializeStorageState(state);
      log.info("Loaded Power BI auth state", {
        cookies: state.cookies.length,
        origins: state.origins.length,
      });
      return state;
    },

    async save(state) {
      const payload = serializeStorageState(state);
      const write = writeQueue.then(async () => {
        if (lastPayload && payload.equals(lastPayload)) {
          log.info("Power BI auth state unchanged; skipping secret version write");
          return false;
        }
        await getClient().addSecretVersion({
          parent: resourceName,
          payload: { data: payload },
        });
        lastPayload = payload;
        log.info("Saved Power BI auth state to Secret Manager", {
          bytes: payload.byteLength,
        });
        return true;
      });
      writeQueue = write.catch((error) => {
        log.error("Failed to save Power BI auth state", error);
        return undefined;
      });
      return write;
    },
  };
}

export function createAuthStateRecorder(store) {
  if (!store) return null;

  let nextCaptureId = 0;
  let latestCaptureId = 0;
  let latestState;
  return {
    hasCapturedState() {
      return latestCaptureId > 0;
    },

    async capture(context) {
      const captureId = ++nextCaptureId;
      const state = validateStorageState(await context.storageState());
      if (captureId >= latestCaptureId) {
        latestCaptureId = captureId;
        latestState = state;
      }
      log.info("Captured Power BI browser auth state", {
        captureId,
        cookies: state.cookies.length,
        origins: state.origins.length,
      });
    },

    async persist() {
      if (latestCaptureId === 0) {
        log.error("No Power BI browser auth state was captured for this run");
        throw new Error("No Power BI browser auth state was captured for this run.");
      }
      log.info("Persisting latest captured Power BI auth state", {
        captureId: latestCaptureId,
      });
      return store.save(latestState);
    },
  };
}
