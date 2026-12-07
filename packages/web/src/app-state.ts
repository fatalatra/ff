import type { AgentEvent, ContentBlock, Message, PermissionRequest, QueuedTurn, ServerEvent, Thread, ThreadDetail } from "@ff/shared";

export const INITIAL_TRANSCRIPT_WINDOW = 120;
export const TRANSCRIPT_WINDOW_STEP = 100;

/** A missing Live endpoint must not flood an otherwise healthy REST daemon. */
export function realtimeReconnectDelay(consecutiveFailures: number): number {
  const failures = Number.isFinite(consecutiveFailures) ? Math.max(1, consecutiveFailures) : 1;
  return Math.min(15_000, 1_800 * 2 ** Math.min(failures - 1, 4));
}

/** A GET begun before a successful local mutation cannot be authoritative:
 * it may have observed the database before that write committed. */
export function threadSnapshotWasSuperseded(epochAtStart: number, currentEpoch: number): boolean {
  return currentEpoch > epochAtStart;
}

export function visibleTranscriptMessages(messages: Message[], requestedCount: number): {
  messages: Message[];
  hiddenCount: number;
} {
  const count = Number.isFinite(requestedCount)
    ? Math.max(1, Math.floor(requestedCount))
    : INITIAL_TRANSCRIPT_WINDOW;
  const hiddenCount = Math.max(0, messages.length - count);
  return { messages: messages.slice(hiddenCount), hiddenCount };
}

export type ThreadRealtimeEvent =
  | Extract<ServerEvent, { type: "thread.updated" }>
  | Extract<ServerEvent, { type: "message.created" }>
  | Extract<ServerEvent, { type: "thread.event" }>
  | Extract<ServerEvent, { type: "thread.turn_started" }>
  | Extract<ServerEvent, { type: "thread.turn_ended" }>
  | Extract<ServerEvent, { type: "thread.queue_updated" }>;

function pendingPermissions(detail: ThreadDetail): PermissionRequest[] {
  if (detail.pendingPermissions?.length) return detail.pendingPermissions;
  return detail.pendingPermission ? [detail.pendingPermission] : [];
}

export function mergeAgentEvent(blocks: ContentBlock[], event: AgentEvent): ContentBlock[] {
  const next = blocks.map((block) => ({ ...block }));
  if (event.type === "text_delta" || event.type === "thinking_delta") {
    const type = event.type === "text_delta" ? "text" : "thinking";
    const last = next.at(-1);
    if (last?.type === type) last.text += event.text;
    else next.push({ type, text: event.text });
  } else if (event.type === "tool_call") {
    const existing = next.find((candidate) => candidate.type === "tool_call" && candidate.id === event.id);
    if (existing?.type === "tool_call") {
      existing.name = event.name;
      existing.title = event.title ?? existing.title;
      existing.input = event.input;
      existing.locations = event.locations ?? existing.locations;
    } else {
      next.push({
        type: "tool_call",
        id: event.id,
        name: event.name,
        title: event.title,
        input: event.input,
        locations: event.locations,
        status: "pending",
      });
    }
  } else if (event.type === "tool_call_update") {
    const block = next.find((candidate) => candidate.type === "tool_call" && candidate.id === event.id);
    if (block?.type === "tool_call") {
      const statusRank = { pending: 0, running: 1, completed: 2, failed: 2, denied: 2 } as const;
      if (statusRank[event.status] >= statusRank[block.status]) block.status = event.status;
      block.output = event.output ?? block.output;
      block.locations = event.locations ?? block.locations;
    }
  } else if (event.type === "error") {
    next.push({ type: "error", message: event.message });
  }
  return next;
}

export function threadRealtimeEventId(event: ThreadRealtimeEvent): string {
  if (event.type === "thread.updated") return event.thread.id;
  if (event.type === "message.created") return event.message.threadId;
  return event.threadId;
}

/** Apply a live event to an HTTP snapshot. This is also used to replay events
 * that arrived while the first detail request was still in flight. */
