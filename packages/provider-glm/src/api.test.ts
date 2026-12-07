import assert from "node:assert/strict";
import test from "node:test";
import { createChatCompletion, type CompletionRequest, type CompletionTimeouts, type FetchLike, type StreamedCompletion } from "./api.js";

const request: CompletionRequest = {
  model: "glm-test",
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  maxTokens: 1024,
  thinking: true,
  reasoningEffort: "default",
  requestId: "request-test",
};

test("DONE completes and cancels an SSE response that never closes", async () => {
  let cancelled = false;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
      value.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"finished"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
    },
    cancel() { cancelled = true; return new Promise(() => {}); },
  }), { headers: { "content-type": "text/event-stream" } });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      run(response),
      new Promise<string>((resolve) => { timer = setTimeout(() => resolve("waited for EOF"), 40); }),
    ]);
    assert.notEqual(result, "waited for EOF");
    assert.equal(cancelled, true);
    assert.equal((result as { content: string }).content, "finished");
  } finally {
    clearTimeout(timer);
    if (!cancelled) controller.close();
  }
});

test("DONE ignores trailing events while retaining earlier usage and fragmented tools", async () => {
  const chunks = [
    { choices: [{ delta: { reasoning_content: "reason", tool_calls: [{ index: 0, id: "tool-1", function: { name: "read_file", arguments: '{"path":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] }, finish_reason: "tool_calls" }] },
    { choices: [], usage: { prompt_tokens: 8, completion_tokens: 3 } },
  ];
  const raw = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join("") + "data: [DONE]\r\n\r\ndata: malformed-after-terminal\r\n\r\n";
  const result = await run(new Response(raw, { headers: { "content-type": "text/event-stream" } }));
  assert.equal(result.reasoningContent, "reason");
  assert.equal(result.finishReason, "tool_calls");
  assert.equal(result.usage?.inputTokens, 8);
  assert.deepEqual(result.toolCalls[0], { id: "tool-1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } });
});

test("first-byte deadline aborts a stuck fetch once and cancels any late response", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let resolveFetch!: (response: Response) => void;
  let calls = 0;
  let requestSignal: AbortSignal | null | undefined;
  const completion = requestWith((_input, init) => {
    calls++;
    requestSignal = init?.signal;
    return new Promise((resolve) => { resolveFetch = resolve; });
  }, { firstByteMs: 20, idleMs: 10 });
  const rejected = assert.rejects(completion, { name: "GlmApiTimeoutError", message: /first byte.*20ms.*not retried/u });
  t.mock.timers.tick(20);
  await rejected;
  assert.equal(calls, 1);
  assert.equal(requestSignal?.aborted, true);
  let cancelled = false;
  resolveFetch(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  await flushPromises();
  assert.equal(cancelled, true);
});

test("response headers and zero-length chunks do not satisfy the first-byte deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let cancelled = false;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array()); },
    cancel() { cancelled = true; },
  }), { headers: { "content-type": "text/event-stream" } });
  const rejected = assert.rejects(run(response, { firstByteMs: 20, idleMs: 10 }), /first byte.*20ms/u);
  await flushPromises();
  t.mock.timers.tick(20);
  await rejected;
  assert.equal(cancelled, true);
});

test("idle deadline preserves delivered deltas and cancels a stalled SSE reader", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let cancelled = false;
  const deltas: string[] = [];
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')); },
    cancel() { cancelled = true; return new Promise(() => {}); },
  }), { headers: { "content-type": "text/event-stream" } });
  const rejected = assert.rejects(requestWith(async () => response, { firstByteMs: 40, idleMs: 20 }, undefined, (text) => deltas.push(text)), /next response bytes.*20ms/u);
  await flushPromises();
  t.mock.timers.tick(20);
  await rejected;
  assert.deepEqual(deltas, ["partial"]);
  assert.equal(cancelled, true);
});

test("wire progress refreshes inactivity without imposing a whole-response deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({ start(value) { controller = value; } }), { headers: { "content-type": "text/event-stream" } });
  const completion = run(response, { firstByteMs: 10, idleMs: 10 });
  await flushPromises();
  for (let index = 0; index < 5; index++) {
    t.mock.timers.tick(9);
    controller.enqueue(new TextEncoder().encode(": heartbeat\n\n"));
    await flushPromises();
  }
  controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ready"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
  assert.equal((await completion).content, "ready");
});

