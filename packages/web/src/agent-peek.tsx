import { ArrowUpRight, ChevronDown, LoaderCircle, MessageSquareText, RefreshCw, Square, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { ContentBlock, Message, Thread, ThreadDetail } from "@ff/shared";
import { api } from "./api.js";
import { absoluteTime, errorText, MarkdownText, StatusMark, statusLabel } from "./components.js";
import { agentPeekReadGate, resolvePeekThread } from "./agent-peek-state.js";
import { ChildReply } from "./child-reply.js";
import type { ChildReplyHandler } from "./child-reply-state.js";
import "./agent-peek.css";

interface AgentPeekProps {
  id: string;
  thread: Thread;
  title: string;
  visible: boolean;
  offline: boolean;
  stopping: boolean;
  onClose: () => void;
  onOpen: () => void;
  onCompose: () => void;
  onStop: () => void;
  onReply: ChildReplyHandler;
}

const PREVIEW_MESSAGE_LIMIT = 6;
const PREVIEW_TEXT_LIMIT = 4_000;

function PeekBlocks({ blocks, onError }: { blocks: ContentBlock[]; onError: (message: string) => void }): ReactNode {
  let remaining = PREVIEW_TEXT_LIMIT;
  let shortened = false;
  const excerpts: Array<{ text: string; error: boolean }> = [];
  const tools = blocks.filter((block) => block.type === "tool_call");
  for (const block of blocks) {
    if (block.type !== "text" && block.type !== "error") continue;
    const source = block.type === "text" ? block.text : block.message;
    if (!source) continue;
    if (!remaining) { shortened = true; continue; }
    const text = source.slice(0, remaining);
    remaining -= text.length;
    shortened ||= text.length < source.length;
    excerpts.push({ text, error: block.type === "error" });
  }
  return (
    <>
      {excerpts.map((excerpt, index) => <div className={excerpt.error ? "ff-agent-peek-message-error" : undefined} key={index}><MarkdownText text={excerpt.text} onError={onError} /></div>)}
      {tools.length ? <details className="ff-agent-peek-tools"><summary><ChevronDown size={12} />Вызовы инструментов: {tools.length}</summary><ul>{tools.slice(-4).map((tool, index) => <li key={`${tool.id}:${index}`}><span>{(tool.title || tool.name).slice(0, 240)}</span><small>{tool.status === "running" ? "В работе" : tool.status === "pending" ? "Ожидает" : tool.status === "failed" ? "Ошибка" : tool.status === "denied" ? "Отклонён" : "Готово"}</small></li>)}</ul>{tools.length > 4 ? <small>Показаны последние 4 вызова.</small> : null}</details> : null}
      {!excerpts.length && !tools.length ? <p className="ff-agent-peek-muted">{blocks.some((block) => block.type === "thinking") ? "Агент обдумывает ответ…" : "Текст сообщения пока отсутствует."}</p> : null}
      {shortened ? <p className="ff-agent-peek-muted">Длинное сообщение сокращено. Полный текст — в чате агента.</p> : null}
    </>
  );
}

function messageAuthor(message: Message): string {
  return message.role === "assistant" ? "Агент" : message.role === "user" ? "Задача" : "Система";
}

/** A bounded conversation snapshot with an independently persisted quick reply. */
export function AgentPeek({ id, thread, title, visible, offline, stopping, onClose, onOpen, onCompose, onStop, onReply }: AgentPeekProps): ReactNode {
  const [detail, setDetail] = useState<{ value: ThreadDetail; requestedPropRevision: number | undefined }>();
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [loadedAt, setLoadedAt] = useState<string>();
  const [refreshVersion, setRefreshVersion] = useState(0);
  const headingId = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const latestProp = useRef({ thread, revision: 0 });
  const previousProp = latestProp.current.thread;
  const lifecycleChanged = previousProp.id !== thread.id || previousProp.projectId !== thread.projectId
    || previousProp.updatedAt !== thread.updatedAt || previousProp.status !== thread.status
    || previousProp.lastError !== thread.lastError;
  latestProp.current = { thread, revision: latestProp.current.revision + (lifecycleChanged ? 1 : 0) };
  const snapshot = detail?.value.thread.id === thread.id && detail.value.thread.projectId === thread.projectId ? detail.value : undefined;
  const effectiveThread = resolvePeekThread(thread, snapshot?.thread, latestProp.current.revision, detail?.requestedPropRevision);
  const active = effectiveThread.status === "running" || effectiveThread.status === "waiting_permission";
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => {
    if (!visible || offline) { setLoading(false); return; }
    let disposed = false;
    let timer: number | undefined;
    let inFlight = false;
    const threadId = thread.id;
    const projectId = thread.projectId;
    const load = async (): Promise<void> => {
      if (disposed || inFlight || document.visibilityState === "hidden") return;
      inFlight = true;
      setLoading(true);
      try {
        const read = agentPeekReadGate.read(projectId, threadId, () => api.thread(threadId, { limit: PREVIEW_MESSAGE_LIMIT }));
        // A joined request predates this effect/remount. At tied timestamps it
        // cannot prove freshness against this component's current live props.
        const requestedPropRevision = read.joined ? undefined : latestProp.current.revision;
        const next = await read.promise;
        if (disposed) return;
        if (next.thread.id !== threadId || next.thread.projectId !== projectId) throw new Error("Ответ относится к другому чату. Обновите просмотр.");
        // Update poll admission synchronously: a terminal REST snapshot must
        // stop polling even before React renders the resulting state update.
        const latestThread = resolvePeekThread(latestProp.current.thread, next.thread, latestProp.current.revision, requestedPropRevision);
        activeRef.current = latestThread.status === "running" || latestThread.status === "waiting_permission";
        setDetail({ value: next, requestedPropRevision });
        setLoadedAt(new Date().toISOString());
        setFailure(undefined);
      } catch (cause) {
        if (!disposed) setFailure(errorText(cause));
      } finally {
        inFlight = false;
        if (!disposed) {
          setLoading(false);
          if (activeRef.current) timer = window.setTimeout(() => void load(), 6_000);
        }
      }
    };
    const onVisible = (): void => {
      if (document.visibilityState !== "visible") return;
      if (timer !== undefined) window.clearTimeout(timer);
      void load();
    };
    void load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, offline, refreshVersion, thread.id, thread.projectId, thread.status, visible]);

  useEffect(() => {
    if (visible && nearBottom.current && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [snapshot, visible]);

  const messages = snapshot?.messages.slice(-PREVIEW_MESSAGE_LIMIT) ?? [];
  const liveBlocks = active ? snapshot?.liveBlocks : undefined;

  return (
    <section id={id} className="ff-agent-peek" hidden={!visible} aria-labelledby={headingId}>
      <header className="ff-agent-peek-header">
        <div><strong id={headingId}>{title}</strong></div>
        <span className={`ff-agent-peek-status is-${effectiveThread.status}`}><StatusMark status={effectiveThread.status} />{statusLabel(effectiveThread)}</span>
        <button type="button" onClick={onClose} aria-label="Закрыть быстрый просмотр" title="Закрыть просмотр"><X size={16} /></button>
      </header>
      <div className="ff-agent-peek-snapshot" role="status">
        <span>{offline ? snapshot ? "Нет связи · показан ранее загруженный снимок" : "Нет связи · диалог ещё не загружен" : loading ? "Обновляем сообщения…" : loadedAt ? `Снимок на ${new Date(loadedAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}` : "Последние сообщения агента"}</span>
        <button type="button" disabled={offline || loading} onClick={() => setRefreshVersion((value) => value + 1)} aria-label="Обновить сообщения агента" title="Обновить сообщения">{loading ? <LoaderCircle className="cc-spin" size={13} /> : <RefreshCw size={13} />}</button>
      </div>
      {failure ? <div className="ff-agent-peek-notice is-error" role="alert">{snapshot ? "Снимок не обновлён. " : "Не удалось загрузить сообщения. "}{failure}</div> : null}
      {actionError ? <div className="ff-agent-peek-notice is-error" role="alert">{actionError}<button type="button" onClick={() => setActionError(undefined)} aria-label="Скрыть уведомление"><X size={13} /></button></div> : null}
      <div ref={scrollRef} className="ff-agent-peek-transcript" aria-busy={loading && !snapshot} onScroll={(event) => { const element = event.currentTarget; nearBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48; }}>
        {!snapshot ? <p className="ff-agent-peek-empty">{offline ? "Этот диалог ещё не загружен. Вернитесь к просмотру после восстановления связи или откройте чат." : loading ? "Загружаем последние сообщения…" : "Сообщения недоступны. Попробуйте обновить просмотр."}</p> : null}
        {snapshot?.messagePage?.hasMore ? <button type="button" className="ff-agent-peek-history" onClick={onOpen}>Открыть предыдущие сообщения <ArrowUpRight size={12} /></button> : null}
        {snapshot && !messages.length && !liveBlocks?.length ? <p className="ff-agent-peek-empty">В этом чате пока нет сообщений.</p> : null}
        {messages.map((message) => <article className={`ff-agent-peek-message is-${message.role}`} key={message.id}><header><strong>{messageAuthor(message)}</strong><time dateTime={message.createdAt} title={absoluteTime(message.createdAt)}>{new Date(message.createdAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}</time></header><PeekBlocks blocks={message.blocks} onError={setActionError} /></article>)}
        {liveBlocks?.length ? <article className="ff-agent-peek-message is-assistant"><header><strong>Текущий ответ</strong><span>Снимок в процессе работы</span></header><PeekBlocks blocks={liveBlocks} onError={setActionError} /></article> : null}
      </div>
      {effectiveThread.parentId ? <ChildReply key={`${thread.projectId}:${thread.id}`} thread={effectiveThread} offline={offline} stopping={stopping} onReply={onReply} onOpen={onOpen} onDelivered={() => setRefreshVersion((value) => value + 1)} /> : null}
      <footer className="ff-agent-peek-footer">
        {!effectiveThread.parentId ? <span>Откройте чат руководителя, чтобы написать сообщение или добавить вложения.</span> : null}
        <div>
          {active ? <button type="button" className="is-stop" onClick={onStop} disabled={offline || stopping} title={offline ? "Нет подключения" : stopping ? "Агент останавливается" : "Остановить агента"}>{stopping ? <LoaderCircle className="cc-spin" size={13} /> : <Square size={11} />}Стоп</button> : null}
          <button type="button" onClick={onOpen}><ArrowUpRight size={14} />Открыть чат</button>
          <button type="button" className="is-compose" onClick={onCompose} disabled={stopping || effectiveThread.status === "archived"} title={effectiveThread.status === "archived" ? "Сначала восстановите чат из архива" : offline ? "Открыть чат и подготовить черновик офлайн" : "Открыть редактор сообщения"}><MessageSquareText size={14} />Написать</button>
        </div>
      </footer>
    </section>
  );
}