export function applyThreadRealtimeEvent(detail: ThreadDetail, event: ThreadRealtimeEvent): ThreadDetail {
  if (threadRealtimeEventId(event) !== detail.thread.id) return detail;
  if (event.type === "thread.updated") {
    return { ...detail, thread: event.thread };
  }
  if (event.type === "message.created") {
    return {
      ...detail,
      messages: mergeMessages(detail.messages, [event.message]),
      liveBlocks: event.message.role === "assistant" ? undefined : detail.liveBlocks,
    };
  }
  if (event.type === "thread.queue_updated") {
    return {
      ...detail,
      queue: event.queue,
      queueSnapshot: event.queueSnapshot ?? { total: event.queue.length, complete: true },
    };
  }
  if (event.type === "thread.turn_started") {
    return { ...detail, thread: { ...detail.thread, status: "running" } };
  }
  if (event.type === "thread.event") {
    const agentEvent = event.event;
    const queue = pendingPermissions(detail);
    if (agentEvent.type === "permission_request") {
      const nextQueue = queue.some((request) => request.requestId === agentEvent.request.requestId)
        ? queue
        : [...queue, agentEvent.request];
      return { ...detail, pendingPermission: nextQueue[0], pendingPermissions: nextQueue };
    }
    if (agentEvent.type === "permission_resolved") {
      const nextQueue = queue.filter((request) => request.requestId !== agentEvent.requestId);
      return { ...detail, pendingPermission: nextQueue[0], pendingPermissions: nextQueue };
    }
    return { ...detail, liveBlocks: mergeAgentEvent(detail.liveBlocks ?? [], agentEvent) };
  }
  // turn_ended is followed by an authoritative detail refresh. Keeping the
  // current live blocks prevents a distracting blank frame before it arrives.
  return detail;
}

export function replayThreadRealtimeEvents(detail: ThreadDetail, events: readonly ThreadRealtimeEvent[]): ThreadDetail {
  const applicable = threadEventsAfterSnapshot(events, detail.snapshotRevision);
  if (detail.snapshotRevision !== undefined) return applicable.reduce(applyThreadRealtimeEvent, detail);

  // Backward-compatible overlap fallback for daemons predating snapshotRevision.
  // Consecutive deltas form one atomic prefix so a GET that already observed
  // some or all of them is not blindly appended a second time.
  let current = detail;
  for (let index = 0; index < applicable.length;) {
    const item = applicable[index]!;
    const agentEvent = item.type === "thread.event" ? item.event : undefined;
    if (agentEvent?.type === "text_delta" || agentEvent?.type === "thinking_delta") {
      const type = agentEvent.type;
      const deltas: string[] = [];
      while (index < applicable.length) {
        const candidate = applicable[index]!;
        if (candidate.type !== "thread.event" || candidate.event.type !== type) break;
        deltas.push(candidate.event.text);
        index += 1;
      }
      const bufferedText = deltas.join("");
      const blockType = type === "text_delta" ? "text" : "thinking";
      const blocks = (current.liveBlocks ?? []).map((block) => ({ ...block }));
      const target = [...blocks].reverse().find((block) => block.type === blockType);
      let includedDeltas = 0;
      let prefix = "";
      if (target?.type === blockType) {
        for (let deltaIndex = 0; deltaIndex < deltas.length; deltaIndex++) {
          prefix += deltas[deltaIndex]!;
          if (target.text.endsWith(prefix) || target.text.includes(bufferedText)) includedDeltas = deltaIndex + 1;
        }
      }
      const remaining = deltas.slice(includedDeltas).join("");
      current = remaining
        ? { ...current, liveBlocks: mergeAgentEvent(blocks, { type, text: remaining }) }
        : current;
      continue;
    }
    current = applyThreadRealtimeEvent(current, item);
    index += 1;
  }
  return current;
}

export function threadEventsAfterSnapshot(
  events: readonly ThreadRealtimeEvent[],
  snapshotRevision: number | undefined,
): ThreadRealtimeEvent[] {
  if (snapshotRevision === undefined) return [...events];
  return events.filter((event) => event.revision !== undefined && event.revision > snapshotRevision);
}

/** Merge a canonical list with live additions without losing durable SQLite order. */
export function mergeMessages(canonical: Message[], additions: Message[] = []): Message[] {
  const known = new Set(canonical.map((message) => message.id));
  const merged = [...canonical, ...additions.filter((message) => !known.has(message.id))];
  const allSequenced = merged.every((message) => message.sequence !== undefined);
  const completeSequenceByTime = new Map<string, boolean>();
  for (const message of merged) {
    completeSequenceByTime.set(
      message.createdAt,
      (completeSequenceByTime.get(message.createdAt) ?? true) && message.sequence !== undefined,
    );
  }
  return merged
    .map((message, index) => ({ message, index }))
    .sort((left, right) => {
      if (allSequenced) {
        const sequenceOrder = left.message.sequence! - right.message.sequence!;
        if (sequenceOrder) return sequenceOrder;
        return left.index - right.index;
      }
      const timeOrder = left.message.createdAt.localeCompare(right.message.createdAt);
      if (timeOrder) return timeOrder;
      if (completeSequenceByTime.get(left.message.createdAt)) {
        const sequenceOrder = left.message.sequence! - right.message.sequence!;
        if (sequenceOrder) return sequenceOrder;
      }
      return left.index - right.index;
    })
    .map(({ message }) => message);
}

