import assert from "node:assert/strict";
import test from "node:test";
import { appendComposerSuggestion } from "./composer-suggestions.js";

test("suggestions fill an empty composer without a leading separator", () => {
  assert.equal(appendComposerSuggestion("", "Изучи проект"), "Изучи проект");
});

test("suggestions preserve the complete existing draft instead of replacing it", () => {
  assert.equal(appendComposerSuggestion("Моя задача  ", "Пример"), "Моя задача  \n\nПример");
  assert.equal(appendComposerSuggestion("Первая строка\n", "Пример"), "Первая строка\n\nПример");
  assert.equal(appendComposerSuggestion("Первая строка\n\n", "Пример"), "Первая строка\n\nПример");
});

test("an overflowing suggestion is rejected whole, never truncating the draft", () => {
  assert.equal(appendComposerSuggestion("Задача", "Пример", 7), undefined);
  assert.equal(appendComposerSuggestion("Слишком длинный черновик", "Пример", 7), undefined);
});

test("suggestion limits count Unicode code points like the send API", () => {
  assert.equal(appendComposerSuggestion("🚀", "🎯", 4), "🚀\n\n🎯");
  assert.equal(appendComposerSuggestion("🚀", "🎯", 3), undefined);
});
