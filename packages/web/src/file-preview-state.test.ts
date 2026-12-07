import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "./api.js";
import { filePreviewFailureMessage, filePreviewSourceKey, isCurrentFilePreviewRequest } from "./file-preview-state.js";

test("file preview identity rejects a deferred result after environment switch, path switch, or close", () => {
  const requestSource = filePreviewSourceKey("env-a", "src/app.ts");
  assert.equal(isCurrentFilePreviewRequest(requestSource, requestSource, 4, 4), true);
  assert.equal(isCurrentFilePreviewRequest(filePreviewSourceKey("env-b", "src/app.ts"), requestSource, 5, 4), false);
  assert.equal(isCurrentFilePreviewRequest(filePreviewSourceKey("env-a", "src/other.ts"), requestSource, 5, 4), false);
  assert.equal(isCurrentFilePreviewRequest(requestSource, requestSource, 5, 4), false, "closing invalidates the active request");
});

test("file preview maps structured reader failures without exposing raw file details", () => {
  assert.match(filePreviewFailureMessage(new ApiError("ignored", 415, "file_binary")), /двоичный/u);
  assert.match(filePreviewFailureMessage(new ApiError("ignored", 413, "file_too_large")), /512 КиБ/u);
  assert.match(filePreviewFailureMessage(new ApiError("ignored", 403, "file_outside_environment")), /пределы/u);
  assert.match(filePreviewFailureMessage(new ApiError("ignored", 404, "not_found")), /локальном сервисе FF/u);
  assert.equal(filePreviewFailureMessage(new Error("Network unavailable")), "Network unavailable");
});