/** Preserve the canonical FIFO order received from SQLite; random IDs never become a tie-breaker. */
export function upsertQueuedTurn(queue: readonly QueuedTurn[], incoming: QueuedTurn): QueuedTurn[] {
  const index = queue.findIndex((item) => item.id === incoming.id);
  if (index < 0) return [...queue, incoming];
  return queue.map((item, itemIndex) => itemIndex === index ? incoming : item);
}

/** A newer complete WebSocket snapshot wins when an HTTP response item has already drained. */
export function reconcileQueuedTurnResponse(queue: readonly QueuedTurn[], incoming: QueuedTurn, receivedNewerSnapshot: boolean): QueuedTurn[] {
  if (receivedNewerSnapshot) return [...queue];
  return upsertQueuedTurn(queue, incoming);
}

/** Returns the live foreign lease expiry, excluding this editor's own item. */
export function foreignQueuedTurnEditLeaseExpiry(
  item: Pick<QueuedTurn, "id" | "editLeaseExpiresAt">,
  ownedItemId: string | undefined,
  nowMs: number,
): number | undefined {
  if (item.id === ownedItemId || !item.editLeaseExpiresAt) return undefined;
  const expiry = Date.parse(item.editLeaseExpiresAt);
  return Number.isFinite(expiry) && expiry > nowMs ? expiry : undefined;
}

/** Nearest expiry drives a local wake-up because lease expiry emits no event. */
export function nextForeignQueuedTurnEditLeaseExpiry(
  items: readonly Pick<QueuedTurn, "id" | "editLeaseExpiresAt">[],
  ownedItemId: string | undefined,
  nowMs: number,
): number | undefined {
  let nearest: number | undefined;
  for (const item of items) {
    const expiry = foreignQueuedTurnEditLeaseExpiry(item, ownedItemId, nowMs);
    if (expiry !== undefined && (nearest === undefined || expiry < nearest)) nearest = expiry;
  }
  return nearest;
}

/** A release sent before an accepted renewal settles can recreate an orphan lease. */
export async function releaseQueuedTurnEditLeaseAfterRenewal(
  renewal: Promise<unknown> | undefined,
  release: () => Promise<void>,
): Promise<void> {
  if (renewal) {
    try {
      await renewal;
    } catch {
      // Settlement, not success, is the ordering barrier for the authoritative release.
    }
  }
  await release();
}

export function setPendingFlag(current: Record<string, boolean>, id: string, pending: boolean): Record<string, boolean> {
  if (pending) return current[id] ? current : { ...current, [id]: true };
  if (!current[id]) return current;
  const next = { ...current };
  delete next[id];
  return next;
}

export type ComposerDispatchAction = "send" | "send_now" | "queue";
export type ComposerSubmittedIntent = ComposerDispatchAction | undefined;

export interface ComposerDispatchInput {
  draftPresent: boolean;
  draftWithinLimit: boolean;
  detailReady: boolean;
  providerReady: boolean;
  archived: boolean;
  offline: boolean;
  threadBusy: boolean;
  sending: boolean;
  queueing: boolean;
  transitioning: boolean;
  deleting: boolean;
  pickingFiles: boolean;
  queueSnapshotComplete: boolean;
  pendingQueueCount: number;
  environmentBusyOwner?: string;
  submittedIntent?: ComposerSubmittedIntent;
  deliveryPreference?: "send_now" | "queue";
  stopping?: boolean;
}

export interface ComposerDispatchState {
  action: ComposerDispatchAction;
  actionLabel: string;
  compactActionLabel: string;
  actionAriaLabel: string;
  disabledReason?: string;
  enabled: boolean;
  inlineStatus?: string;
  placeholder: string;
  queueSummary?: string;
  readOnly: boolean;
  retry: boolean;
  showQueueStatusChip: boolean;
  statusChipLabel?: string;
}

function acceptedQueueCopy(count: number, continuation: string): string {
  const accepted = count === 1 ? "Задание принято" : `${count} заданий принято`;
  return `${accepted} · ${continuation}`;
}

