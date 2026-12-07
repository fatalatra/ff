import assert from "node:assert/strict";
import test from "node:test";
import { localMarkdownTarget, parseMarkdownBlocks, parseMarkdownInline, safeMarkdownHref } from "./markdown.js";

test("GFM blocks preserve headings, ordered lists, nested lists and blockquotes", () => {
  const blocks = parseMarkdownBlocks([
    "## План",
    "",
    "3. Первый",
    "   - Вложенный",
    "   - Ещё один",
    "4. Второй",
    "",
    "> Важно",
    "> **проверить** это",
  ].join("\n"));

  assert.deepEqual(blocks[0], { type: "heading", level: 2, text: "План" });
  assert.equal(blocks[1]?.type, "list");
  if (blocks[1]?.type !== "list") assert.fail("expected ordered list");
  assert.equal(blocks[1].ordered, true);
  assert.equal(blocks[1].start, 3);
  assert.deepEqual(blocks[1].items.map((item) => item.text), ["Первый", "Второй"]);
  assert.equal(blocks[1].items[0]?.children[0]?.ordered, false);
  assert.deepEqual(blocks[1].items[0]?.children[0]?.items.map((item) => item.text), ["Вложенный", "Ещё один"]);
  assert.equal(blocks[2]?.type, "blockquote");
  if (blocks[2]?.type !== "blockquote") assert.fail("expected blockquote");
  assert.deepEqual(blocks[2].blocks, [{ type: "paragraph", lines: ["Важно", "**проверить** это"] }]);
});

test("GFM tables keep escaped pipes and normalize missing cells", () => {
  const [table] = parseMarkdownBlocks([
    "| Модель | Статус |",
    "| --- | :---: |",
    "| GLM \\| Coding | готово |",
    "| Grok |",
  ].join("\n"));
  assert.equal(table?.type, "table");
  if (table?.type !== "table") assert.fail("expected table");
  assert.deepEqual(table.headers, ["Модель", "Статус"]);
  assert.deepEqual(table.rows, [["GLM | Coding", "готово"], ["Grok", ""]]);
});

test("inline links use an allow-list and keep rejected labels visible", () => {
  assert.equal(safeMarkdownHref("https://example.com/docs"), "https://example.com/docs");
  assert.equal(safeMarkdownHref("/local/path"), "/local/path");
  assert.equal(safeMarkdownHref("../readme"), "../readme");
  assert.equal(safeMarkdownHref("mailto:dev@example.com"), "mailto:dev@example.com");
  assert.equal(safeMarkdownHref("javascript:alert(1)"), undefined);
  assert.equal(safeMarkdownHref("data:text/html,test"), undefined);
  assert.equal(safeMarkdownHref("//example.com"), undefined);

  const tokens = parseMarkdownInline("[docs](https://example.com) [bad](javascript:alert) `x` **важно**");
  assert.deepEqual(tokens, [
    { type: "link", text: "docs", href: "https://example.com" },
    { type: "text", text: " " },
    { type: "link", text: "bad", href: undefined },
    { type: "text", text: " " },
    { type: "code", text: "x" },
    { type: "text", text: " " },
    { type: "strong", text: "важно" },
  ]);
});

test("local markdown targets separate editor locations without trusting web URLs", () => {
  assert.deepEqual(localMarkdownTarget("/Users/dev/app.ts:42:7"), { path: "/Users/dev/app.ts", line: 42, column: 7 });
  assert.deepEqual(localMarkdownTarget("./src/app.tsx#L18C2"), { path: "./src/app.tsx", line: 18, column: 2 });
  assert.deepEqual(localMarkdownTarget("../README%20copy.md"), { path: "../README copy.md", line: undefined, column: undefined });
  assert.equal(localMarkdownTarget("https://example.com/file.ts:12"), undefined);
  assert.equal(localMarkdownTarget("/bad%ZZpath"), undefined);
});

test("raw HTML remains inert text and fenced code remains verbatim", () => {
  const blocks = parseMarkdownBlocks("<img src=x onerror=alert(1)>\n\n```tsx\n<div>safe text</div>\n```");
  assert.deepEqual(blocks, [
    { type: "paragraph", lines: ["<img src=x onerror=alert(1)>"] },
    { type: "code", language: "tsx", code: "<div>safe text</div>" },
  ]);
});

test("adversarial blockquote nesting is bounded instead of overflowing the stack", () => {
  const deeplyNested = `${">".repeat(10_000)} still text`;
  const blocks = parseMarkdownBlocks(deeplyNested);
  let current = blocks[0];
  let depth = 0;
  while (current?.type === "blockquote") {
    depth += 1;
    current = current.blocks[0];
  }
  assert.ok(depth <= 25);
  assert.equal(current?.type, "paragraph");
});

test("closing heading syntax does not eat C# or tag# suffixes", () => {
  assert.deepEqual(parseMarkdownBlocks("## C#\n## release tag#\n## Done ###"), [
    { type: "heading", level: 2, text: "C#" },
    { type: "heading", level: 2, text: "release tag#" },
    { type: "heading", level: 2, text: "Done" },
  ]);
});

test("adversarial list indentation is bounded", () => {
  const source = Array.from({ length: 200 }, (_, index) => `${" ".repeat(index * 2)}- item ${index}`).join("\n");
  const [root] = parseMarkdownBlocks(source);
  assert.equal(root?.type, "list");
  if (root?.type !== "list") assert.fail("expected list");
  let current = root;
  let depth = 1;
  while (current.items[0]?.children[0]) {
    current = current.items[0].children[0];
    depth += 1;
  }
  assert.ok(depth <= 26);
});
