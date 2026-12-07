import assert from "node:assert/strict";
import test from "node:test";
import type { Message, PermissionRequest, QueuedTurn, Thread, ThreadDetail } from "@ff/shared";
import { applyOptimisticSendStatus, applyThreadRealtimeEvent, deleteCollectionKeys, deleteThreadDisabledReason, deriveComposerDispatchState, foreignQueuedTurnEditLeaseExpiry, INITIAL_TRANSCRIPT_WINDOW, mergeMessages, nextForeignQueuedTurnEditLeaseExpiry, omitRecordKeys, reconcileQueuedTurnResponse, releaseQueuedTurnEditLeaseAfterRenewal, replayThreadRealtimeEvents, setPendingFlag, settlePendingOperation, shouldClearSubmittedDraft, shouldClearSubmittedFiles, threadEventsAfterSnapshot, threadSnapshotWasSuperseded, upsertQueuedTurn, visibleTranscriptMessages } from "./app-state.js";
import type { ComposerDispatchInput, ComposerDispatchState, ThreadRealtimeEvent } from "./app-state.js";
import { realtimeReconnectDelay } from "./app-state.js";

test("Live reconnects back off without growing an unbounded retry interval", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 99].map(realtimeReconnectDelay), [1_800, 3_600, 7_200, 14_400, 15_000, 15_000]);
  assert.equal(realtimeReconnectDelay(0), 1_800);
  assert.equal(realtimeReconnectDelay(Number.NaN), 1_800);
});

function thread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thr_a",
    projectId: "proj_a",
    environmentId: "env_a",
    mode: "chat",
    title: "Agent",
    providerId: "glm",
    model: "glm-old",
    permissionMode: "read_only",
    status: "idle",
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: "2026-09-03T12:00:00.000Z",
    updatedAt: "2026-09-03T12:00:01.000Z",
    ...overrides,
  };
}

function message(id: string, createdAt: string, overrides: Partial<Message> = {}): Message {
  return { id, threadId: "thr_a", role: "user", blocks: [{ type: "text", text: id }], createdAt, ...overrides };
}

function queuedTurn(id: string, text: string): QueuedTurn {
  return { id, threadId: "thr_a", version: 1, text, status: "pending", createdAt: "2026-09-03T12:00:03.000Z", updatedAt: "2026-09-03T12:00:03.000Z" };
}

test("queued turns preserve server FIFO and a newer empty snapshot cannot be resurrected", () => {
  const first = queuedTurn("qturn_z", "first");
  const second = queuedTurn("qturn_a", "second");
  assert.deepEqual(upsertQueuedTurn([first], second).map((item) => item.id), ["qturn_z", "qturn_a"]);
  assert.deepEqual(upsertQueuedTurn([first, second], { ...first, text: "edited" }).map((item) => item.id), ["qturn_z", "qturn_a"]);
  assert.deepEqual(reconcileQueuedTurnResponse([], first, true), []);
  assert.equal(reconcileQueuedTurnResponse([{ ...first, text: "newer" }], first, true)[0]?.text, "newer");
  assert.deepEqual(reconcileQueuedTurnResponse([], first, false).map((item) => item.id), ["qturn_z"]);
});

test("foreign queue edit leases disable only until their nearest real expiry", () => {
  const now = Date.parse("2026-09-04T12:00:00.000Z");
  const first = { ...queuedTurn("qturn_1", "first"), editLeaseExpiresAt: "2026-09-04T12:00:20.000Z" };
  const second = { ...queuedTurn("qturn_2", "second"), editLeaseExpiresAt: "2026-09-04T12:00:10.000Z" };
  const expired = { ...queuedTurn("qturn_3", "expired"), editLeaseExpiresAt: "2026-09-04T11:59:59.000Z" };
  const invalid = { ...queuedTurn("qturn_4", "invalid"), editLeaseExpiresAt: "not-a-date" };
  assert.equal(foreignQueuedTurnEditLeaseExpiry(first, undefined, now), now + 20_000);
  assert.equal(foreignQueuedTurnEditLeaseExpiry(first, first.id, now), undefined, "the local editor never locks itself");
  assert.equal(foreignQueuedTurnEditLeaseExpiry(expired, undefined, now), undefined);
  assert.equal(foreignQueuedTurnEditLeaseExpiry(invalid, undefined, now), undefined);
  assert.equal(nextForeignQueuedTurnEditLeaseExpiry([first, second, expired, invalid], undefined, now), now + 10_000);
  assert.equal(nextForeignQueuedTurnEditLeaseExpiry([first, second], second.id, now), now + 20_000);
  assert.equal(nextForeignQueuedTurnEditLeaseExpiry([expired, invalid], undefined, now), undefined);
});

