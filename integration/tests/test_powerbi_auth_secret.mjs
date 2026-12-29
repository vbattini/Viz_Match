import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import {
  createAuthStateRecorder,
  createAuthStateSecretStore,
  normalizeAuthSecretName,
} from "../powerbi_auth_secret.mjs";

const secretName = "projects/test-project/secrets/powerbi-auth-state";
const initialState = {
  cookies: [{ name: "session", value: "test-session", domain: "powerbi.test" }],
  origins: [],
};

test("validates the full Secret Manager resource name", () => {
  assert.equal(normalizeAuthSecretName("  "), null);
  assert.equal(normalizeAuthSecretName(secretName), secretName);
  assert.throws(
    () => normalizeAuthSecretName(`${secretName}/versions/latest`),
    /PBI_AUTH_SECRET_NAME must be a full Secret Manager resource name/,
  );
});

test("loads Playwright state and only adds a new version when it changes", async () => {
  const addedVersions = [];
  const client = {
    async accessSecretVersion(request) {
      assert.equal(request.name, `${secretName}/versions/latest`);
      return [{ payload: { data: Buffer.from(JSON.stringify(initialState)) } }];
    },
    async addSecretVersion(request) {
      addedVersions.push(request);
    },
  };
  const store = createAuthStateSecretStore(secretName, client);

  assert.deepEqual(await store.load(), initialState);
  const changedState = {
    cookies: [{ name: "session", value: "updated-test-session", domain: "powerbi.test" }],
    origins: [],
  };
  assert.equal(await store.save(changedState), true);
  assert.equal(await store.save(changedState), false);
  assert.equal(addedVersions.length, 1);
  assert.equal(addedVersions[0].parent, secretName);
  assert.deepEqual(
    JSON.parse(addedVersions[0].payload.data.toString("utf8")),
    changedState,
  );
});

test("rejects malformed or non-Playwright secret payloads", async () => {
  const malformedJsonStore = createAuthStateSecretStore(secretName, {
    async accessSecretVersion() {
      return [{ payload: { data: Buffer.from("not-json") } }];
    },
  });
  await assert.rejects(
    malformedJsonStore.load(),
    /configured Power BI auth secret does not contain valid JSON/,
  );

  const malformedStateStore = createAuthStateSecretStore(secretName, {
    async accessSecretVersion() {
      return [{ payload: { data: Buffer.from('{"cookies":[]}') } }];
    },
  });
  await assert.rejects(
    malformedStateStore.load(),
    /cookies and origins arrays/,
  );
});

test("compresses large auth states to fit Secret Manager's payload limit", async () => {
  let storedPayload;
  const store = createAuthStateSecretStore(secretName, {
    async addSecretVersion(request) {
      storedPayload = request.payload.data;
    },
    async accessSecretVersion() {
      return [{ payload: { data: storedPayload } }];
    },
  });
  const largeState = {
    cookies: [],
    origins: [{
      origin: "https://powerbi.test",
      localStorage: [{ name: "large", value: "x".repeat(800 * 1024) }],
    }],
  };

  assert.equal(await store.save(largeState), true);
  assert.ok(storedPayload.byteLength <= 64 * 1024);
  assert.notEqual(storedPayload[0], "{".charCodeAt(0));
  assert.deepEqual(await store.load(), largeState);
  assert.equal(await store.save(largeState), false);
});

test("rejects auth state that remains too large after compression", async () => {
  const store = createAuthStateSecretStore(secretName, {
    async addSecretVersion() {
      assert.fail("Oversized state must be rejected before reaching Secret Manager.");
    },
  });
  const incompressibleValue = randomBytes(100 * 1024).toString("base64");
  await assert.rejects(
    store.save({
      cookies: [],
      origins: [{
        origin: "https://powerbi.test",
        localStorage: [{ name: "large", value: incompressibleValue }],
      }],
    }),
    /64 KiB secret payload limit, even after Brotli compression/,
  );
});

test("records a browser context state for persistence after a live run", async () => {
  const savedStates = [];
  const recorder = createAuthStateRecorder({
    async save(state) {
      savedStates.push(state);
      return true;
    },
  });

  assert.equal(recorder.hasCapturedState(), false);
  await assert.rejects(
    recorder.persist(),
    /No Power BI browser auth state was captured/,
  );
  await recorder.capture({
    async storageState() {
      return initialState;
    },
  });

  assert.equal(recorder.hasCapturedState(), true);
  assert.equal(await recorder.persist(), true);
  assert.deepEqual(savedStates, [initialState]);
});