/**
 * One authoritative projection for composer dispatch and its presentation.
 * Keeping Enter, the CTA, placeholders, and retry UX on this state prevents a
 * pending follow-up from accidentally becoming a direct send after a stale UI
 * event. A submitted intent always retains its original operation kind so an
 * ambiguous response can be retried with the same idempotency identity.
 */
export function deriveComposerDispatchState(input: ComposerDispatchInput): ComposerDispatchState {
  const pendingQueueCount = Math.max(0, Math.floor(input.pendingQueueCount));
  const retry = Boolean(input.submittedIntent);
  const action: ComposerDispatchAction = input.submittedIntent
    ?? (input.environmentBusyOwner ? "queue"
      : input.deliveryPreference === "queue" ? "queue"
      : input.threadBusy || pendingQueueCount > 0 ? "send_now" : "send");
  const readOnly = retry;
  const queuePosition = pendingQueueCount + 1;
  const actionLabel = retry
    ? action === "queue" ? "Повторить очередь" : "Повторить отправку"
    : action === "queue"
      ? pendingQueueCount > 0 ? `Добавить в конец · №${queuePosition}` : "В очередь"
      : action === "send_now" ? "Отправить сейчас" : "Отправить";
  const compactActionLabel = retry
    ? "Повторить"
    : action === "send_now" ? "Сейчас"
    : action === "queue" && pendingQueueCount > 0
      ? `В конец · №${queuePosition}`
      : actionLabel;
  const actionAriaLabel = retry
    ? `${actionLabel} с тем же безопасным идентификатором`
    : action === "queue"
      ? pendingQueueCount > 0 ? `Добавить сообщение в конец очереди номер ${queuePosition}` : "Поставить сообщение в очередь"
      : action === "send_now" ? "Отправить сейчас — прервать текущий ответ" : "Отправить сообщение";

  const queueSummary = pendingQueueCount > 0
    ? input.environmentBusyOwner
      ? acceptedQueueCopy(pendingQueueCount, `автоматически запустится после «${input.environmentBusyOwner}»`)
      : input.threadBusy
        ? acceptedQueueCopy(pendingQueueCount, "автоматически запустится после текущего ответа")
        : acceptedQueueCopy(pendingQueueCount, "автоматически запустится по порядку")
    : undefined;

  const inlineStatus = retry
    ? "Подтверждение не получено. Безопасный повтор использует тот же идентификатор и не создаст дубль."
    : action === "send_now"
      ? input.threadBusy
        ? "Текущий ответ будет остановлен. Ваше сообщение начнёт новый ответ; очередь сохранится."
        : "Ваше сообщение запустится перед очередью. Уже добавленные задания сохранятся."
      : queueSummary
      ?? (input.environmentBusyOwner
        ? `Рабочую копию использует «${input.environmentBusyOwner}» · новое сообщение будет принято в очередь`
        : input.threadBusy
          ? "Агент работает · новое сообщение будет принято следующим в очередь"
          : undefined);

  const placeholder = retry
    ? "Сообщение зафиксировано. Повторите безопасную отправку или дождитесь подтверждения…"
    : action === "send_now"
      ? "Напишите агенту сейчас…"
      : pendingQueueCount > 0
      ? input.environmentBusyOwner
        ? `Задание принято и запустится после «${input.environmentBusyOwner}». Напишите ещё одно — оно встанет следующим…`
        : "Задание принято. Напишите ещё одно — оно встанет следующим…"
      : input.environmentBusyOwner
        ? `Напишите сообщение — оно запустится после «${input.environmentBusyOwner}»…`
        : input.threadBusy
          ? "Напишите следующее сообщение — оно запустится после текущего ответа…"
          : "Попросите агента написать код, исследовать или объяснить…";

  const disabledReason = !input.detailReady
    ? "Загружаем актуальное состояние чата…"
    : input.offline
      ? "Нет подключения"
      : input.archived
        ? "Сначала восстановите чат из архива"
        : input.deleting
          ? "Дождитесь удаления чата"
          : input.transitioning
            ? "Дождитесь обновления чата"
            : input.pickingFiles
              ? "Дождитесь завершения выбора файлов"
              : input.stopping
                ? "Дождитесь остановки текущего ответа…"
              : input.queueing
                ? "Подтверждаем добавление сообщения в очередь…"
                : input.sending
                  ? "Подтверждаем отправку сообщения…"
                  : !input.providerReady
                    ? "Выбранные провайдер и модель недоступны"
                    : action === "queue" && !input.queueSnapshotComplete && !retry
                      ? "Полная очередь ещё не загружена"
                      : !input.draftWithinLimit
                        ? "Сообщение превышает допустимый лимит"
                        : !input.draftPresent
                          ? retry
                            ? "Точный текст безопасного повтора не восстановлен"
                            : action === "queue" ? "Введите следующее сообщение" : "Введите сообщение"
                          : undefined;

  const showQueueStatusChip = action === "queue" && !retry && pendingQueueCount > 0 && !input.draftPresent;
  return {
    action,
    actionLabel,
    compactActionLabel,
    actionAriaLabel,
    disabledReason,
    enabled: disabledReason === undefined,
    inlineStatus,
    placeholder,
    queueSummary,
    readOnly,
    retry,
    showQueueStatusChip,
    ...(showQueueStatusChip ? { statusChipLabel: `В очереди: ${pendingQueueCount}` } : {}),
  };
}