test("queue edit release waits for renewal settlement even when renewal rejects", async () => {
  const events: string[] = [];
  let settleRenewal!: () => void;
  const renewal = new Promise<void>((resolve) => {
    settleRenewal = () => {
      events.push("renew-settled");
      resolve();
    };
  });
  const releasing = releaseQueuedTurnEditLeaseAfterRenewal(renewal, async () => {
    events.push("release");
  });
  await Promise.resolve();
  assert.deepEqual(events, [], "release cannot overtake an accepted renewal request");
  settleRenewal();
  await releasing;
  assert.deepEqual(events, ["renew-settled", "release"]);

  const rejected: string[] = [];
  await releaseQueuedTurnEditLeaseAfterRenewal(Promise.reject(new Error("renew failed")), async () => {
    rejected.push("release");
  });
  assert.deepEqual(rejected, ["release"], "a rejected renewal is still settled and must not suppress release");
});

test("composer dispatch state keeps send, queue, accepted, and ambiguous retry states coherent", () => {
  const base: ComposerDispatchInput = {
    draftPresent: true,
    draftWithinLimit: true,
    detailReady: true,
    providerReady: true,
    archived: false,
    offline: false,
    threadBusy: false,
    sending: false,
    queueing: false,
    transitioning: false,
    deleting: false,
    pickingFiles: false,
    queueSnapshotComplete: true,
    pendingQueueCount: 0,
  };
  const cases: Array<{
    name: string;
    input: Partial<ComposerDispatchInput>;
    expected: Partial<ComposerDispatchState>;
    inline?: RegExp;
    placeholder?: RegExp;
  }> = [
    {
      name: "idle draft sends directly",
      input: {},
      expected: { action: "send", enabled: true, retry: false, readOnly: false, showQueueStatusChip: false },
    },
    {
      name: "empty idle composer explains why send is disabled",
      input: { draftPresent: false },
      expected: { action: "send", enabled: false, disabledReason: "Введите сообщение" },
    },
    {
      name: "file picker blocks an otherwise direct dispatch",
      input: { pickingFiles: true },
      expected: { action: "send", enabled: false, disabledReason: "Дождитесь завершения выбора файлов" },
    },
    {
      name: "busy shared checkout queues a first draft",
      input: { environmentBusyOwner: "Сборка API" },
      expected: { action: "queue", actionLabel: "В очередь", enabled: true },
      inline: /Рабочую копию использует «Сборка API»/u,
      placeholder: /запустится после «Сборка API»/u,
    },
    {
      name: "busy shared checkout keeps a signed queue action before typing",
      input: { draftPresent: false, environmentBusyOwner: "Сборка API" },
      expected: { action: "queue", actionLabel: "В очередь", enabled: false, showQueueStatusChip: false, disabledReason: "Введите следующее сообщение" },
    },
    {
      name: "accepted queue with no new draft becomes a status chip",
      input: { draftPresent: false, pendingQueueCount: 1, environmentBusyOwner: "Сборка API" },
      expected: { action: "queue", enabled: false, showQueueStatusChip: true, statusChipLabel: "В очереди: 1" },
      inline: /Задание принято · автоматически запустится после «Сборка API»/u,
      placeholder: /Задание принято.*Напишите ещё одно/u,
    },
    {
      name: "new draft is visibly appended after accepted work",
      input: { pendingQueueCount: 2, environmentBusyOwner: "Сборка API" },
      expected: { action: "queue", actionLabel: "Добавить в конец · №3", compactActionLabel: "В конец · №3", enabled: true, showQueueStatusChip: false },
    },
    {
      name: "current active turn defaults to interrupt and send now",
      input: { threadBusy: true },
      expected: { action: "send_now", actionLabel: "Отправить сейчас", enabled: true },
      inline: /Текущий ответ будет остановлен.*очередь сохранится/u,
    },
    {
      name: "pending work permits deliberate priority delivery after the workspace frees",
      input: { pendingQueueCount: 1 },
      expected: { action: "send_now", actionLabel: "Отправить сейчас", enabled: true },
      inline: /перед очередью.*сохранятся/u,
    },
    {
      name: "queue remains an explicit non-interrupting option during a turn",
      input: { threadBusy: true, deliveryPreference: "queue", pendingQueueCount: 1 },
      expected: { action: "queue", actionLabel: "Добавить в конец · №2", enabled: true },
    },
    {
      name: "a foreign owner cannot be interrupted by selecting immediate delivery",
      input: { environmentBusyOwner: "Другой агент", deliveryPreference: "send_now" },
      expected: { action: "queue", actionLabel: "В очередь", enabled: true },
    },
    {
      name: "an ambiguous immediate operation retains its endpoint after the turn finishes",
      input: { submittedIntent: "send_now", deliveryPreference: "queue" },
      expected: { action: "send_now", actionLabel: "Повторить отправку", enabled: true, readOnly: true, retry: true },
    },
    {
      name: "an ambiguous immediate operation retains its endpoint despite a foreign lock",
      input: { submittedIntent: "send_now", environmentBusyOwner: "Другой агент" },
      expected: { action: "send_now", enabled: true, readOnly: true, retry: true },
    },
    {
      name: "immediate delivery waits for an explicit stop already in flight",
      input: { threadBusy: true, stopping: true },
      expected: { action: "send_now", enabled: false, disabledReason: "Дождитесь остановки текущего ответа…" },
    },
    {
      name: "ambiguous direct send preserves its exact retry despite a newer queue blocker",
      input: { submittedIntent: "send", pendingQueueCount: 1, environmentBusyOwner: "Другой агент" },
      expected: { action: "send", actionLabel: "Повторить отправку", enabled: true, retry: true, readOnly: true, showQueueStatusChip: false },
      inline: /тот же идентификатор.*не создаст дубль/u,
    },
    {
      name: "file picker blocks but does not rewrite an ambiguous direct retry",
      input: { submittedIntent: "send", pickingFiles: true },
      expected: { action: "send", actionLabel: "Повторить отправку", enabled: false, retry: true, readOnly: true, disabledReason: "Дождитесь завершения выбора файлов" },
    },
    {
      name: "file picker blocks but does not rewrite an ambiguous queue retry",
      input: { submittedIntent: "queue", pickingFiles: true },
      expected: { action: "queue", actionLabel: "Повторить очередь", enabled: false, retry: true, readOnly: true, disabledReason: "Дождитесь завершения выбора файлов" },
    },
    {
      name: "ambiguous enqueue remains retryable with a partial queue snapshot",
      input: { submittedIntent: "queue", queueSnapshotComplete: false, pendingQueueCount: 4 },
      expected: { action: "queue", actionLabel: "Повторить очередь", enabled: true, retry: true, readOnly: true },
    },
    {
      name: "missing ambiguous body fails closed without hiding retry state",
      input: { submittedIntent: "queue", draftPresent: false },
      expected: { action: "queue", enabled: false, retry: true, readOnly: true, disabledReason: "Точный текст безопасного повтора не восстановлен" },
    },
    {
      name: "ordinary enqueue waits for a complete queue snapshot",
      input: { threadBusy: true, deliveryPreference: "queue", queueSnapshotComplete: false },
      expected: { action: "queue", enabled: false, disabledReason: "Полная очередь ещё не загружена" },
    },
  ];

  for (const scenario of cases) {
    const state = deriveComposerDispatchState({ ...base, ...scenario.input });
    for (const [key, value] of Object.entries(scenario.expected)) {
      assert.deepEqual(state[key as keyof ComposerDispatchState], value, `${scenario.name}: ${key}`);
    }
    if (scenario.inline) assert.match(state.inlineStatus ?? "", scenario.inline, scenario.name);
    if (scenario.placeholder) assert.match(state.placeholder, scenario.placeholder, scenario.name);
  }
});

