import assert from "node:assert/strict";
import test from "node:test";
import { diffTotals, parseUnifiedDiff } from "./diff.js";

test("parseUnifiedDiff groups files, line kinds, and untracked paths", () => {
  const files = parseUnifiedDiff([
    "diff --git a/src/a.ts b/src/a.ts",
    "index 111..222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1,2 @@",
    "-old",
    "+new",
    "+extra",
    " context",
    "",
    "Untracked files:",
    "notes.md",
    "",
  ].join("\n"));

  assert.equal(files.length, 2);
  assert.deepEqual(
    { path: files[0]?.path, additions: files[0]?.additions, deletions: files[0]?.deletions },
    { path: "src/a.ts", additions: 2, deletions: 1 },
  );
  assert.equal(files[0]?.lines.some((line) => line.kind === "hunk"), true);
  assert.deepEqual(
    files[0]?.lines.filter((line) => line.kind === "deletion" || line.kind === "addition" || line.kind === "context").map((line) => ({
      kind: line.kind,
      oldLine: line.oldLine,
      newLine: line.newLine,
    })),
    [
      { kind: "deletion", oldLine: 1, newLine: undefined },
      { kind: "addition", oldLine: undefined, newLine: 1 },
      { kind: "addition", oldLine: undefined, newLine: 2 },
      { kind: "context", oldLine: 2, newLine: 3 },
      { kind: "context", oldLine: 3, newLine: 4 },
    ],
  );
  assert.equal(new Set(files[0]?.lines.map((line) => line.anchor)).size, files[0]?.lines.length);
  assert.deepEqual(files[1], {
    path: "notes.md",
    additions: 0,
    deletions: 0,
    untracked: true,
    lines: [],
  });
  assert.deepEqual(diffTotals(files), { additions: 2, deletions: 1 });
});

test("parseUnifiedDiff keeps unquoted Unicode and spaced paths", () => {
  const files = parseUnifiedDiff([
    "diff --git a/src/старый файл.ts b/src/новый файл.ts",
    "similarity index 88%",
    "rename from src/старый файл.ts",
    "rename to src/новый файл.ts",
    "",
  ].join("\n"));
  assert.equal(files.length, 1);
  assert.equal(files[0]?.previousPath, "src/старый файл.ts");
  assert.equal(files[0]?.path, "src/новый файл.ts");
});

test("parseUnifiedDiff marks a real new-file patch as new", () => {
  const files = parseUnifiedDiff([
    "diff --git a/src/new.ts b/src/new.ts",
    "new file mode 100644",
    "index 0000000..1111111",
    "--- /dev/null",
    "+++ b/src/new.ts",
    "@@ -0,0 +1 @@",
    "+export const ready = true;",
    "",
  ].join("\n"));

  assert.equal(files.length, 1);
  assert.equal(files[0]?.untracked, true);
  assert.equal(files[0]?.additions, 1);
  assert.equal(files[0]?.lines.find((line) => line.kind === "addition")?.newLine, 1);
});

test("parseUnifiedDiff anchors change when line content or hunk coordinates change", () => {
  const parseLine = (hunk: string, content: string) => parseUnifiedDiff([
    "diff --git a/src/a.ts b/src/a.ts",
    hunk,
    content,
  ].join("\n"))[0]?.lines.find((line) => line.kind === "addition");

  const baseline = parseLine("@@ -1 +1 @@", "+first");
  const same = parseLine("@@ -1 +1 @@", "+first");
  const moved = parseLine("@@ -4 +4 @@", "+first");
  const edited = parseLine("@@ -1 +1 @@", "+second");

  assert.equal(baseline?.anchor, same?.anchor);
  assert.notEqual(baseline?.anchor, moved?.anchor);
  assert.notEqual(baseline?.anchor, edited?.anchor);
});
