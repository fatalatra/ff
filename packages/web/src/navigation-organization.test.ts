import assert from "node:assert/strict";
import test from "node:test";
import {
  assignmentForItem,
  assignmentsForSection,
  moveNavigationItem,
  moveNavigationSection,
  normalizeNavigationOrganization,
  placeNavigationItem,
  removeNavigationItem,
} from "./navigation-organization.js";

const base = {
  revision: 7,
  sections: [
    { id: "later", name: "Позже", position: 8 },
    { id: "first", name: "Сейчас", position: 2 },
  ],
  assignments: [
    { itemKind: "thread" as const, itemId: "root-b", sectionId: "first", position: 4 },
    { itemKind: "project" as const, itemId: "project-a", sectionId: "first", position: 1 },
  ],
};

test("organization normalizes only local order and drops impossible duplicate placement", () => {
  const state = normalizeNavigationOrganization({ ...base, assignments: [
    ...base.assignments,
    { itemKind: "thread", itemId: "root-b", sectionId: "later", position: 0 },
    { itemKind: "thread", itemId: "missing", sectionId: "gone", position: 0 },
  ] });
  assert.equal(state.revision, 7);
  assert.deepEqual(state.sections.map((section) => [section.id, section.position]), [["first", 0], ["later", 1]]);
  assert.deepEqual(state.assignments.map((assignment) => [assignment.itemKind, assignment.itemId, assignment.sectionId, assignment.position]), [
    ["project", "project-a", "first", 0], ["thread", "root-b", "first", 1],
  ]);
});

test("placing, moving and removing an item never changes its kind or the revision", () => {
  const placed = placeNavigationItem(base, { itemKind: "thread", itemId: "root-b" }, "later");
  assert.deepEqual(assignmentForItem(placed, "thread", "root-b"), { itemKind: "thread", itemId: "root-b", sectionId: "later", position: 0 });
  const moved = placeNavigationItem(placed, { itemKind: "thread", itemId: "root-c" }, "later");
  const reordered = moveNavigationItem(moved, { itemKind: "thread", itemId: "root-c" }, "up");
  assert.deepEqual(assignmentsForSection(reordered, "later").map((item) => item.itemId), ["root-c", "root-b"]);
  const removed = removeNavigationItem(reordered, { itemKind: "thread", itemId: "root-b" });
  assert.equal(assignmentForItem(removed, "thread", "root-b"), undefined);
  assert.equal(removed.revision, 7);
});

test("section moves are bounded and preserve every section identity", () => {
  const up = moveNavigationSection(base, "later", "up");
  assert.deepEqual(up.sections.map((section) => section.id), ["later", "first"]);
  assert.deepEqual(moveNavigationSection(up, "later", "up").sections.map((section) => section.id), ["later", "first"]);
});