test("live events received during the first HTTP detail request replay over its stale snapshot", () => {
  const request: PermissionRequest = {
    requestId: "permission_live",
    threadId: "thr_a",
    toolCall: { id: "tool_live", name: "shell", title: "Запустить тесты", input: { command: "pnpm test" } },
    options: ["allow_once", "deny_once"],
  };
  const queued = queuedTurn("qturn_live", "Review the result");
  const events: ThreadRealtimeEvent[] = [
    { type: "thread.turn_started", threadId: "thr_a" },
    { type: "thread.event", threadId: "thr_a", event: { type: "text_delta", text: "Проверяю" } },
    { type: "thread.event", threadId: "thr_a", event: { type: "permission_request", request } },
    { type: "thread.queue_updated", threadId: "thr_a", queue: [queued] },
  ];
  const stale: ThreadDetail = { thread: thread({ status: "idle" }), messages: [], queue: [] };

  const replayed = replayThreadRealtimeEvents(stale, events);
  assert.equal(replayed.thread.status, "running");
  assert.deepEqual(replayed.liveBlocks, [{ type: "text", text: "Проверяю" }]);
  assert.equal(replayed.pendingPermission?.requestId, "permission_live");
  assert.deepEqual(replayed.queue.map((item) => item.id), ["qturn_live"]);
});

