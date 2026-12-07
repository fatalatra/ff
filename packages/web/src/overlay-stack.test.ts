import assert from "node:assert/strict";
import test from "node:test";
import { OverlayStack } from "./overlay-stack.js";

test("only the newest overlay owns Escape and focus restoration", () => {
  const stack = new OverlayStack();
  const modal = Symbol("modal");
  const dropdown = Symbol("dropdown");
  const leaveModal = stack.register(modal);
  const modalGeneration = stack.currentGeneration();
  const leaveDropdown = stack.register(dropdown);
  assert.ok(stack.currentGeneration() > modalGeneration);
  assert.equal(stack.hasActive(), true);
  assert.equal(stack.isTopmost(modal), false);
  assert.equal(stack.isTopmost(dropdown), true);
  assert.equal(leaveDropdown(), true);
  assert.equal(stack.isTopmost(modal), true);
  assert.equal(leaveModal(), true);
  assert.equal(stack.hasActive(), false);
  assert.equal(stack.currentGeneration(), modalGeneration + 1, "closing does not impersonate a newer overlay");
});

test("out-of-order unmount cannot steal authority or restore focus", () => {
  const stack = new OverlayStack();
  const mobile = Symbol("mobile");
  const modal = Symbol("modal");
  const leaveMobile = stack.register(mobile);
  const leaveModal = stack.register(modal);
  assert.equal(leaveMobile(), false);
  assert.equal(stack.isTopmost(modal), true);
  assert.equal(leaveMobile(), false, "cleanup is idempotent");
  assert.equal(leaveModal(), true);
  assert.equal(stack.hasActive(), false);
});
