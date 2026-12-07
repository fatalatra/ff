import assert from "node:assert/strict";
import test from "node:test";

import { newId } from "./ids.js";

test("shared ids are browser-safe, prefixed, and retain 80 random bits", () => {
  const ids = Array.from({ length: 1_000 }, () => newId.message());
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every((id) => /^msg_[0-9abcdefghjkmnpqrstvwxyz]{24}$/u.test(id)));
});