test("a durable assistant message wins over a replayed streaming preview without duplication", () => {
  const stale: ThreadDetail = {
    thread: thread({ status: "running" }),
    messages: [],
    queue: [],
    liveBlocks: [{ type: "text", text: "partial" }],
  };
  const durable = message("msg_done", "2026-09-03T12:00:04.000Z", { role: "assistant", blocks: [{ type: "text", text: "done" }] });
  const updated = applyThreadRealtimeEvent(stale, { type: "message.created", message: durable });
  const replayedAgain = applyThreadRealtimeEvent(updated, { type: "message.created", message: durable });

  assert.equal(replayedAgain.liveBlocks, undefined);
  assert.deepEqual(replayedAgain.messages.map((item) => item.id), ["msg_done"]);
});

test("an authoritative GET watermark drops already-snapshotted delta, permission and tool events", () => {
  const staleRequest: PermissionRequest = {
    requestId: "permission-stale",
    threadId: "thr_a",
    toolCall: { id: "tool-a", name: "shell", input: {} },
    options: ["allow_once", "deny_once"],
  };
  const snapshot: ThreadDetail = {
    thread: thread({ status: "running" }),
    messages: [],
    queue: [],
    snapshotRevision: 8,
    liveBlocks: [
      { type: "text", text: "hello" },
      { type: "tool_call", id: "tool-a", name: "shell", input: {}, status: "completed", output: "ok" },
      { type: "tool_call", id: "tool-b", name: "read", input: {}, status: "pending" },
    ],
  };
  const liveRequest: PermissionRequest = {
    ...staleRequest,
    requestId: "permission-live",
    toolCall: { id: "tool-b", name: "read", input: {} },
  };
  const buffered: ThreadRealtimeEvent[] = [
    { type: "thread.event", threadId: "thr_a", revision: 5, event: { type: "text_delta", text: "hello" } },
    { type: "thread.event", threadId: "thr_a", revision: 6, event: { type: "permission_request", request: staleRequest } },
    { type: "thread.event", threadId: "thr_a", revision: 7, event: { type: "tool_call_update", id: "tool-a", status: "running" } },
    { type: "thread.event", threadId: "thr_a", revision: 8, event: { type: "permission_resolved", requestId: staleRequest.requestId, decision: "allow_once" } },
    { type: "thread.event", threadId: "thr_a", revision: 9, event: { type: "text_delta", text: "!" } },
    { type: "thread.event", threadId: "thr_a", revision: 10, event: { type: "tool_call_update", id: "tool-b", status: "running" } },
    { type: "thread.event", threadId: "thr_a", revision: 11, event: { type: "permission_request", request: liveRequest } },
    { type: "thread.event", threadId: "thr_a", event: { type: "text_delta", text: "malformed" } },
  ];

  assert.deepEqual(threadEventsAfterSnapshot(buffered, snapshot.snapshotRevision).map((event) => event.revision), [9, 10, 11]);
  const replayed = replayThreadRealtimeEvents(snapshot, buffered);
  assert.equal(replayed.liveBlocks?.filter((block) => block.type === "text").map((block) => block.text).join(""), "hello!");
  assert.equal(replayed.liveBlocks?.find((block) => block.type === "tool_call")?.status, "completed");
  const toolB = replayed.liveBlocks?.find((block) => block.type === "tool_call" && block.id === "tool-b");
  assert.equal(toolB?.type === "tool_call" ? toolB.status : undefined, "running");
  assert.equal(replayed.pendingPermission?.requestId, liveRequest.requestId);
  assert.deepEqual(replayed.pendingPermissions?.map((request) => request.requestId), [liveRequest.requestId]);
});

