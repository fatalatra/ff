import { ArrowUp, ArrowUpRight, ChevronDown, ListPlus, LoaderCircle, MessageSquareText } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { API_LIMITS, type Thread } from "@ff/shared";
import { AgentReplyRejectedError } from "./agent-delivery.js";
import { agentDeliveryCapabilities } from "./agent-delivery-capabilities.js";
import { errorText } from "./components.js";
import { safeLocalStorage } from "./safe-storage.js";
import { captureChildReplySubmission, childReplyRecoveryText, childReplyStorageKey, loadChildReply, persistChildReply, prepareChildReply, settleChildReply, subscribeChildReplyChanges, withChildReplyLock } from "./child-reply-state.js";
import type { ChildReplyHandler, ChildReplyIntent, ChildReplyRecord, ChildReplyResult, ChildReplySnapshot } from "./child-reply-state.js";
import "./child-reply.css";

interface ChildReplyProps {
  thread: Thread;
  offline: boolean;
  stopping: boolean;
  onReply: ChildReplyHandler;
  onOpen: () => void;
  onDelivered: () => void;
}

// Reopening a peek in this page joins its existing request, never dispatches it twice.
const inFlightReplies = new Map<string, { clientMessageId: string; promise: Promise<ChildReplyResult> }>();

export function ChildReply({ thread, offline, stopping, onReply, onOpen, onDelivered }: ChildReplyProps): ReactNode {
  const [snapshot, setSnapshot] = useState(() => loadChildReply(safeLocalStorage, thread.projectId, thread.id));
  const current = useRef(snapshot);
  const expectedStored = useRef(snapshot.record);
  const writingStorage = useRef(false);
  const draftWriteRevision = useRef(0);
  const [expanded, setExpanded] = useState(() => Boolean(snapshot.record.draft || snapshot.record.intent || snapshot.corrupted));
  const [busy, setBusy] = useState(false);
  const [queueRequested, setQueueRequested] = useState(false);
  const [draftConflict, setDraftConflict] = useState(false);
  const submitting = useRef(false);
  const admitting = useRef(false);
  const mounted = useRef(true);
  const identity = useRef({ projectId: thread.projectId, threadId: thread.id });
  identity.current = { projectId: thread.projectId, threadId: thread.id };
  const [failure, setFailure] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const editorId = useId();
  const statusId = useId();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const intent = snapshot.record.intent;
  const archived = thread.status === "archived";
  const active = thread.status === "running" || thread.status === "waiting_permission";
  const delivery = intent?.delivery ?? (queueRequested ? "queue" : active ? "send_now" : "send");
  const length = Array.from(snapshot.record.draft).length;
  const locked = Boolean(intent) || busy || snapshot.corrupted || draftConflict;
  const canDispatch = !offline && !busy && !snapshot.corrupted && !draftConflict
    && (Boolean(intent) || (!stopping && !archived))
    && Boolean(snapshot.record.draft.trim()) && length <= API_LIMITS.messageChars;
  const key = childReplyStorageKey(thread.projectId, thread.id);

  function replace(next: ChildReplySnapshot): void {
    current.current = next;
    if (next.durable) expectedStored.current = next.record;
    if (mounted.current) setSnapshot(next);
  }

  function persist(next: ChildReplyRecord, expected: ChildReplyRecord): boolean {
    writingStorage.current = true;
    try { return persistChildReply(safeLocalStorage, next, expected); }
    finally { writingStorage.current = false; }
  }

  function transaction<T>(scope: { projectId: string; threadId: string }, action: () => T): Promise<T> {
    return withChildReplyLock(scope.projectId, scope.threadId, () => {
      writingStorage.current = true;
      try { return action(); } finally { writingStorage.current = false; }
    });
  }

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; draftWriteRevision.current++; };
  }, []);

  useEffect(() => subscribeChildReplyChanges((changedKey) => {
    if (writingStorage.current || (changedKey !== undefined && changedKey !== key)) return;
    const next = loadChildReply(safeLocalStorage, thread.projectId, thread.id);
    if ((admitting.current && JSON.stringify(current.current.record) !== JSON.stringify(next.record))
      || (!current.current.durable && current.current.record.draft !== next.record.draft)) {
      setDraftConflict(true);
      setFailure("Черновик изменился в другом окне. Ваш текст остался здесь; скопируйте его перед загрузкой сохранённой версии.");
      return;
    }
    replace(next);
  }), [key, thread.id, thread.projectId]);

  function updateDraft(value: string): void {
    if (locked) return;
    const previous = current.current;
    const draft = Array.from(value.slice(0, API_LIMITS.messageChars * 2 + 2)).slice(0, API_LIMITS.messageChars + 1).join("");
    const next: ChildReplyRecord = { ...previous.record, draft };
    const revision = ++draftWriteRevision.current;
    replace({ record: next, durable: false, corrupted: false });
    setFailure(undefined);
    setNotice(undefined);
    void transaction({ projectId: thread.projectId, threadId: thread.id }, () => {
      if (!mounted.current || revision !== draftWriteRevision.current || current.current.record.intent) return;
      const saved = persist(next, expectedStored.current);
      replace({ record: next, durable: saved, corrupted: false });
      const observed = !saved ? loadChildReply(safeLocalStorage, thread.projectId, thread.id) : undefined;
      if (observed && (observed.corrupted || JSON.stringify(observed.record) !== JSON.stringify(expectedStored.current))) {
        setDraftConflict(true);
        setFailure("Черновик изменился в другом окне. Ваш текст не перезаписал сохранённую версию.");
      }
    }).catch((cause: unknown) => { if (mounted.current && revision === draftWriteRevision.current) setFailure(errorText(cause)); });
  }

  function settleAccepted(scope: { projectId: string; threadId: string }, accepted: ChildReplyIntent, result: ChildReplyResult): ChildReplySnapshot {
    return settleChildReply(safeLocalStorage, scope.projectId, scope.threadId, accepted, result);
  }

  function settleRejected(scope: { projectId: string; threadId: string }, rejected: ChildReplyIntent): ChildReplySnapshot {
    return settleChildReply(safeLocalStorage, scope.projectId, scope.threadId, rejected, "rejected");
  }

  async function copyLocalText(recovery = false): Promise<void> {
    try {
      if (typeof navigator.clipboard?.writeText !== "function") throw new Error("Буфер обмена недоступен. Выделите и скопируйте текст вручную.");
      const text = recovery ? childReplyRecoveryText(safeLocalStorage, thread.projectId, thread.id) : current.current.record.draft;
      await navigator.clipboard.writeText(text);
      if (mounted.current) setNotice(recovery ? "Запись восстановления скопирована. Проверьте историю в полном чате; новая отправка не создана." : "Ваш текст скопирован.");
    } catch (cause) { if (mounted.current) setFailure(errorText(cause)); }
  }

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (submitting.current || snapshot.corrupted) return;
    const scope = { projectId: thread.projectId, threadId: thread.id };
    const isCurrent = (): boolean => mounted.current && identity.current.projectId === scope.projectId && identity.current.threadId === scope.threadId;
    const submitted = captureChildReplySubmission(current.current.record, expectedStored.current, delivery);
    const existing = submitted.expected.intent;
    if (existing?.acknowledged || existing?.rejected) {
      submitting.current = true;
      setBusy(true);
      try {
        const next = await transaction(scope, () => existing.acknowledged
          ? settleAccepted(scope, existing, { delivery: existing.acknowledged })
          : settleRejected(scope, existing));
        if (isCurrent()) {
          replace(next);
          if (next.durable) setFailure(undefined);
        }
      } catch (cause) { if (isCurrent()) setFailure(errorText(cause)); }
      finally { submitting.current = false; if (isCurrent()) setBusy(false); }
      return;
    }
    if (!canDispatch) return;
    submitting.current = true;
    admitting.current = true;
    // Queued editor writes must not change admission's captured expected record.
    // The captured body is persisted together with its request identity below.
    draftWriteRevision.current++;
    setBusy(true);
    setFailure(undefined);
    setNotice(undefined);
    let pending = existing;
    let retry = Boolean(existing);
    try {
      const prepared = await transaction(scope, () => {
        if (!isCurrent()) throw new Error("Просмотр агента закрыт. Новый ответ не отправлен.");
        return prepareChildReply(safeLocalStorage, submitted.expected, submitted.draft, submitted.delivery, () => {
          if (typeof globalThis.crypto?.randomUUID !== "function") throw new Error("Безопасный идентификатор недоступен. Откройте полный чат.");
          return globalThis.crypto.randomUUID();
        });
      }).finally(() => { admitting.current = false; });
      pending = prepared.snapshot.record.intent;
      retry = prepared.retry;
      if (!pending) throw new Error("Быстрый ответ больше не ожидает отправки. Обновите просмотр агента.");
      if (isCurrent()) replace(prepared.snapshot);
      if (pending.acknowledged || pending.rejected) {
        const terminal = pending;
        const acknowledged = terminal.acknowledged;
        const settled = await transaction(scope, () => acknowledged
          ? settleAccepted(scope, terminal, { delivery: acknowledged })
          : settleRejected(scope, terminal));
        if (isCurrent()) replace(settled);
        return;
      }
      const running = inFlightReplies.get(key);
      if (running && running.clientMessageId !== pending.clientMessageId) throw new Error("Другой быстрый ответ этого агента ещё отправляется.");
      const frozen = pending;
      let operation = running?.promise;
      if (!operation) {
        operation = Promise.resolve().then(() => onReply(scope.threadId, frozen.text, frozen.delivery, frozen.clientMessageId, retry));
        inFlightReplies.set(key, { clientMessageId: frozen.clientMessageId, promise: operation });
      }
      try {
        const result = await operation;
        const next = await transaction(scope, () => settleAccepted(scope, frozen, result));
        if (isCurrent()) {
          replace(next);
          if (!next.record.intent) setQueueRequested(false);
          setNotice(result.delivery === "queued" ? "Ответ поставлен в очередь агента." : "Ответ отправлен агенту.");
          if (!next.durable) setFailure("Ответ принят, но очистить локальный черновик не удалось. Повторите сохранение — повторной отправки не будет.");
          onDelivered();
        }
      } finally {
        if (inFlightReplies.get(key)?.promise === operation) inFlightReplies.delete(key);
      }
    } catch (cause) {
      // A reopened same-tab peek may join the original first-attempt promise.
      // Its rejection class is not definitive for this later admitted retry.
      let retryUncertain = retry && cause instanceof AgentReplyRejectedError;
      if (!retry && cause instanceof AgentReplyRejectedError && pending) {
        try {
          const rejected = pending;
          const next = await transaction(scope, () => settleRejected(scope, rejected));
          retryUncertain = Boolean(next.record.intent && !next.record.intent.rejected && !next.record.intent.acknowledged);
          if (isCurrent()) replace(next);
        } catch { /* Keep the exact pending identity when local cleanup cannot be coordinated. */ }
      }
      if (!pending && isCurrent()) {
        const observed = loadChildReply(safeLocalStorage, scope.projectId, scope.threadId);
        if (observed.corrupted || JSON.stringify(observed.record) !== JSON.stringify(expectedStored.current)) setDraftConflict(true);
      }
      if (isCurrent()) setFailure(retryUncertain
        ? "Эта попытка отклонена, но другой повтор ещё может быть принят. Точный текст, способ доставки и идентификатор сохранены; новая отправка не разблокирована."
        : errorText(cause));
    } finally {
      admitting.current = false;
      submitting.current = false;
      if (isCurrent()) setBusy(false);
    }
  }

  return (
    <div className="ff-child-reply">
      <button type="button" className="ff-child-reply-toggle" aria-expanded={expanded} aria-controls={editorId} onClick={() => { setExpanded((value) => !value); if (!expanded) window.requestAnimationFrame(() => textarea.current?.focus()); }}><MessageSquareText size={14} />Ответить здесь{intent ? <span>{intent.acknowledged || intent.rejected ? "Завершить сохранение" : "Есть неподтверждённый ответ"}</span> : snapshot.record.draft ? <span>Черновик</span> : null}<ChevronDown size={14} /></button>
      {expanded ? <form id={editorId} onSubmit={(event) => void submit(event)}>
        <label htmlFor={`${editorId}-text`}>Быстрый ответ агенту</label>
        <textarea ref={textarea} id={`${editorId}-text`} value={snapshot.record.draft} onChange={(event) => updateDraft(event.target.value)} readOnly={locked} disabled={archived && !intent} rows={3} placeholder={archived ? "Восстановите чат из архива, чтобы ответить" : "Уточнение или следующая задача…"} aria-describedby={statusId} onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); }
        }} />
        <div id={statusId} className="ff-child-reply-hint" role="status">{snapshot.corrupted ? "Сохранённый ответ повреждён. Новая отправка заблокирована, чтобы не создать дубликат." : intent?.acknowledged ? "Агент уже принял ответ. Осталось сохранить локальное подтверждение." : intent?.rejected ? "Отправка отклонена. Осталось сохранить разблокированный черновик; повторного запроса не будет." : busy ? "Ожидаем подтверждение. Текст и способ доставки зафиксированы." : intent ? "Результат предыдущей отправки не подтверждён. Повтор использует тот же текст, способ доставки и идентификатор." : offline ? "Можно писать офлайн. Отправка станет доступна после подключения." : delivery === "queue" ? "Ответ будет поставлен в очередь после текущей работы агента." : active ? agentDeliveryCapabilities(thread.providerId).busyExplanation : "Сообщение отправится агенту. Если рабочая папка занята, выберите очередь после уведомления."}</div>
        {!intent ? <label className="ff-child-reply-queue-choice"><input type="checkbox" checked={delivery === "queue"} disabled={busy || snapshot.corrupted} onChange={(event) => setQueueRequested(event.target.checked)} />В очередь — не прерывать текущий ответ</label> : null}
        {!snapshot.durable ? <p className="ff-child-reply-warning" role="alert">Черновик не сохранён надёжно. Не закрывайте окно; скопируйте текст перед перезагрузкой.</p> : null}
        {snapshot.corrupted ? <div className="ff-child-reply-conflict"><button type="button" onClick={() => void copyLocalText(true)}>Скопировать запись восстановления</button><span>Проверьте историю в полном чате. Повреждённый идентификатор не сбрасывается автоматически.</span></div> : !snapshot.durable && !draftConflict ? <div className="ff-child-reply-conflict"><button type="button" onClick={() => void copyLocalText()}>Скопировать мой текст</button></div> : null}
        {length > API_LIMITS.messageChars ? <p className="ff-child-reply-warning" role="alert">Лимит — {API_LIMITS.messageChars} символов.</p> : null}
        {failure ? <p className="ff-child-reply-warning" role="alert">{failure}</p> : null}
        {draftConflict ? <div className="ff-child-reply-conflict"><button type="button" onClick={() => void copyLocalText()}>Скопировать мой текст</button><button type="button" onClick={() => {
          draftWriteRevision.current++;
          replace(loadChildReply(safeLocalStorage, thread.projectId, thread.id));
          setDraftConflict(false);
          setFailure(undefined);
          setNotice(undefined);
        }}>Заменить текст сохранённой версией</button></div> : null}
        {notice ? <p className="ff-child-reply-confirmed" role="status">{notice}</p> : null}
        <div className="ff-child-reply-actions"><button type="button" onClick={onOpen}><ArrowUpRight size={13} />Полный чат</button><span>{length}/{API_LIMITS.messageChars} · ⌘↵</span><button type="submit" disabled={intent?.acknowledged || intent?.rejected ? busy : !canDispatch}>{busy ? <LoaderCircle className="cc-spin" size={14} /> : delivery === "queue" ? <ListPlus size={14} /> : <ArrowUp size={14} />}{intent?.acknowledged || intent?.rejected ? "Завершить сохранение" : busy ? "Отправляем…" : intent ? delivery === "queue" ? "Повторить постановку в очередь" : "Повторить отправку" : delivery === "queue" ? "Поставить в очередь" : delivery === "send_now" ? "Отправить сейчас" : "Отправить агенту"}</button></div>
      </form> : null}
    </div>
  );
}
