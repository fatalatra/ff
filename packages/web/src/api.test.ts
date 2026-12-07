import assert from "node:assert/strict";
import test from "node:test";
import { API_RESPONSE_BYTE_LIMIT, api, ApiError, ApiTransportError, request, subscribeApiConnection } from "./api.js";

test("provider connection API keeps the credential input-only and uses a bounded verification request", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ path: string; method?: string; body?: unknown }> = [];
  globalThis.fetch = (async (path: string | URL | Request, init?: RequestInit) => {
    requests.push({ path: String(path), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return Response.json(init?.method === "POST"
      ? { connection: { providerId: "glm", displayName: "GLM Coding Plan", authKind: "api_key", connected: true, credentialStorage: "system_keychain" } }
      : { connections: [] });
  }) as typeof fetch;
  try {
    await api.providerConnections();
    await api.saveProviderConnection({ providerId: "glm", apiKey: "test-credential" });
    assert.deepEqual(requests, [
      { path: "/api/provider-connections", method: "GET", body: undefined },
      { path: "/api/provider-connections", method: "POST", body: { providerId: "glm", apiKey: "test-credential" } },
    ]);
  } finally { globalThis.fetch = originalFetch; }
});

test("immediate delivery uses one atomic endpoint and keeps exact body and replay id", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ path: string; method?: string; body: unknown }> = [];
  globalThis.fetch = (async (path: string | URL | Request, init?: RequestInit) => {
    requests.push({ path: String(path), method: init?.method, body: JSON.parse(String(init?.body)) });
    return Response.json({ message: { id: "message-now" }, started: true });
  }) as typeof fetch;
  try {
    await api.sendNow("thread/one", "new instruction", ["/repo/file.ts"], "stable-now-id");
    await api.sendNow("thread/one", "new instruction", ["/repo/file.ts"], "stable-now-id");
    assert.equal(requests.length, 2, "no client-side stop or queue request");
    assert.deepEqual(requests[0], {
      path: "/api/threads/thread%2Fone/messages/now",
      method: "POST",
      body: { text: "new instruction", files: ["/repo/file.ts"], clientMessageId: "stable-now-id" },
    });
    assert.deepEqual(requests[1], requests[0]);
  } finally { globalThis.fetch = originalFetch; }
});

test("editing a sent message uses its tail CAS and preserves the retry identity", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ path: string; method?: string; body: unknown }> = [];
  globalThis.fetch = (async (path: string | URL | Request, init?: RequestInit) => {
    requests.push({ path: String(path), method: init?.method, body: JSON.parse(String(init?.body)) });
    return Response.json({ message: { id: "message-edited" }, started: true }, { status: 202 });
  }) as typeof fetch;
  try {
    const body = { text: "new instruction", expectedSequence: 42, clientMessageId: "stable-edit-id" };
    await api.editMessage("thread/one", "message/one", body);
    await api.editMessage("thread/one", "message/one", body);
    assert.deepEqual(requests, [
      { path: "/api/threads/thread%2Fone/messages/message%2Fone/edit", method: "POST", body },
      { path: "/api/threads/thread%2Fone/messages/message%2Fone/edit", method: "POST", body },
    ]);
  } finally { globalThis.fetch = originalFetch; }
});

test("navigation organization uses revisioned section and complete layout routes", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ path: string; method?: string; body?: unknown }> = [];
  globalThis.fetch = (async (path: string | URL | Request, init?: RequestInit) => {
    requests.push({ path: String(path), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return Response.json({ revision: 3, sections: [], assignments: [] });
  }) as typeof fetch;
  try {
    await api.navigation();
    await api.createNavigationSection({ expectedRevision: 3, name: "Срочное" });
    await api.updateNavigationSection("navsec/a", { expectedRevision: 3, name: "Позже" });
    await api.updateNavigationLayout({ expectedRevision: 3, sectionIds: ["navsec/a"], assignments: [] });
    await api.deleteNavigationSection("navsec/a", { expectedRevision: 3 });
    assert.deepEqual(requests, [
      { path: "/api/navigation", method: "GET", body: undefined },
      { path: "/api/navigation/sections", method: "POST", body: { expectedRevision: 3, name: "Срочное" } },
      { path: "/api/navigation/sections/navsec%2Fa", method: "PATCH", body: { expectedRevision: 3, name: "Позже" } },
      { path: "/api/navigation/layout", method: "PUT", body: { expectedRevision: 3, sectionIds: ["navsec/a"], assignments: [] } },
      { path: "/api/navigation/sections/navsec%2Fa", method: "DELETE", body: { expectedRevision: 3 } },
    ]);
  } finally { globalThis.fetch = originalFetch; }
});