test("a delayed GET is superseded after a successful local mutation", async () => {
  let release: () => void = () => undefined;
  const delayedSnapshot = new Promise<void>((resolve) => { release = resolve; });
  let mutationEpoch = 4;
  const epochAtStart = mutationEpoch;
  const commitSnapshot = (async () => {
    await delayedSnapshot;
    return !threadSnapshotWasSuperseded(epochAtStart, mutationEpoch);
  })();

  mutationEpoch += 1;
  release();
  assert.equal(await commitSnapshot, false);
  assert.equal(threadSnapshotWasSuperseded(mutationEpoch, mutationEpoch), false);
});

test("a newer thread revision wins even when the system clock moves backwards", () => {
  const snapshot: ThreadDetail = {
    thread: thread({ model: "glm-old", updatedAt: "2026-09-03T12:00:10.000Z" }),
    messages: [],
    queue: [],
    snapshotRevision: 4,
  };
  const replayed = replayThreadRealtimeEvents(snapshot, [{
    type: "thread.updated",
    revision: 5,
    thread: thread({ model: "glm-new", updatedAt: "2026-09-03T11:59:59.000Z" }),
  }]);
  assert.equal(replayed.thread.model, "glm-new");
  assert.equal(replayed.thread.updatedAt, "2026-09-03T11:59:59.000Z");
});

test("legacy snapshots use overlap-aware replay instead of duplicating streamed text", () => {
  const snapshot: ThreadDetail = {
    thread: thread({ status: "running" }),
    messages: [],
    queue: [],
    liveBlocks: [{ type: "text", text: "hello" }],
  };
  const buffered: ThreadRealtimeEvent[] = [
    { type: "thread.event", threadId: "thr_a", event: { type: "text_delta", text: "he" } },
    { type: "thread.event", threadId: "thr_a", event: { type: "text_delta", text: "llo" } },
  ];
  assert.deepEqual(replayThreadRealtimeEvents(snapshot, buffered).liveBlocks, [{ type: "text", text: "hello" }]);
});

test("pending action flags remain independent when users switch threads", () => {
  let flags: Record<string, boolean> = {};
  flags = setPendingFlag(flags, "thr_a", true);
  flags = setPendingFlag(flags, "thr_b", true);
  flags = setPendingFlag(flags, "thr_a", false);
  assert.deepEqual(flags, { thr_b: true });
});

test("only the matching operation completion clears a pending send", () => {
  const current = { thr_a: "send_new", thr_b: "send_other" };
  const afterStaleCompletion = settlePendingOperation(current, "thr_a", "send_old");
  assert.strictEqual(afterStaleCompletion, current);
  assert.deepEqual(afterStaleCompletion, current);

  const afterCurrentCompletion = settlePendingOperation(current, "thr_a", "send_new");
  assert.notStrictEqual(afterCurrentCompletion, current);
  assert.deepEqual(afterCurrentCompletion, { thr_b: "send_other" });
});

test("message merge preserves SQLite insertion order when timestamps and ids disagree", () => {
  const createdAt = "2026-09-03T12:00:03.000Z";
  const user = message("msg_z_user", createdAt, { sequence: 41, role: "user" });
  const assistant = message("msg_a_assistant", createdAt, { sequence: 42, role: "assistant" });

  assert.deepEqual(
    mergeMessages([assistant], [user]).map((item) => item.id),
    ["msg_z_user", "msg_a_assistant"],
  );
});

test("message merge follows durable sequence when the system clock moves backwards", () => {
  const earlier = message("msg_late_insert", "2026-09-03T12:00:02.000Z", { sequence: 52 });
  const later = message("msg_early_insert", "2026-09-03T12:00:03.000Z", { sequence: 51 });
  assert.deepEqual(mergeMessages([later], [earlier]).map((item) => item.id), ["msg_early_insert", "msg_late_insert"]);
});

test("message merge keeps canonical order for mixed legacy sequence metadata", () => {
  const createdAt = "2026-09-03T12:00:03.000Z";
  const legacy = message("msg_legacy", createdAt);
  const sequenced = message("msg_sequenced", createdAt, { sequence: 10 });
  assert.deepEqual(mergeMessages([legacy, sequenced]).map((item) => item.id), ["msg_legacy", "msg_sequenced"]);
});