/** Only the completion for the currently active operation may clear its pending slot. */
export function settlePendingOperation(current: Record<string, string>, id: string, operationId: string): Record<string, string> {
  if (current[id] !== operationId) return current;
  const next = { ...current };
  delete next[id];
  return next;
}

/** Remove a project/thread scope from React records without retaining stale keys. */
export function omitRecordKeys<T>(current: Record<string, T>, ids: ReadonlySet<string>): Record<string, T> {
  if (![...ids].some((id) => Object.prototype.hasOwnProperty.call(current, id))) return current;
  const next = { ...current };
  for (const id of ids) delete next[id];
  return next;
}

/** Clear the same ids from heterogeneous Map/Set-like transient registries. */
export function deleteCollectionKeys(
  ids: ReadonlySet<string>,
  collections: readonly { delete: (id: string) => unknown }[],
): void {
  for (const id of ids) for (const collection of collections) collection.delete(id);
}

export function deleteThreadDisabledReason(thread: Thread | undefined, blockers: {
  offline: boolean;
  deleting: boolean;
  forking: boolean;
  pickingFiles: boolean;
  hasChildren: boolean;
  sending: boolean;
  queueing: boolean;
  changingModel: boolean;
  stopping: boolean;
  resolvingPermission: boolean;
}): string | undefined {
  if (!thread) return "Сначала выберите чат";
  if (blockers.deleting) return "Чат уже удаляется";
  if (blockers.forking) return "Дождитесь создания ветки чата";
  if (blockers.pickingFiles) return "Дождитесь завершения выбора файлов";
  if (blockers.offline) return "Восстановите подключение перед удалением чата";
  if (blockers.hasChildren) return "Сначала удалите дочерних агентов";
  if (thread.status === "running" || thread.status === "waiting_permission") return "Остановите активный запуск перед удалением чата";
  if (blockers.sending) return "Дождитесь завершения отправки сообщения";
  if (blockers.queueing) return "Дождитесь добавления сообщения в очередь";
  if (blockers.changingModel) return "Дождитесь обновления настроек чата";
  if (blockers.stopping) return "Дождитесь остановки агента";
  if (blockers.resolvingPermission) return "Дождитесь отправки решения по разрешению";
  return undefined;
}

export function applyOptimisticSendStatus(thread: Thread, started: boolean, receivedLifecycleEvent: boolean): Thread {
  return started && !receivedLifecycleEvent ? { ...thread, status: "running" } : thread;
}

export function shouldClearSubmittedDraft(
  currentDraft: string | undefined,
  currentRevision: number | undefined,
  submittedText: string,
  submittedRevision: number,
): boolean {
  return currentRevision === submittedRevision && currentDraft?.trim() === submittedText;
}

export function shouldClearSubmittedFiles(
  currentFiles: readonly string[] | undefined,
  currentRevision: number | undefined,
  submittedFiles: readonly string[] | undefined,
  submittedRevision: number,
): boolean {
  const current = currentFiles ?? [];
  const submitted = submittedFiles ?? [];
  return currentRevision === submittedRevision
    && current.length === submitted.length
    && current.every((file, index) => file === submitted[index]);
}

export function firstEnabledIndex(items: readonly { disabledReason?: string }[]): number {
  const index = items.findIndex((item) => !item.disabledReason);
  return index < 0 ? 0 : index;
}

export function moveEnabledIndex(
  items: readonly { disabledReason?: string }[],
  current: number,
  direction: -1 | 1,
): number {
  if (items.length === 0) return 0;
  for (let step = 1; step <= items.length; step += 1) {
    const candidate = (current + direction * step + items.length) % items.length;
    if (!items[candidate]?.disabledReason) return candidate;
  }
  return Math.min(Math.max(current, 0), items.length - 1);
}
