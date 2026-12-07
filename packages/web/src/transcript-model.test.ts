import assert from "node:assert/strict";
import test from "node:test";
import type { ContentBlock, ToolCallBlock } from "@ff/shared";
import { assistantCopyText, projectTranscript } from "./transcript-model.js";

function tool(id: string, status: ToolCallBlock["status"] = "completed"): ToolCallBlock {
  return { type: "tool_call", id, name: "shell", status, input: { command: "echo test" }, output: "tool output" };
}

test("projection preserves every block reference and order without mutating input", () => {
  const blocks: readonly ContentBlock[] = Object.freeze([
    Object.freeze({ type: "text", text: "Before" } as const),
    Object.freeze(tool("one")),
    Object.freeze({ type: "thinking", text: "Reasoning" } as const),
    Object.freeze(tool("two", "failed")),
    Object.freeze({ type: "error", message: "Interrupted" } as const),
    Object.freeze(tool("three", "pending")),
    Object.freeze({ type: "text", text: "After" } as const),
  ]);
  const projected = projectTranscript(blocks);
  const flattened = projected.flatMap<ContentBlock>((segment) => segment.type === "content" ? [segment.block] : segment.blocks);
  assert.equal(flattened.length, blocks.length);
  flattened.forEach((block, index) => assert.equal(block, blocks[index]));
  assert.deepEqual(projected.map((segment) => segment.type), ["content", "activity", "content", "activity", "content"]);
});

test("text and errors always delimit activity, including empty content", () => {
  const blocks: ContentBlock[] = [
    tool("one"), { type: "text", text: "" }, tool("two"),
    { type: "error", message: "Failure must remain visible" }, tool("three"),
    { type: "error", message: "" }, { type: "text", text: "Answer" },
  ];
  const segments = projectTranscript(blocks);
  assert.equal(segments.length, 7);
  assert.deepEqual(segments.filter((segment) => segment.type === "content").map((segment) => segment.block), [blocks[1], blocks[3], blocks[5], blocks[6]]);
});

test("activity summary distinguishes failures, denial and in-flight work", () => {
  const segments = projectTranscript([
    tool("done"), tool("failed", "failed"), tool("denied", "denied"),
    tool("running", "running"), tool("pending", "pending"),
    { type: "thinking", text: "One" }, { type: "thinking", text: "Two" },
  ]);
  assert.equal(segments.length, 1);
  const segment = segments[0];
  assert.ok(segment?.type === "activity");
  assert.deepEqual(segment.summary, { tools: 5, failed: 1, denied: 1, running: 1, pending: 1, thinking: 2 });
  assert.equal(segment.blocks.length, 7);
});

test("activity identity survives streaming appends and status updates", () => {
  const first = tool("stable", "running");
  const initial = projectTranscript([first]);
  const appended = projectTranscript([{ ...first, status: "completed" }, tool("next")]);
  assert.ok(initial[0]);
  assert.equal(initial[0].key, appended[0]?.key);
  const thinkingFirst = projectTranscript([{ type: "thinking", text: "" }]);
  const thinkingAppend = projectTranscript([{ type: "thinking", text: "Updated" }, tool("later")]);
  assert.ok(thinkingFirst[0]);
  assert.equal(thinkingFirst[0].key, thinkingAppend[0]?.key);
  const separateRuns = projectTranscript([first, { type: "text", text: "Boundary" }, first]);
  assert.equal(new Set(separateRuns.map((segment) => segment.key)).size, 3);
});

test("long histories remain lossless and new projections cannot alter earlier group arrays", () => {
  const blocks: ContentBlock[] = Array.from({ length: 20_000 }, (_, index) =>
    index % 100 === 0 ? { type: "text", text: `Text ${index}` } : tool(`tool-${index}`));
  const before = projectTranscript(blocks);
  const after = projectTranscript([...blocks, tool("new")]);
  assert.equal(before.reduce((total, segment) => total + (segment.type === "content" ? 1 : segment.blocks.length), 0), 20_000);
  assert.equal(after.reduce((total, segment) => total + (segment.type === "content" ? 1 : segment.blocks.length), 0), 20_001);
  assert.equal(before.at(-1)?.key, after.at(-1)?.key);
});

test("copy includes only answer text and never tools, reasoning or errors", () => {
  assert.equal(assistantCopyText([
    { type: "text", text: "First" }, tool("secret-input-output"),
    { type: "thinking", text: "Do not copy reasoning" },
    { type: "error", message: "Do not copy errors" },
    { type: "text", text: "Second\nline" },
  ]), "First\n\nSecond\nline");
  assert.equal(assistantCopyText([tool("only-tool")]), "");
  assert.equal(assistantCopyText([]), "");
  assert.deepEqual(projectTranscript([]), []);
});
