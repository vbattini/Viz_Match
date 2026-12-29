import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";

const MAX_SECRET_PAYLOAD_BYTES = 64 * 1024;
const BROTLI_PAYLOAD_HEADER = Buffer.from("PBI_AUTH_STATE_BROTLI\n", "ascii");
const SECRET_RESOURCE_NAME_PATTERN =
  /^projects\/[A-Za-z0-9][A-Za-z0-9._:-]*\/secrets\/[A-Za-z0-9_-]+$/;

export function normalizeAuthSecretName(value) {
  const secretName = typeof value === "string" ? value.trim() : "";
  if (!secretName) return null;
  if (!SECRET_RESOURCE_NAME_PATTERN.test(secretName)) {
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
  if (serialized.byteLength <= MAX_SECRET_PAYLOAD_BYTES) return serialized;

  const compressed = Buffer.concat([
    BROTLI_PAYLOAD_HEADER,
    brotliCompressSync(serialized),
  ]);
  if (compressed.byteLength > MAX_SECRET_PAYLOAD_BYTES) {
    throw new Error(
      "Power BI auth state exceeds Google Secret Manager's 64 KiB secret payload limit, even after Brotli compression.",
    );
  }
  return compressed;
}

function parseStorageState(data) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (payload.byteLength > MAX_SECRET_PAYLOAD_BYTES) {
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
    } catch {
      throw new Error(
        "The configured Power BI auth secret contains invalid Brotli-compressed state.",
      );
    }
  }

  let state;
  try {
    state = JSON.parse(serialized.toString("utf8"));
  } catch {
    throw new Error("The configured Power BI auth secret does not contain valid JSON.");
  }
  validateStorageState(state);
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

  return {
    async load() {
      const [version] = await getClient().accessSecretVersion({
        name: `${resourceName}/versions/latest`,
      });
      if (version?.payload?.data === undefined || version.payload.data === null) {
        throw new Error("The configured Power BI auth secret version has no payload.");
      }

      const state = parseStorageState(version.payload.data);
      lastPayload = serializeStorageState(state);
      return state;
    },

    async save(state) {
      const payload = serializeStorageState(state);
      const write = writeQueue.then(async () => {
        if (lastPayload && payload.equals(lastPayload)) return false;
        await getClient().addSecretVersion({
          parent: resourceName,
          payload: { data: payload },
        });
        lastPayload = payload;
        return true;
      });
      writeQueue = write.catch(() => undefined);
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
    },

    async persist() {
      if (latestCaptureId === 0) {
        throw new Error("No Power BI browser auth state was captured for this run.");
      }
      return store.save(latestState);
    },
  };
}
