import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import type { ServerEvent } from "@ff/shared";
import { WebSocket } from "ws";
import { EventHub } from "./events.js";

async function openHub(
  t: test.TestContext,
  options: ConstructorParameters<typeof EventHub>[0] = {},
): Promise<{ hub: EventHub; server: Server; url: string }> {
  const hub = new EventHub(options);
  const server = createServer();
  server.on("upgrade", (request, socket, head) => hub.handleUpgrade(request, socket, head));
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  t.after(async () => {
    hub.close();
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test server address");
  return { hub, server, url: `ws://127.0.0.1:${address.port}` };
}

function nextMessage(socket: WebSocket): Promise<ServerEvent> {
  return new Promise((resolvePromise, reject) => {
    socket.once("error", reject);
    socket.once("message", (raw) => {
      socket.off("error", reject);
      resolvePromise(JSON.parse(raw.toString()) as ServerEvent);
    });
  });
}

function opened(socket: WebSocket): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    socket.once("open", resolvePromise);
    socket.once("error", reject);
  });
}

test("WebSocket subscriptions filter threads and sequence only delivered frames", async (t) => {
  const { hub, url } = await openHub(t);
  const socket = new WebSocket(url);
  t.after(() => socket.close());
  const helloPromise = nextMessage(socket);
  await opened(socket);
  const hello = await helloPromise;
  assert.equal(hello.type, "hello");
  assert.equal(hello.eventSequence, 0);

  const acknowledgement = nextMessage(socket);
  socket.send(JSON.stringify({ type: "subscribe", threadIds: ["thr_keep", "thr_keep"] }));
  const subscribed = await acknowledgement;
  assert.deepEqual(subscribed.type === "subscribed" ? subscribed.threadIds : undefined, ["thr_keep"]);
  assert.equal(subscribed.eventSequence, 1);

  const delivered = nextMessage(socket);
  hub.publish({ type: "thread.event", threadId: "thr_filtered", event: { type: "status", text: "hidden" } });
  hub.publish({ type: "thread.event", threadId: "thr_keep", event: { type: "status", text: "visible" } });
  const event = await delivered;
  assert.equal(event.type, "thread.event");
  assert.equal(event.eventSequence, 2, "filtered frames must not create apparent sequence gaps");
  assert.equal(event.revision, 1);
  assert.equal(hub.snapshotRevision("thr_keep"), 1);
  assert.equal(hub.snapshotRevision("thr_filtered"), 1, "revisions advance even without a matching subscriber");

  const secondDelivery = nextMessage(socket);
  hub.publish({ type: "thread.turn_ended", threadId: "thr_keep" });
  const secondEvent = await secondDelivery;
  assert.equal(secondEvent.revision, 2);
  assert.equal(secondEvent.eventSequence, 3);

  const globalLifecycle = nextMessage(socket);
  hub.publish({ type: "thread.turn_started", threadId: "thr_filtered" });
  const lifecycleEvent = await globalLifecycle;
  assert.equal(lifecycleEvent.type, "thread.turn_started", "lightweight lifecycle remains global");
  assert.equal(lifecycleEvent.eventSequence, 4);
  assert.equal(lifecycleEvent.revision, 2);
});

test("a new WebSocket receives global lifecycle but not heavy thread payloads", async (t) => {
  const { hub, url } = await openHub(t);
  const socket = new WebSocket(url);
  t.after(() => socket.close());
  const helloPromise = nextMessage(socket);
  await opened(socket);
  await helloPromise;

  const delivered = nextMessage(socket);
  hub.publish({
    type: "thread.queue_updated",
    threadId: "thr_offscreen",
    queue: [],
  });
  hub.publish({ type: "thread.turn_started", threadId: "thr_offscreen" });
  const event = await delivered;
  assert.equal(event.type, "thread.turn_started");
  assert.equal(event.eventSequence, 1, "filtered heavy frames do not create sequence gaps");
  assert.equal(event.revision, 2, "thread revisions still include filtered durable transitions");
});

test("WebSocket rejects oversized subscriptions and disconnects slow consumers", async (t) => {
  const { hub, url } = await openHub(t, { maxSubscriptionThreads: 1, maxBufferedBytes: 200 });
  const invalid = new WebSocket(url);
  t.after(() => invalid.close());
  const invalidHello = nextMessage(invalid);
  await opened(invalid);
  await invalidHello;
  const policyClose = new Promise<number>((resolvePromise) => invalid.once("close", resolvePromise));
  invalid.send(JSON.stringify({ type: "subscribe", threadIds: ["thr_1", "thr_2"] }));
  assert.equal(await policyClose, 1008);

  const slow = new WebSocket(url);
  t.after(() => slow.close());
  const slowHello = nextMessage(slow);
  await opened(slow);
  await slowHello;
  const slowSubscription = nextMessage(slow);
  slow.send(JSON.stringify({ type: "subscribe", threadIds: ["thr_large"] }));
  await slowSubscription;
  const backpressureClose = new Promise<number>((resolvePromise) => slow.once("close", resolvePromise));
  hub.publish({
    type: "thread.event",
    threadId: "thr_large",
    event: { type: "text_delta", text: "x".repeat(1_000) },
  });
  assert.equal(await backpressureClose, 1013);
});

test("WebSocket rejects an oversized inbound frame before JSON allocation", async (t) => {
  const { url } = await openHub(t, { maxInboundBytes: 128 });
  const socket = new WebSocket(url);
  t.after(() => socket.close());
  const hello = nextMessage(socket);
  await opened(socket);
  await hello;
  const closed = new Promise<number>((resolvePromise) => socket.once("close", resolvePromise));
  socket.send(JSON.stringify({ type: "subscribe", threadIds: ["x".repeat(512)] }));
  assert.equal(await closed, 1009);
});