test("idempotent replay never fabricates a running thread", () => {
  const idle = thread({ status: "idle" });
  assert.equal(applyOptimisticSendStatus(idle, false, false).status, "idle");
  assert.equal(applyOptimisticSendStatus(idle, true, false).status, "running");
  assert.equal(applyOptimisticSendStatus(idle, true, true).status, "idle");
});

test("a late send response cannot erase an edited-and-restored draft", () => {
  assert.equal(shouldClearSubmittedDraft("same text", 7, "same text", 7), true);
  assert.equal(shouldClearSubmittedDraft("same text", 9, "same text", 7), false);
});

test("a late acknowledgement cannot detach files from a newer draft", () => {
  assert.equal(shouldClearSubmittedFiles(["/a.ts"], 7, ["/a.ts"], 7), true);
  assert.equal(shouldClearSubmittedFiles(["/a.ts"], 9, ["/a.ts"], 7), false);
  assert.equal(shouldClearSubmittedFiles(["/b.ts"], 7, ["/a.ts"], 7), false);
});

test("parent and pending threads expose the same delete blockers used by the handler", () => {
  const clear = { offline: false, deleting: false, forking: false, pickingFiles: false, hasChildren: false, sending: false, queueing: false, changingModel: false, stopping: false, resolvingPermission: false };
  assert.equal(deleteThreadDisabledReason(thread(), clear), undefined);
  assert.equal(deleteThreadDisabledReason(thread(), { ...clear, hasChildren: true }), "Сначала удалите дочерних агентов");
  assert.equal(deleteThreadDisabledReason(thread(), { ...clear, sending: true }), "Дождитесь завершения отправки сообщения");
  assert.equal(deleteThreadDisabledReason(thread(), { ...clear, queueing: true }), "Дождитесь добавления сообщения в очередь");
  assert.equal(deleteThreadDisabledReason(thread(), { ...clear, forking: true }), "Дождитесь создания ветки чата");
  assert.equal(deleteThreadDisabledReason(thread(), { ...clear, pickingFiles: true }), "Дождитесь завершения выбора файлов");
});

test("the transcript window bounds DOM work while preserving chronological navigation", () => {
  const messages = Array.from({ length: INITIAL_TRANSCRIPT_WINDOW + 17 }, (_, index) => (
    message(`message-${index}`, new Date(Date.UTC(2026, 8, 3, 12, 0, index)).toISOString())
  ));
  const initial = visibleTranscriptMessages(messages, INITIAL_TRANSCRIPT_WINDOW);
  assert.equal(initial.hiddenCount, 17);
  assert.equal(initial.messages[0]?.id, "message-17");
  assert.equal(initial.messages.at(-1)?.id, `message-${messages.length - 1}`);

  const expanded = visibleTranscriptMessages(messages, messages.length);
  assert.equal(expanded.hiddenCount, 0);
  assert.deepEqual(expanded.messages, messages);
});

test("palette navigation starts on and moves only through enabled commands", async () => {
  const { firstEnabledIndex, moveEnabledIndex } = await import("./app-state.js");
  const items = [
    { disabledReason: "offline" },
    {},
    { disabledReason: "busy" },
    {},
  ];
  assert.equal(firstEnabledIndex(items), 1);
  assert.equal(moveEnabledIndex(items, 1, 1), 3);
  assert.equal(moveEnabledIndex(items, 3, 1), 1);
  assert.equal(moveEnabledIndex(items, 3, -1), 1);
  assert.equal(firstEnabledIndex([{ disabledReason: "offline" }]), 0);
});

test("project deletion removes only its thread keys from records and transient collections", () => {
  const removed = new Set(["thread-a", "thread-b"]);
  const original = { "thread-a": "draft", "thread-b": "attachment", "thread-c": "keep" };
  assert.deepEqual(omitRecordKeys(original, removed), { "thread-c": "keep" });
  assert.equal(omitRecordKeys({ "thread-c": "keep" }, removed)["thread-c"], "keep");

  const map = new Map([["thread-a", 1], ["thread-c", 3]]);
  const set = new Set(["thread-b", "thread-c"]);
  deleteCollectionKeys(removed, [map, set]);
  assert.deepEqual([...map], [["thread-c", 3]]);
  assert.deepEqual([...set], ["thread-c"]);
});