test("external abort settles a fetch that ignores its signal without retry", async () => {
  const abort = new AbortController();
  let calls = 0;
  let requestSignal: AbortSignal | null | undefined;
  const completion = requestWith((_input, init) => {
    calls++;
    requestSignal = init?.signal;
    return new Promise(() => {});
  }, undefined, abort.signal);
  const rejected = assert.rejects(completion, { name: "AbortError" });
  abort.abort();
  await rejected;
  assert.equal(calls, 1);
  assert.equal(requestSignal?.aborted, true);
});

test("external abort settles a blocked read even when reader cancellation never resolves", async () => {
  const abort = new AbortController();
  let cancelled = false;
  const response = new Response(new ReadableStream({ cancel() { cancelled = true; return new Promise(() => {}); } }), { headers: { "content-type": "text/event-stream" } });
  const rejected = assert.rejects(run(response, undefined, abort.signal), { name: "AbortError" });
  await flushPromises();
  abort.abort();
  await rejected;
  assert.equal(cancelled, true);
});

test("JSON and HTTP error bodies share the bounded response inactivity contract", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const status of [200, 503]) {
    let cancelled = false;
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("{")); },
      cancel() { cancelled = true; },
    }), { status, headers: { "content-type": "application/json" } });
    const rejected = assert.rejects(run(response, { firstByteMs: 40, idleMs: 20 }), /next response bytes.*20ms/u);
    await flushPromises();
    t.mock.timers.tick(20);
    await rejected;
    assert.equal(cancelled, true);
  }
});

test("completed requests remove their deadline and external abort listener", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const abort = new AbortController();
  let requestSignal: AbortSignal | null | undefined;
  await requestWith(async (_input, init) => {
    requestSignal = init?.signal;
    return sseWithDone([{ choices: [{ delta: { content: "ok" } }] }]);
  }, { firstByteMs: 20, idleMs: 10 }, abort.signal);
  t.mock.timers.tick(1000);
  abort.abort();
  assert.equal(requestSignal?.aborted, false);
});

test("invalid deadlines and an already-aborted caller never invoke fetch", async () => {
  let calls = 0;
  const fetch: FetchLike = async () => { calls++; return sseWithDone([]); };
  await assert.rejects(requestWith(fetch, { firstByteMs: 0 }), /deadlines must/u);
  await assert.rejects(requestWith(fetch, { idleMs: Infinity }), /deadlines must/u);
  await assert.rejects(requestWith(fetch, undefined, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(calls, 0);
});

test("rejects a clean SSE EOF without the provider terminal marker", async () => {
  const response = sseWithoutDone([
    { choices: [{ delta: { content: "partial" }, finish_reason: "stop" }] },
  ]);

  await assert.rejects(run(response), /ended before its \[DONE\] marker/u);
});

test("bounds an unterminated SSE event buffer", async () => {
  const response = new Response(`data: ${"x".repeat(2 * 1024 * 1024 + 1)}`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });

  await assert.rejects(run(response), /SSE event buffer exceeded/u);
});

test("bounds aggregate streamed response text", async () => {
  const piece = "x".repeat(70_000);
  const chunks = Array.from({ length: 16 }, () => ({ choices: [{ delta: { content: piece } }] }));
  const response = sseWithDone(chunks);

  await assert.rejects(run(response), /response text exceeded/u);
});

test("bounds streamed tool arguments before parsing or execution", async () => {
  const response = sseWithDone([
    {
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: "oversized-tool",
            type: "function",
            function: { name: "read_file", arguments: "x".repeat(512 * 1024 + 1) },
          }],
        },
        finish_reason: "tool_calls",
      }],
    },
  ]);

  await assert.rejects(run(response), /tool arguments exceeded/u);
});

test("bounds non-streaming response bodies", async () => {
  const response = new Response("x".repeat(8 * 1024 * 1024 + 1), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

  await assert.rejects(run(response), /response exceeded the 8388608-byte limit/u);
});

async function flushPromises(): Promise<void> {
  for (let index = 0; index < 12; index++) await Promise.resolve();
}

async function run(response: Response, timeouts?: CompletionTimeouts, signal?: AbortSignal): Promise<StreamedCompletion> {
  return requestWith(async () => response, timeouts, signal);
}

async function requestWith(fetch: FetchLike, timeouts?: CompletionTimeouts, signal = new AbortController().signal, onText: (text: string) => void = () => {}): Promise<StreamedCompletion> {
  return createChatCompletion(
    fetch,
    "https://api.z.ai/api/coding/paas/v4",
    "test-key",
    request,
    signal,
    onText,
    () => {},
    timeouts,
  );
}

function sseWithDone(chunks: unknown[]): Response {
  return new Response(
    `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function sseWithoutDone(chunks: unknown[]): Response {
  return new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}
