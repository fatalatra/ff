import assert from "node:assert/strict";
import test from "node:test";
import { API_LIMITS, routes, THREAD_DIFF_SCOPES } from "./protocol.js";

test("thread diff route preserves its legacy path and encodes every typed review scope", () => {
  assert.equal(routes.threadDiff("thr_1"), "/api/threads/thr_1/diff");
  assert.deepEqual(
    THREAD_DIFF_SCOPES.map((scope) => routes.threadDiff("thr_1", scope)),
    [
      "/api/threads/thr_1/diff?scope=last_turn",
      "/api/threads/thr_1/diff?scope=unstaged",
      "/api/threads/thr_1/diff?scope=staged",
      "/api/threads/thr_1/diff?scope=branch",
    ],
  );
});

test("team context has a stable route and a smaller hard ancestor bound", () => {
  assert.equal(routes.threadTeamContext("thr_1"), "/api/threads/thr_1/team-context");
  assert.ok(API_LIMITS.teamContextAncestorMax < API_LIMITS.teamContextThreadsMax);
  assert.ok(API_LIMITS.teamContextThreadsDefault <= API_LIMITS.teamContextThreadsMax);
});

test("environment file preview remains a local bounded file route", () => {
  assert.equal(
    routes.environmentFilePreview("env a", "src/space file.ts"),
    "/api/environments/env%20a/file?path=src%2Fspace%20file.ts",
  );
  assert.equal(API_LIMITS.filePreviewBytes, 512 * 1024);
});
