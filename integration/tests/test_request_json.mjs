import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { readJson } from "../request_json.mjs";

test("oversized request bodies receive a 413 without destroying the connection", async () => {
  const request = new PassThrough();
  let destroyed = false;
  const originalDestroy = request.destroy.bind(request);
  request.destroy = (...args) => {
    destroyed = true;
    return originalDestroy(...args);
  };
  const result = readJson(request, 8);
  request.end(Buffer.from('{"value":"too large"}'));

  await assert.rejects(result, (error) => {
    assert.equal(error.statusCode, 413);
    assert.match(error.message, /Request body exceeds the/);
    return true;
  });
  assert.equal(destroyed, false);
});
