import assert from "node:assert/strict";
import test from "node:test";
import type { Message, ServerEvent, ThreadDetail } from "@ff/shared";
import { Client, main, parse, runCli, watchAcceptedTurn, watchThread } from "./ff.js";

function detail(status: ThreadDetail["thread"]["status"], error?: string): ThreadDetail {
  return {
    thread: {
      id: "thr_test",
      projectId: "proj_test",
      environmentId: "env_test",
      mode: "chat",
      title: "Test",
      providerId: "fake",
      model: "fake-1",
      permissionMode: "ask",
      status,
      usage: { inputTokens: 0, outputTokens: 0 },
      lastError: error,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    messages: error ? [{
      id: "msg_error",
      threadId: "thr_test",
      role: "assistant",
      blocks: [{ type: "error", message: error }],
      createdAt: "2026-01-01T00:00:00.000Z",
    }] : [],
    queue: [],
  };
}

function completedDetail(text: string): ThreadDetail {
  const value = detail("idle");
  value.messages = [{
    id: "msg_answer",
    threadId: "thr_test",
    role: "assistant",
    blocks: [{ type: "text", text }],
    createdAt: "2026-01-01T00:00:00.000Z",
  }];
  return value;
}

function acceptedMessage(sequence = 7): Message {
  return {
    id: "msg_accepted",
    threadId: "thr_test",
    role: "user",
    blocks: [{ type: "text", text: "do the work" }],
    clientMessageId: "send-stable",
    sequence,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function acceptedTurnDetail(
  status: ThreadDetail["thread"]["status"],
  accepted: Message,
  blocks?: Message["blocks"],
): ThreadDetail {
  const value = detail(status);
  value.messages = [accepted];
  if (blocks) {
    value.messages.push({
      id: "msg_accepted_result",
      threadId: accepted.threadId,
      role: "assistant",
      blocks,
      sequence: accepted.sequence! + 1,
      createdAt: "2026-01-01T00:00:01.000Z",
    });
  }
  return value;
}

class FakeSocket {
  private readonly listeners = new Map<string, Array<(event?: { data: unknown }) => void>>();
  sent: string[] = [];

  send(data: string): void { this.sent.push(data); }
  close(): void {}
  addEventListener(type: string, listener: (event?: { data: unknown }) => void): void {
    const current = this.listeners.get(type) ?? [];
    current.push(listener);
    this.listeners.set(type, current);
  }
  emit(type: string, event?: { data: unknown }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function acknowledgeSubscription(socket: FakeSocket): void {
  socket.emit("message", {
    data: JSON.stringify({ type: "subscribed", threadIds: ["thr_test"] } satisfies ServerEvent),
  });
}

test("Client rejects malformed, oversized, and timed-out daemon responses", async () => {
  const malformed = new Client("http://ff.invalid", {
    fetch: async () => new Response("not-json", { status: 200 }),
  });
  await assert.rejects(() => malformed.request("GET", "/api/status"), /invalid JSON/);

  const oversized = new Client("http://ff.invalid", {
    maxResponseBytes: 4,
    fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
  });
  await assert.rejects(() => oversized.request("GET", "/api/status"), /response is too large/);

  const timedOut = new Client("http://ff.invalid", {
    timeoutMs: 5,
    fetch: async (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    }),
  });
  await assert.rejects(() => timedOut.request("GET", "/api/status"), /timed out/);
});

test("Client cancels a declared oversized response body", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel() { cancelled = true; },
  });
  const client = new Client("http://ff.invalid", {
    maxResponseBytes: 4,
    fetch: async () => new Response(body, {
      status: 200,
      headers: { "content-length": "5" },
    }),
  });
  await assert.rejects(() => client.request("GET", "/api/status"), /response is too large/);
  assert.equal(cancelled, true);
});

test("watch surfaces terminal provider errors on stderr and rejects", async () => {
  let requestCount = 0;
  const client = new Client("http://ff.invalid", {
    fetch: async () => {
      requestCount++;
      if (requestCount < 3) return Response.json(detail("running"));
      throw new Error("final GET failed");
    },
  });
  const socket = new FakeSocket();
  let socketReady!: () => void;
  const ready = new Promise<void>((resolvePromise) => { socketReady = resolvePromise; });
  let stderr = "";
  const watching = watchThread(client, "thr_test", {
    timeoutMs: 1_000,
    createSocket: () => {
      socketReady();
      return socket;
    },
    stdout: { write: () => true },
    stderr: { write: (chunk) => { stderr += String(chunk); return true; } },
  });
  await ready;
  socket.emit("open");
  acknowledgeSubscription(socket);
  const event: ServerEvent = { type: "thread.turn_ended", threadId: "thr_test", error: "provider failed" };
  socket.emit("message", { data: JSON.stringify(event) });
  await assert.rejects(watching, /provider failed/);
  assert.equal(requestCount, 3);
  assert.match(stderr, /provider failed/);
  assert.doesNotMatch(stderr, /final GET failed/);
});

test("watch treats an already failed turn as a command failure", async () => {
  const client = new Client("http://ff.invalid", {
    fetch: async () => Response.json(detail("error", "persisted failure")),
  });
  let stderr = "";
  await assert.rejects(() => watchThread(client, "thr_test", {
    stdout: { write: () => true },
    stderr: { write: (chunk) => { stderr += String(chunk); return true; } },
  }), /persisted failure/);
  assert.match(stderr, /persisted failure/);
});

test("accepted-turn replay waits while running and prints its persisted result", async () => {
  const accepted = acceptedMessage();
  let requestCount = 0;
  const paths: string[] = [];
  const client = new Client("http://ff.invalid", {
    fetch: async (input) => {
      paths.push(String(input));
      requestCount++;
      return Response.json(requestCount === 1
        ? acceptedTurnDetail("running", accepted)
        : acceptedTurnDetail("idle", accepted, [{ type: "text", text: "replayed answer" }]));
    },
  });
  let stdout = "";
  await watchAcceptedTurn(client, "thr_test", accepted, {
    timeoutMs: 1_000,
    pollIntervalMs: 0,
    stdout: { write: (chunk) => { stdout += String(chunk); return true; } },
    stderr: { write: () => true },
  });

  assert.equal(requestCount, 2);
  assert.deepEqual(paths, [
    "http://ff.invalid/api/threads/thr_test?limit=2&before=9",
    "http://ff.invalid/api/threads/thr_test?limit=2&before=9",
  ]);
  assert.equal(stdout, "replayed answer\n");
});

test("accepted-turn replay surfaces its terminal error as a command failure", async () => {
  const accepted = acceptedMessage();
  const client = new Client("http://ff.invalid", {
    fetch: async () => Response.json(acceptedTurnDetail("error", accepted, [
      { type: "error", message: "accepted turn failed" },
    ])),
  });
  let stdout = "";
  let stderr = "";
  await assert.rejects(() => watchAcceptedTurn(client, "thr_test", accepted, {
    stdout: { write: (chunk) => { stdout += String(chunk); return true; } },
    stderr: { write: (chunk) => { stderr += String(chunk); return true; } },
  }), /accepted turn failed/);
  assert.equal(stdout, "\n");
  assert.match(stderr, /accepted turn failed/);
});

test("accepted-turn replay prints an already completed terminal result", async () => {
  const accepted = acceptedMessage(21);
  const client = new Client("http://ff.invalid", {
    fetch: async () => Response.json(acceptedTurnDetail("idle", accepted, [
      { type: "text", text: "already complete" },
    ])),
  });
  let stdout = "";
  await watchAcceptedTurn(client, "thr_test", accepted, {
    stdout: { write: (chunk) => { stdout += String(chunk); return true; } },
    stderr: { write: () => true },
  });
  assert.equal(stdout, "already complete\n");
});

test("accepted-turn replay does not bind to a later active turn", async () => {
  const accepted = acceptedMessage(31);
  let requests = 0;
  const target = acceptedTurnDetail("running", accepted, [{ type: "text", text: "target answer" }]);
  target.thread.lastError = "failure from a later unrelated turn";
  target.liveBlocks = [{ type: "text", text: "later streamed answer" }];
  const client = new Client("http://ff.invalid", {
    fetch: async (input) => {
      requests++;
      assert.match(String(input), /[?&]before=33(?:&|$)/);
      return Response.json(target);
    },
  });
  let stdout = "";
  let stderr = "";
  await watchAcceptedTurn(client, "thr_test", accepted, {
    pollIntervalMs: 0,
    stdout: { write: (chunk) => { stdout += String(chunk); return true; } },
    stderr: { write: (chunk) => { stderr += String(chunk); return true; } },
  });
  assert.equal(requests, 1);
  assert.equal(stdout, "target answer\n");
  assert.equal(stderr, "");
});

test("watch appends the persisted tail after a partial stream closes", async () => {
  let requestCount = 0;
  const client = new Client("http://ff.invalid", {
    fetch: async () => Response.json(requestCount++ < 2 ? detail("running") : completedDetail("Hello world")),
  });
  const socket = new FakeSocket();
  let stdout = "";
  const watching = watchThread(client, "thr_test", {
    timeoutMs: 1_000,
    createSocket: () => socket,
    stdout: { write: (chunk) => { stdout += String(chunk); return true; } },
    stderr: { write: () => true },
  });

  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  socket.emit("open");
  acknowledgeSubscription(socket);
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  const delta: ServerEvent = {
    type: "thread.event",
    threadId: "thr_test",
    event: { type: "text_delta", text: "Hello " },
  };
  socket.emit("message", { data: JSON.stringify(delta) });
  socket.emit("close");

  await watching;
  assert.equal(stdout, "Hello world\n");
});

test("watch reconciles a fully missed answer after a late subscription terminal event", async () => {
  let requestCount = 0;
  const client = new Client("http://ff.invalid", {
    fetch: async () => Response.json(++requestCount < 3 ? detail("running") : completedDetail("persisted answer")),
  });
  const socket = new FakeSocket();
  let stdout = "";
  const watching = watchThread(client, "thr_test", {
    timeoutMs: 1_000,
    createSocket: () => socket,
    stdout: { write: (chunk) => { stdout += String(chunk); return true; } },
    stderr: { write: () => true },
  });

  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  socket.emit("open");
  acknowledgeSubscription(socket);
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  const ended: ServerEvent = { type: "thread.turn_ended", threadId: "thr_test" };
  socket.emit("message", { data: JSON.stringify(ended) });

  await watching;
  assert.equal(requestCount, 3);
  assert.equal(stdout, "persisted answer\n");
});

test("watch reconciles a persisted tail after a partial stream terminal event", async () => {
  let requestCount = 0;
  const client = new Client("http://ff.invalid", {
    fetch: async () => Response.json(++requestCount < 3 ? detail("running") : completedDetail("Hello world")),
  });
  const socket = new FakeSocket();
  let stdout = "";
  const watching = watchThread(client, "thr_test", {
    timeoutMs: 1_000,
    createSocket: () => socket,
    stdout: { write: (chunk) => { stdout += String(chunk); return true; } },
    stderr: { write: () => true },
  });

  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  socket.emit("open");
  acknowledgeSubscription(socket);
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  const delta: ServerEvent = {
    type: "thread.event",
    threadId: "thr_test",
    event: { type: "text_delta", text: "Hello " },
  };
  socket.emit("message", { data: JSON.stringify(delta) });
  const ended: ServerEvent = { type: "thread.turn_ended", threadId: "thr_test" };
  socket.emit("message", { data: JSON.stringify(ended) });

  await watching;
  assert.equal(requestCount, 3);
  assert.equal(stdout, "Hello world\n");
});

test("watch orders a subscription-gap snapshot before buffered live deltas", async () => {
  let requestCount = 0;
  const gapDetail = detail("running");
  gapDetail.snapshotRevision = 10;
  gapDetail.liveBlocks = [{ type: "text", text: "Hello " }];
  const client = new Client("http://ff.invalid", {
    fetch: async () => {
      requestCount++;
      if (requestCount === 1) return Response.json(detail("running"));
      if (requestCount === 2) return Response.json(gapDetail);
      return Response.json(completedDetail("Hello world"));
    },
  });
  const socket = new FakeSocket();
  let stdout = "";
  const watching = watchThread(client, "thr_test", {
    timeoutMs: 1_000,
    createSocket: () => socket,
    stdout: { write: (chunk) => { stdout += String(chunk); return true; } },
    stderr: { write: () => true },
  });

  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  socket.emit("open");
  acknowledgeSubscription(socket);
  const delta: ServerEvent = {
    type: "thread.event",
    threadId: "thr_test",
    revision: 11,
    event: { type: "text_delta", text: "world" },
  };
  socket.emit("message", { data: JSON.stringify(delta) });
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  assert.equal(stdout, "Hello world");
  const ended: ServerEvent = { type: "thread.turn_ended", threadId: "thr_test", revision: 12 };
  socket.emit("message", { data: JSON.stringify(ended) });

  await watching;
  assert.equal(stdout, "Hello world\n");
});

test("watch terminal reconciliation restores a missed prefix and wins over an older gap request", async () => {
  let requestCount = 0;
  let resolveGap!: (response: Response) => void;
  const gapResponse = new Promise<Response>((resolvePromise) => { resolveGap = resolvePromise; });
  const client = new Client("http://ff.invalid", {
    fetch: async () => {
      requestCount++;
      if (requestCount === 1) return Response.json(detail("running"));
      if (requestCount === 2) return gapResponse;
      return Response.json(completedDetail("Hello world"));
    },
  });
  const socket = new FakeSocket();
  let stdout = "";
  const watching = watchThread(client, "thr_test", {
    timeoutMs: 1_000,
    createSocket: () => socket,
    stdout: { write: (chunk) => { stdout += String(chunk); return true; } },
    stderr: { write: () => true },
  });

  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  socket.emit("open");
  acknowledgeSubscription(socket);
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  const delta: ServerEvent = {
    type: "thread.event",
    threadId: "thr_test",
    event: { type: "text_delta", text: "world" },
  };
  socket.emit("message", { data: JSON.stringify(delta) });
  assert.equal(stdout, "", "suffix must stay buffered until the subscription-gap snapshot resolves");
  const ended: ServerEvent = { type: "thread.turn_ended", threadId: "thr_test" };
  socket.emit("message", { data: JSON.stringify(ended) });

  await watching;
  resolveGap(Response.json(completedDetail("Hello world")));
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  assert.equal(requestCount, 3);
  assert.equal(stdout, "Hello world\n");
});

test("parser supports -- and rejects unknown or duplicate flags", () => {
  const parsed = parse(["thread", "send", "thr_test", "--request-id=req_1", "--", "--fix", "-n"]);
  assert.deepEqual(parsed.words, ["thread", "send", "thr_test", "--fix", "-n"]);
  assert.equal(parsed.flags.get("request-id"), "req_1");

  assert.throws(() => parse(["status", "--watc", "value"]), /Unknown flag --watc/);
  assert.throws(() => parse(["status", "--json", "--json"]), /may only be specified once/);
  assert.throws(() => parse(["--help", "-h"]), /may only be specified once/);
});

test("CLI rejects a known flag when the command does not use it", async () => {
  const errors: string[] = [];
  const exitCode = await runCli(["status", "--project", "proj_test"], (message) => errors.push(message));
  assert.equal(exitCode, 1);
  assert.match(errors.join("\n"), /--project is not valid for status/);
});

test("project and thread list forward bounded opaque pagination", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const paths: string[] = [];
  globalThis.fetch = async (input) => {
    paths.push(String(input));
    return Response.json({ projects: [], threads: [], page: { limit: 25, hasMore: false } });
  };
  console.log = () => undefined;
  t.after(() => {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  });

  await main(["project", "list", "--limit", "25", "--cursor", "opaque+/=", "--json"]);
  await main(["thread", "list", "--project", "proj /one", "--limit", "50", "--cursor", "next==", "--json"]);
  assert.deepEqual(paths, [
    "http://127.0.0.1:45991/api/projects?limit=25&cursor=opaque%2B%2F%3D",
    "http://127.0.0.1:45991/api/threads?projectId=proj+%2Fone&limit=50&cursor=next%3D%3D",
  ]);

  const errors: string[] = [];
  assert.equal(await runCli(["project", "list", "--limit", "201"], (message) => errors.push(message)), 1);
  assert.match(errors.join("\n"), /integer between 1 and 200/);
});

test("CLI reports command failures and returns a nonzero exit code", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("broken", { status: 200 });
  t.after(() => { globalThis.fetch = originalFetch; });
  const errors: string[] = [];
  const exitCode = await runCli(["status"], (message) => errors.push(message));
  assert.equal(exitCode, 1);
  assert.match(errors.join("\n"), /invalid JSON/);
});

test("thread create and send include stable client request ids", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = async (input, init) => {
    requests.push({
      path: String(input),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    if (String(input).endsWith("/api/threads")) {
      return Response.json({ thread: { id: "thr_created" }, created: true }, { status: 201 });
    }
    return Response.json({ message: { id: "msg_created" }, started: false }, { status: 202 });
  };
  console.log = () => undefined;
  t.after(() => {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  });

  await main(["thread", "new", "--project", "proj_test", "--request-id", "create-stable", "--json"]);
  await main(["thread", "send", "thr_created", "hello", "--request-id", "send-stable", "--json"]);
  assert.equal(requests[0]?.body.clientRequestId, "create-stable");
  assert.equal(requests[1]?.body.clientMessageId, "send-stable");
});