test("local API requests abort instead of leaving action state pending forever", async () => {
  const originalFetch = globalThis.fetch;
  const states: string[] = [];
  const unsubscribe = subscribeApiConnection((state) => states.push(state));
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) reject(signal.reason);
    else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  })) as typeof fetch;

  try {
    await assert.rejects(request("GET", "/api/never-responds", undefined, 5), (cause: unknown) => {
      return cause instanceof DOMException && cause.name === "TimeoutError";
    });
    assert.deepEqual(states, [], "a route timeout alone is not proof that REST is offline");
  } finally {
    unsubscribe();
    globalThis.fetch = originalFetch;
  }
});

test("a timed-out dedicated status probe marks REST offline", async () => {
  const originalFetch = globalThis.fetch;
  const states: string[] = [];
  const unsubscribe = subscribeApiConnection((state) => states.push(state));
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) reject(signal.reason);
    else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  })) as typeof fetch;
  try {
    await assert.rejects(request("GET", "/api/status", undefined, 5), (cause: unknown) => (
      cause instanceof DOMException && cause.name === "TimeoutError"
    ));
    assert.deepEqual(states, ["offline"]);
  } finally { unsubscribe(); globalThis.fetch = originalFetch; }
});

test("an old status timeout cannot override a newer successful request", async () => {
  const originalFetch = globalThis.fetch;
  const states: string[] = [];
  const unsubscribe = subscribeApiConnection((state) => states.push(state));
  let rejectStatus: ((cause: unknown) => void) | undefined;
  globalThis.fetch = ((path: string | URL | Request) => String(path) === "/api/status"
    ? new Promise<Response>((_resolve, reject) => { rejectStatus = reject; })
    : Promise.resolve(Response.json({ projects: [] }))) as typeof fetch;
  try {
    const status = request("GET", "/api/status");
    await request("GET", "/api/projects");
    rejectStatus?.(new DOMException("Status probe expired", "TimeoutError"));
    await assert.rejects(status);
    assert.deepEqual(states, ["online"]);
  } finally { unsubscribe(); globalThis.fetch = originalFetch; }
});

test("structured HTTP errors keep REST online", async () => {
  const originalFetch = globalThis.fetch;
  const states: string[] = [];
  const unsubscribe = subscribeApiConnection((state) => states.push(state));
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: "Unavailable" }), {
    status: 503,
    headers: { "content-type": "application/json" },
  })) as typeof fetch;
  try {
    await assert.rejects(request("GET", "/api/status"));
    assert.deepEqual(states, ["online"]);
  } finally {
    unsubscribe();
    globalThis.fetch = originalFetch;
  }
});

test("proxy failures and malformed representations never report ff online or confirm a rejected write", async () => {
  const originalFetch = globalThis.fetch;
  const cases = [
    { status: 500, text: "", contentType: undefined },
    { status: 500, text: "connect ECONNREFUSED 127.0.0.1", contentType: "text/plain" },
    { status: 502, text: "<html>Bad gateway</html>", contentType: "text/html" },
    { status: 200, text: "<html>Vite fallback</html>", contentType: "text/html" },
    { status: 200, text: "not JSON", contentType: "application/json" },
    { status: 200, text: "", contentType: "application/json" },
    { status: 200, text: "null", contentType: "application/json" },
    { status: 200, text: '"OK"', contentType: "application/json" },
    { status: 404, text: '{"message":"Unknown proxy route"}', contentType: "application/json" },
    { status: 503, text: "[]", contentType: "application/json" },
  ];
  try {
    for (const sample of cases) {
      const states: string[] = [];
      const unsubscribe = subscribeApiConnection((state) => states.push(state));
      globalThis.fetch = (async () => new Response(sample.text, {
        status: sample.status,
        headers: sample.contentType ? { "content-type": sample.contentType } : undefined,
      })) as typeof fetch;
      try {
        await assert.rejects(request("POST", "/api/threads/test/messages", { text: "Keep my draft" }), (cause: unknown) => (
          cause instanceof ApiTransportError
          && !(cause instanceof ApiError)
          && cause.status === sample.status
          && cause.path === "/api/threads/test/messages"
          && cause.code === "invalid_api_response"
          && !cause.message.includes("<html>")
        ));
        assert.deepEqual(states, ["offline"], JSON.stringify(sample));
      } finally { unsubscribe(); }
    }
  } finally { globalThis.fetch = originalFetch; }
});

