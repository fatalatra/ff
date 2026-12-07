import assert from "node:assert/strict";
import test from "node:test";
import { syncAfterRestMutation } from "./rest-mutation-sync.js";

test("online Live owns reconciliation and does not duplicate REST reads", async () => {
  const calls: string[] = [];
  const synced = await syncAfterRestMutation({
    liveOnline: true,
    refreshThread: async () => { calls.push("thread"); },
    refreshProject: async () => { calls.push("project"); },
    refreshStatus: async () => { calls.push("status"); },
  });
  assert.equal(synced, true);
  assert.deepEqual(calls, []);
});

test("offline Live immediately refreshes thread, project and global status", async () => {
  const calls: string[] = [];
  const synced = await syncAfterRestMutation({
    liveOnline: false,
    refreshThread: async () => { calls.push("thread"); return true; },
    refreshProject: async () => { calls.push("project"); return true; },
    refreshStatus: async () => { calls.push("status"); },
  });
  assert.equal(synced, true);
  assert.deepEqual(new Set(calls), new Set(["thread", "project", "status"]));
});

test("one failed refresh cannot prevent the remaining status surfaces from syncing", async () => {
  const calls: string[] = [];
  const synced = await syncAfterRestMutation({
    liveOnline: false,
    refreshThread: async () => { calls.push("thread"); throw new Error("lost"); },
    refreshProject: async () => { calls.push("project"); },
    refreshStatus: async () => { calls.push("status"); },
  });
  assert.equal(synced, false);
  assert.deepEqual(new Set(calls), new Set(["thread", "project", "status"]));
});
