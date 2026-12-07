import assert from "node:assert/strict";
import test from "node:test";
import {
  advanceRealtimeContinuity,
  appendByteBoundedEvent,
  closeRealtimeContinuity,
  parseServerEventEnvelope,
} from "./realtime-continuity.js";

test("realtime envelopes reject malformed JSON and unknown event types", () => {
  assert.throws(() => parseServerEventEnvelope("{"), /JSON/iu);
  assert.throws(() => parseServerEventEnvelope("[]"), /must be an object/iu);
  assert.throws(
    () => parseServerEventEnvelope('{"type":"future.unhandled"}'),
    /unknown event type/iu,
  );
  assert.deepEqual(
    parseServerEventEnvelope('{"type":"hello","version":"0.1.0","streamId":"stream-a","eventSequence":0}'),
    { type: "hello", version: "0.1.0", streamId: "stream-a", eventSequence: 0 },
  );
});

test("a daemon restart with a new stream id invalidates old revision assumptions", () => {
  const beforeClose = { streamId: "stream-old", eventSequence: 42 };
  const closed = closeRealtimeContinuity(beforeClose);
  assert.deepEqual(closed, { streamId: "stream-old" });
  const hello = advanceRealtimeContinuity(closed, { type: "hello", streamId: "stream-new", eventSequence: 0 });
  assert.equal(hello.continuityLost, true);
  assert.deepEqual(hello.state, { streamId: "stream-new", eventSequence: 0 });
});

test("a sequence gap or malformed versioned frame requires REST resync", () => {
  const current = { streamId: "stream-a", eventSequence: 7 };
  assert.equal(advanceRealtimeContinuity(current, { type: "thread.event", eventSequence: 9 }).continuityLost, true);
  assert.equal(advanceRealtimeContinuity(current, { type: "thread.event" }).continuityLost, true);
  assert.equal(advanceRealtimeContinuity(current, { type: "thread.event", eventSequence: 8 }).continuityLost, false);
});

test("overflow never slices away an unknown gap and retains the resync-triggering event", () => {
  const result = appendByteBoundedEvent({ events: [1, 2, 3], encodedBytes: 6 }, 4, 3, 100);
  assert.equal(result.overflowed, true);
  assert.deepEqual(result.events, [4]);
  assert.deepEqual(appendByteBoundedEvent({ events: [1, 2], encodedBytes: 4 }, 3, 3, 100), {
    events: [1, 2, 3], encodedBytes: 6, overflowed: false,
  });
});

test("realtime replay buffers enforce an encoded byte budget", () => {
  const first = appendByteBoundedEvent(
    { events: [], encodedBytes: 0 },
    { text: "x".repeat(40) },
    100,
    100,
  );
  assert.equal(first.overflowed, false);
  assert.equal(first.events.length, 1);
  const overflow = appendByteBoundedEvent(first, { text: "y".repeat(40) }, 100, 100);
  assert.equal(overflow.overflowed, true);
  assert.deepEqual(overflow.events, [{ text: "y".repeat(40) }]);
  assert.ok(overflow.encodedBytes + 2 <= 100);

  const singleOversized = appendByteBoundedEvent(
    { events: [], encodedBytes: 0 },
    { text: "z".repeat(200) },
    100,
    100,
  );
  assert.deepEqual(singleOversized, { events: [], encodedBytes: 0, overflowed: true });
});
