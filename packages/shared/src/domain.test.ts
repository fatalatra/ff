import assert from "node:assert/strict";
import test from "node:test";

import { addUsage, MAX_USAGE_VALUE, normalizeUsage } from "./domain.js";

test("usage counters reject invalid provider values and remain JSON-safe", () => {
  assert.throws(
    () => normalizeUsage({ inputTokens: -1, outputTokens: 0 }, "provider usage"),
    /provider usage\.inputTokens.*finite non-negative/iu,
  );
  assert.throws(
    () => normalizeUsage({ inputTokens: 0, outputTokens: Number.POSITIVE_INFINITY }),
    /outputTokens.*finite non-negative/iu,
  );
  const normalized = normalizeUsage({
    inputTokens: 1e308,
    outputTokens: 1e308,
    cacheReadTokens: 1e308,
  });
  assert.deepEqual(normalized, {
    inputTokens: MAX_USAGE_VALUE,
    outputTokens: MAX_USAGE_VALUE,
    cacheReadTokens: MAX_USAGE_VALUE,
  });
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(normalized)));
});

test("usage addition saturates instead of overflowing durable JSON", () => {
  const total = addUsage(
    { inputTokens: MAX_USAGE_VALUE - 1, outputTokens: 1e308 },
    { inputTokens: 10, outputTokens: 1e308, cacheWriteTokens: 1e308 },
  );
  assert.equal(total.inputTokens, MAX_USAGE_VALUE);
  assert.equal(total.outputTokens, MAX_USAGE_VALUE);
  assert.equal(total.cacheWriteTokens, MAX_USAGE_VALUE);
  assert.ok(Object.values(total).every((value) => Number.isFinite(value)));
});