test("confirmed JSON API rejections retain status, code, body, path and online state", async () => {
  const originalFetch = globalThis.fetch;
  const states: string[] = [];
  const unsubscribe = subscribeApiConnection((state) => states.push(state));
  const errorBody = { error: "Request cannot run", code: "checkout_busy", threadId: "thr_owner" };
  try {
    for (const status of [400, 404, 409, 422, 500, 503]) {
      globalThis.fetch = (async () => new Response(JSON.stringify(errorBody), {
        status, headers: { "content-type": "application/json; charset=utf-8" },
      })) as typeof fetch;
      await assert.rejects(request("POST", "/api/action", {}), (cause: unknown) => (
        cause instanceof ApiError
        && cause.status === status
        && cause.code === "checkout_busy"
        && cause.message === errorBody.error
        && cause.path === "/api/action"
        && JSON.stringify(cause.body) === JSON.stringify(errorBody)
      ));
    }
    assert.deepEqual(states, Array(6).fill("online"));
  } finally { unsubscribe(); globalThis.fetch = originalFetch; }
});

test("receiving JSON headers alone does not report online before the response is decoded", async () => {
  const originalFetch = globalThis.fetch;
  const states: string[] = [];
  const unsubscribe = subscribeApiConnection((state) => states.push(state));
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({ start(next) { controller = next; } });
  globalThis.fetch = (async () => new Response(body, {
    status: 200, headers: { "content-type": "application/json" },
  })) as typeof fetch;
  try {
    const pending = request("GET", "/api/status");
    await Promise.resolve();
    assert.deepEqual(states, []);
    controller?.enqueue(new TextEncoder().encode('{"ok":true}'));
    controller?.close();
    assert.deepEqual(await pending, { ok: true });
    assert.deepEqual(states, ["online"]);
  } finally { unsubscribe(); globalThis.fetch = originalFetch; }
});

test("a broken response stream reports offline without a transient online event", async () => {
  const originalFetch = globalThis.fetch;
  const states: string[] = [];
  const unsubscribe = subscribeApiConnection((state) => states.push(state));
  const streamFailure = new TypeError("Connection terminated while reading the response");
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"partial":')); },
    pull(controller) { controller.error(streamFailure); },
  });
  globalThis.fetch = (async () => new Response(body, {
    status: 200, headers: { "content-type": "application/json" },
  })) as typeof fetch;
  try {
    await assert.rejects(request("GET", "/api/status"), (cause) => cause === streamFailure);
    assert.deepEqual(states, ["offline"]);
  } finally { unsubscribe(); globalThis.fetch = originalFetch; }
});

test("declared oversized responses fail fast and cancel without guessing the connection state", async () => {
  const originalFetch = globalThis.fetch;
  const states: string[] = [];
  const unsubscribe = subscribeApiConnection((state) => states.push(state));
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode("{}")); },
    cancel() { cancelled = true; },
  });
  globalThis.fetch = (async () => new Response(body, {
    status: 200,
    headers: { "content-type": "application/json", "content-length": String(API_RESPONSE_BYTE_LIMIT + 1) },
  })) as typeof fetch;

  try {
    await assert.rejects(request("GET", "/api/oversized-declared"), (cause: unknown) => {
      return cause instanceof ApiError
        && cause.status === 502
        && cause.code === "response_too_large"
        && cause.path === "/api/oversized-declared"
        && cause.message.includes("8 МиБ");
    });
    await Promise.resolve();
    assert.equal(cancelled, true);
    assert.deepEqual(states, [], "an unread response proves neither a valid API reply nor an outage");
  } finally {
    unsubscribe();
    globalThis.fetch = originalFetch;
  }
});

