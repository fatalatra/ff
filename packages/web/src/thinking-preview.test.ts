import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ThinkingPreview, { latestThinkingLine } from "./thinking-preview.js";

test("latest thinking preview uses the last nonempty source line", () => {
  assert.deepEqual(latestThinkingLine("first\n\n  latest idea  \n"), { text: "latest idea", index: 2 });
  assert.equal(latestThinkingLine(" \n\t"), undefined);
});

test("active preview is compact and labels the live state once", () => {
  const html = renderToStaticMarkup(createElement(ThinkingPreview, { active: true, text: "One\nLatest" }));
  assert.match(html, /aria-label="Агент размышляет"/);
  assert.match(html, /Думает/);
  assert.match(html, /Latest/);
  assert.match(html, /aria-hidden="true"/);
});

test("inactive preview leaves no persisted reasoning UI", () => {
  assert.equal(renderToStaticMarkup(createElement(ThinkingPreview, { active: false, text: "Private live reasoning" })), "");
});