test("chunked responses enforce the actual byte cap and cancel on overflow", async () => {
  const originalFetch = globalThis.fetch;
  let cancelled = false;
  let chunk = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunk += 1;
      if (chunk === 1) controller.enqueue(new Uint8Array(API_RESPONSE_BYTE_LIMIT));
      else if (chunk === 2) controller.enqueue(new Uint8Array([0x20]));
    },
    cancel() { cancelled = true; },
  });
  globalThis.fetch = (async () => new Response(body, { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;

  try {
    await assert.rejects(request("GET", "/api/oversized-chunked"), (cause: unknown) => (
      cause instanceof ApiError && cause.status === 502 && cause.code === "response_too_large"
    ));
    await Promise.resolve();
    assert.equal(cancelled, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("streaming UTF-8 decoding preserves characters split across chunk boundaries", async () => {
  const originalFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  const chunks = [
    encoder.encode('{"value":"'),
    encoder.encode("😀").slice(0, 2),
    encoder.encode("😀").slice(2),
    encoder.encode('"}'),
  ];
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks[index++];
      if (next) controller.enqueue(next);
      else controller.close();
    },
  });
  globalThis.fetch = (async () => new Response(body, { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;

  try {
    assert.deepEqual(await request("GET", "/api/unicode"), { value: "😀" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("bounded reader preserves empty 204 and ordinary structured errors", async () => {
  const originalFetch = globalThis.fetch;
  const responses = [
    new Response(null, { status: 204 }),
    new Response(JSON.stringify({ error: "Invalid input", code: "invalid_input" }), {
      status: 422,
      headers: { "content-type": "application/json" },
    }),
  ];
  globalThis.fetch = (async () => responses.shift()!) as typeof fetch;

  try {
    assert.equal(await request<void>("DELETE", "/api/item"), undefined);
    await assert.rejects(request("POST", "/api/item", {}), (cause: unknown) => (
      cause instanceof ApiError
        && cause.status === 422
        && cause.code === "invalid_input"
        && cause.message === "Invalid input"
    ));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("an older network failure cannot overwrite a newer successful connection result", async () => {
  const originalFetch = globalThis.fetch;
  const states: string[] = [];
  const unsubscribe = subscribeApiConnection((state) => states.push(state));
  let rejectOlder: ((cause: unknown) => void) | undefined;
  let call = 0;
  globalThis.fetch = (() => {
    call += 1;
    if (call === 1) return new Promise<Response>((_resolve, reject) => { rejectOlder = reject; });
    return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
  }) as typeof fetch;
  try {
    const older = request("GET", "/api/slow");
    await request("GET", "/api/status");
    rejectOlder?.(new TypeError("Failed to fetch"));
    await assert.rejects(older);
    assert.deepEqual(states, ["online"]);
  } finally {
    unsubscribe();
    globalThis.fetch = originalFetch;
  }
});

test("an older proxy failure cannot overwrite a newer successful API response", async () => {
  const originalFetch = globalThis.fetch;
  const states: string[] = [];
  const unsubscribe = subscribeApiConnection((state) => states.push(state));
  let resolveOlder: ((response: Response) => void) | undefined;
  let call = 0;
  globalThis.fetch = (() => ++call === 1
    ? new Promise<Response>((resolve) => { resolveOlder = resolve; })
    : Promise.resolve(Response.json({ ok: true }))) as typeof fetch;
  try {
    const older = request("GET", "/api/slow");
    await request("GET", "/api/status");
    resolveOlder?.(new Response("Bad gateway", { status: 502 }));
    await assert.rejects(older, ApiTransportError);
    assert.deepEqual(states, ["online"]);
  } finally { unsubscribe(); globalThis.fetch = originalFetch; }
});

test("an older success or API rejection cannot overwrite a newer offline result", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const response of [Response.json({ ok: true }), new Response(null, { status: 204 }), Response.json({ error: "Busy" }, { status: 409 })]) {
      const states: string[] = [];
      const unsubscribe = subscribeApiConnection((state) => states.push(state));
      let resolveOlder: ((response: Response) => void) | undefined;
      let call = 0;
      globalThis.fetch = (() => ++call === 1
        ? new Promise<Response>((resolve) => { resolveOlder = resolve; })
        : Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch;
      try {
        const older = request("GET", "/api/slow");
        await assert.rejects(request("GET", "/api/status"));
        resolveOlder?.(response);
        if (response.ok) await older;
        else await assert.rejects(older, ApiError);
        assert.deepEqual(states, ["offline"]);
      } finally { unsubscribe(); }
    }
  } finally { globalThis.fetch = originalFetch; }
});

test("native picker and reveal helpers call the loopback-only system routes with exact bodies", async () => {
  const originalFetch = globalThis.fetch;
  const calls: { path: string; method?: string; body?: BodyInit | null }[] = [];
  const responses = [
    { status: "selected", path: "/work/project" },
    { status: "selected", paths: ["/work/project/src/app.ts"] },
    { ok: true },
    { ok: true },
  ];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ path: String(input), method: init?.method, body: init?.body });
    return new Response(JSON.stringify(responses.shift()), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    assert.deepEqual(await api.pickDirectory(), { status: "selected", path: "/work/project" });
    assert.deepEqual(await api.pickFiles("env_1"), { status: "selected", paths: ["/work/project/src/app.ts"] });
    assert.deepEqual(await api.revealPath("/work/project"), { ok: true });
    assert.deepEqual(await api.revealPath("./src/app.ts", "env_1"), { ok: true });
    assert.deepEqual(calls.map(({ path, method }) => ({ path, method })), [
      { path: "/api/system/pick-directory", method: "POST" },
      { path: "/api/system/pick-files", method: "POST" },
      { path: "/api/system/reveal-path", method: "POST" },
      { path: "/api/system/reveal-path", method: "POST" },
    ]);
    assert.equal(calls[0]?.body, undefined);
    assert.equal(calls[1]?.body, JSON.stringify({ environmentId: "env_1" }));
    assert.equal(calls[2]?.body, JSON.stringify({ path: "/work/project" }));
    assert.equal(calls[3]?.body, JSON.stringify({ path: "./src/app.ts", environmentId: "env_1" }));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("project and thread list helpers encode bounded keyset pagination", async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return Response.json({ projects: [], threads: [], environments: [], page: { limit: 25, hasMore: false }, threadPage: { limit: 25, hasMore: false } });
  }) as typeof fetch;

  try {
    await api.projects({ limit: 25, cursor: "opaque+/=" });
    await api.threads("proj /one", { limit: 50, cursor: "next==" });
    await api.project("proj /one", { limit: 75, cursor: "detail==" });
    assert.deepEqual(calls, [
      "/api/projects?cursor=opaque%2B%2F%3D&limit=25",
      "/api/threads?projectId=proj+%2Fone&cursor=next%3D%3D&limit=50",
      "/api/projects/proj%20%2Fone?cursor=detail%3D%3D&limit=75",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("title search encodes literal Unicode queries and returns hasMore without a fabricated cursor", async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return Response.json({ threads: [], page: { limit: 2, hasMore: true } });
  }) as typeof fetch;
  try {
    const response = await api.searchThreads("proj /one", "Ёжик %_\\", 2);
    assert.deepEqual(response.page, { limit: 2, hasMore: true });
    const url = new URL(calls[0]!, "http://localhost");
    assert.equal(url.pathname, "/api/threads");
    assert.equal(url.searchParams.get("projectId"), "proj /one");
    assert.equal(url.searchParams.get("q"), "Ёжик %_\\");
    assert.equal(url.searchParams.get("limit"), "2");
    assert.equal(url.searchParams.has("cursor"), false);
    await api.searchThreads("proj_1", "older");
    assert.equal(calls[1], "/api/threads?projectId=proj_1&q=older");
  } finally { globalThis.fetch = originalFetch; }
});

test("team context helper preserves encoded thread identity and optional bound", async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  const selected = {
    id: "thr /one",
    projectId: "proj_1",
    environmentId: "env_1",
    mode: "child",
    title: "Selected",
    providerId: "fake",
    model: "fake-1",
    permissionMode: "ask",
    status: "idle",
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return Response.json({
      selected,
      ancestors: [],
      threads: [selected],
      limit: 25,
      complete: true,
      hasMore: false,
    });
  }) as typeof fetch;

  try {
    assert.equal((await api.teamContext("thr /one", 25)).selected.id, "thr /one");
    assert.equal((await api.teamContext("thr /one")).complete, true);
    assert.deepEqual(calls, [
      "/api/threads/thr%20%2Fone/team-context?limit=25",
      "/api/threads/thr%20%2Fone/team-context",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("diff helper preserves the daemon truncation contract", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    diff: "partial diff\n[ff: git diff truncated to fit the local API response limit]\n",
    path: "/work/project",
    truncated: true,
  }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })) as typeof fetch;

  try {
    assert.deepEqual(await api.diff("thr_1"), {
      diff: "partial diff\n[ff: git diff truncated to fit the local API response limit]\n",
      path: "/work/project",
      truncated: true,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("diff helper encodes an optional typed review scope without changing the legacy route", async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(JSON.stringify({
      diff: "diff --git a/file.ts b/file.ts\n",
      path: "/work/project",
      truncated: false,
      scope: "branch",
      availability: "available",
      baseRevision: "a".repeat(40),
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const scoped = await api.diff("thr /one", "branch");
    await api.diff("thr /one");
    assert.equal(scoped.scope, "branch");
    assert.equal(scoped.availability, "available");
    assert.equal(scoped.baseRevision, "a".repeat(40));
    assert.deepEqual(calls, [
      "/api/threads/thr%20%2Fone/diff?scope=branch",
      "/api/threads/thr%20%2Fone/diff",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("follow-up queue helpers preserve thread/item routing and idempotency bodies", async () => {
  const originalFetch = globalThis.fetch;
  const calls: { path: string; method?: string; body?: BodyInit | null }[] = [];
  const queued = { id: "qturn_1", threadId: "thr_1", version: 1, text: "Run tests", clientMessageId: "client_1", status: "pending", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ path: String(input), method: init?.method, body: init?.body });
    if (String(input).endsWith("/edit-lease") && init?.method === "POST") return new Response(JSON.stringify({ queuedTurn: queued, leaseId: "lease_1", expiresAt: "2026-01-01T00:00:30.000Z" }), { status: 200, headers: { "content-type": "application/json" } });
    if (String(input).endsWith("/edit-lease") && init?.method === "DELETE") return new Response(JSON.stringify(queued), { status: 200, headers: { "content-type": "application/json" } });
    if (init?.method === "DELETE") return new Response(JSON.stringify({ queue: [], total: 0, complete: true }), { status: 200, headers: { "content-type": "application/json" } });
    if (init?.method === "GET") return new Response(JSON.stringify({ queue: [queued], total: 1, complete: true }), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify(queued), { status: init?.method === "POST" ? 201 : 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    assert.equal((await api.queuedTurns("thr_1")).queue[0]?.id, "qturn_1");
    assert.equal((await api.enqueue("thr_1", "Run tests", ["/work/a.ts"], "client_1")).id, "qturn_1");
    assert.equal((await api.acquireQueuedTurnEditLease("thr_1", "qturn_1", { expectedVersion: 1, leaseId: "lease_1" })).leaseId, "lease_1");
    assert.equal((await api.updateQueuedTurn("thr_1", "qturn_1", { expectedVersion: 1, editLeaseId: "lease_1", text: "Run all tests" })).id, "qturn_1");
    assert.equal((await api.releaseQueuedTurnEditLease("thr_1", "qturn_1", { leaseId: "lease_1" })).id, "qturn_1");
    assert.deepEqual(await api.deleteQueuedTurn("thr_1", "qturn_1", {
      expectedVersion: 1,
      editLeaseId: "lease_1",
    }), { queue: [], total: 0, complete: true });
    assert.deepEqual(calls.map(({ path, method }) => ({ path, method })), [
      { path: "/api/threads/thr_1/queue", method: "GET" },
      { path: "/api/threads/thr_1/queue", method: "POST" },
      { path: "/api/threads/thr_1/queue/qturn_1/edit-lease", method: "POST" },
      { path: "/api/threads/thr_1/queue/qturn_1", method: "PATCH" },
      { path: "/api/threads/thr_1/queue/qturn_1/edit-lease", method: "DELETE" },
      { path: "/api/threads/thr_1/queue/qturn_1", method: "DELETE" },
    ]);
    assert.equal(calls[1]?.body, JSON.stringify({ text: "Run tests", files: ["/work/a.ts"], clientMessageId: "client_1" }));
    assert.equal(calls[2]?.body, JSON.stringify({ expectedVersion: 1, leaseId: "lease_1" }));
    assert.equal(calls[3]?.body, JSON.stringify({ expectedVersion: 1, editLeaseId: "lease_1", text: "Run all tests" }));
    assert.equal(calls[4]?.body, JSON.stringify({ leaseId: "lease_1" }));
    assert.equal(calls[5]?.body, JSON.stringify({ expectedVersion: 1, editLeaseId: "lease_1" }));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("thread creation forwards the durable request identity for server deduplication", async () => {
  const originalFetch = globalThis.fetch;
  let call: { path: string; method?: string; body?: BodyInit | null } | undefined;
  const thread = {
    id: "thr_created", projectId: "proj_1", environmentId: "env_1", mode: "chief", title: "Audit",
    providerId: "glm", model: "glm-5.3", permissionMode: "read_only", status: "idle",
    usage: { inputTokens: 0, outputTokens: 0 }, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const environment = {
    id: "env_1", projectId: "proj_1", kind: "checkout", path: "/work/project", createdAt: "2026-01-01T00:00:00.000Z",
  };
  globalThis.fetch = (async (requestInput: string | URL | Request, init?: RequestInit) => {
    call = { path: String(requestInput), method: init?.method, body: init?.body };
    return new Response(JSON.stringify({ thread, environment, created: true }), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    await api.createThread({
      projectId: "proj_1",
      providerId: "glm",
      model: "glm-5.3",
      permissionMode: "read_only",
      reasoningEffort: "high",
      mode: "chief",
      isolate: true,
      title: "Audit",
      prompt: "Review the code",
      clientRequestId: "create-1",
    });
    assert.deepEqual(call, {
      path: "/api/threads",
      method: "POST",
      body: JSON.stringify({
        projectId: "proj_1",
        providerId: "glm",
        model: "glm-5.3",
        permissionMode: "read_only",
        reasoningEffort: "high",
        mode: "chief",
        isolate: true,
        title: "Audit",
        prompt: "Review the code",
        clientRequestId: "create-1",
      }),
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("thread fork helper sends optional title and durable request identity to the selected thread", async () => {
  const originalFetch = globalThis.fetch;
  let call: { path: string; method?: string; body?: BodyInit | null } | undefined;
  const thread = {
    id: "thr_branch", projectId: "proj_1", environmentId: "env_1", mode: "chat", title: "Branch",
    providerId: "glm", model: "glm-5.3", permissionMode: "ask", status: "idle",
    usage: { inputTokens: 4, outputTokens: 2 }, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    call = { path: String(input), method: init?.method, body: init?.body };
    return new Response(JSON.stringify({ thread, created: true }), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    assert.deepEqual(await api.forkThread("thr/source", { title: "Branch", clientRequestId: "fork-1" }), { thread, created: true });
    assert.deepEqual(call, {
      path: "/api/threads/thr%2Fsource/fork",
      method: "POST",
      body: JSON.stringify({ title: "Branch", clientRequestId: "fork-1" }),
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("thread history helper encodes bounded cursor pagination", async () => {
  const originalFetch = globalThis.fetch;
  let path: string | undefined;
  globalThis.fetch = (async (input: string | URL | Request) => {
    path = String(input);
    return new Response(JSON.stringify({
      thread: { id: "thr/1" },
      messages: [],
      messagePage: { limit: 100, hasMore: false },
      queue: [],
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    await api.thread("thr/1", { before: 240, limit: 100 });
    assert.equal(path, "/api/threads/thr%2F1?before=240&limit=100");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
