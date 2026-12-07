import {
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Eye,
  GitFork,
  LoaderCircle,
  MessageSquareText,
  Square,
  UsersRound,
} from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type { ProviderInfo, ReasoningEffort, Thread } from "@ff/shared";
import {
  absoluteTime,
  providerLabel,
  StatusMark,
  statusLabel,
} from "./components.js";
import { buildThreadForest } from "./thread-tree.js";
import type { ThreadTreeNode } from "./thread-tree.js";
import { AgentPeek } from "./agent-peek.js";
import { TeamProgress } from "./team-progress.js";
import type { TeamCollectionStatus } from "./team-progress.js";
import type { ChildReplyHandler } from "./child-reply-state.js";
import "./agent-activity-tray.css";

export interface AgentActivityTrayProps {
  selected: Thread;
  allThreads: Thread[];
  providers: ProviderInfo[];
  onOpen: (threadId: string) => void;
  onCompose: (threadId: string) => void;
  onReply: ChildReplyHandler;
  onPrepareSummary: (rootId: string, text: string) => boolean;
  replyFocusRequest?: { threadId: string; sequence: number };
  onStop: (threadId: string) => void;
  stoppingIds: ReadonlySet<string>;
  offline: boolean;
  contextNotice?: string;
  contextComplete?: boolean;
  refreshingContext?: boolean;
  onRefreshContext?: () => void;
}

interface AgentRow {
  depth: number;
  node: ThreadTreeNode;
}

function threadMode(thread: Thread): "chat" | "chief" | "child" {
  return thread.mode ?? (thread.parentId ? "child" : "chief");
}

function threadTitle(thread: Thread): string {
  if (thread.title === "New chat") return "Новый чат";
  if (thread.title !== "New thread") return thread.title;
  if (threadMode(thread) === "chief") return "Новая команда";
  if (threadMode(thread) === "child") return "Дочерняя задача";
  return "Новый чат";
}

function effortLabel(effort: ReasoningEffort | undefined, providerId: string): string {
  if (!effort || effort === "default") return "Авто";
  if (effort === "none") return "Выкл";
  if (providerId === "glm" && effort === "high") return "Вкл";
  if (effort === "low") return "Низкая";
  if (effort === "medium") return "Средняя";
  if (effort === "high") return "Высокая";
  return "Максимальная";
}

function parseTimestamp(value: string): number | undefined {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

/** Factual time since the thread record was last updated, not inferred run time. */
function elapsedSince(value: string, now: number): string {
  const timestamp = parseTimestamp(value);
  if (timestamp === undefined) return "—";
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1_000));
  if (seconds < 60) return `${seconds} с`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} мин`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ч ${minutes % 60} мин`;
  const days = Math.floor(hours / 24);
  return `${days} д ${hours % 24} ч`;
}

function resolveChiefId(selected: Thread, threads: readonly Thread[]): string | undefined {
  if (threadMode(selected) === "chat") return undefined;
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  byId.set(selected.id, selected);
  const seen = new Set<string>();
  let current: Thread | undefined = selected;
  while (current?.parentId) {
    if (seen.has(current.id)) return undefined;
    seen.add(current.id);
    current = byId.get(current.parentId);
    if (!current) return undefined;
  }
  return current && threadMode(current) === "chief" ? current.id : undefined;
}

function findNode(nodes: readonly ThreadTreeNode[], id: string): ThreadTreeNode | undefined {
  for (const node of nodes) {
    if (node.thread.id === id) return node;
    const descendant = findNode(node.children, id);
    if (descendant) return descendant;
  }
  return undefined;
}

function flatten(node: ThreadTreeNode, depth = 0): AgentRow[] {
  return [
    { node, depth },
    ...node.children.flatMap((child) => flatten(child, depth + 1)),
  ];
}

function countLabel(count: number, one: string, few: string, many: string): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} ${one}`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} ${few}`;
  return `${count} ${many}`;
}

export function AgentActivityTray({
  selected,
  allThreads,
  providers,
  onOpen,
  onCompose,
  onReply,
  onPrepareSummary,
  replyFocusRequest,
  onStop,
  stoppingIds,
  offline,
  contextNotice,
  contextComplete = true,
  refreshingContext = false,
  onRefreshContext,
}: AgentActivityTrayProps): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const [resultsExpanded, setResultsExpanded] = useState(false);
  const [collectionStatus, setCollectionStatus] = useState<TeamCollectionStatus>();
  const updateCollectionStatus = useCallback((status: TeamCollectionStatus) => setCollectionStatus(status), []);
  const [peekSelection, setPeekSelection] = useState<{ chiefId: string; threadId: string }>();
  const peekTrigger = useRef<HTMLButtonElement | null>(null);
  const handledReplyFocus = useRef<string | undefined>(undefined);
  const [dismissedRecovery, setDismissedRecovery] = useState<string>();
  const [now, setNow] = useState(() => Date.now());
  const bodyId = useId();
  const titleId = useId();
  const peekId = useId();
  const resultsId = useId();

  const threads = useMemo(() => {
    const byId = new Map(allThreads.filter((thread) => thread.projectId === selected.projectId).map((thread) => [thread.id, thread]));
    byId.set(selected.id, selected);
    return [...byId.values()];
  }, [allThreads, selected]);

  const chiefNode = useMemo(() => {
    const chiefId = resolveChiefId(selected, threads);
    return chiefId ? findNode(buildThreadForest(threads), chiefId) : undefined;
  }, [selected, threads]);
  const rows = useMemo(() => chiefNode ? flatten(chiefNode) : [], [chiefNode]);
  const chiefKey = chiefNode ? `${chiefNode.thread.projectId}:${chiefNode.thread.id}` : undefined;
  const hasLiveAgent = rows.some(({ node }) => node.thread.status === "running" || node.thread.status === "waiting_permission");

  useEffect(() => { setResultsExpanded(false); }, [chiefKey]);

  useEffect(() => {
    if (!replyFocusRequest || !chiefNode || !rows.some(({ node }) => node.thread.id === replyFocusRequest.threadId)) return;
    const requestKey = `${chiefNode.thread.projectId}:${replyFocusRequest.threadId}:${replyFocusRequest.sequence}`;
    if (handledReplyFocus.current === requestKey) return;
    handledReplyFocus.current = requestKey;
    setExpanded(true);
    setPeekSelection({ chiefId: chiefNode.thread.id, threadId: replyFocusRequest.threadId });
  }, [replyFocusRequest, chiefNode, rows]);

  useEffect(() => {
    if (!expanded || !chiefNode || rows.length <= 1) return;
    setNow(Date.now());
    const interval = window.setInterval(
      () => setNow(Date.now()),
      hasLiveAgent ? 10_000 : 60_000,
    );
    return () => window.clearInterval(interval);
  }, [chiefNode, expanded, hasLiveAgent, rows.length]);

  if (!chiefNode || rows.length <= 1) {
    // Recover this child's durable reply even when its ancestors cannot load
    // (including offline). A team lookup must never gate an existing intent.
    const recoveryKey = selected.parentId && replyFocusRequest?.threadId === selected.id
      ? `${selected.projectId}:${selected.id}:${replyFocusRequest.sequence}` : undefined;
    const closeRecovery = (): void => {
      handledReplyFocus.current = recoveryKey;
      setDismissedRecovery(recoveryKey);
    };
    return <>
      {contextNotice ? <details className="ff-agent-context-details">
        <summary><ChevronRight size={13} aria-hidden="true" />Контекст команды{offline ? " · нет связи" : " · неполные данные"}</summary>
        <div className="ff-agent-context-note" role="status"><span>{contextNotice}</span>{onRefreshContext ? <button type="button" onClick={onRefreshContext} disabled={offline || refreshingContext}>Обновить</button> : null}</div>
      </details> : null}
      {recoveryKey && dismissedRecovery !== recoveryKey ? <AgentPeek
        key={`${selected.projectId}:${selected.id}`}
        id={peekId}
        thread={selected}
        title={threadTitle(selected)}
        visible
        offline={offline}
        stopping={stoppingIds.has(selected.id)}
        onClose={closeRecovery}
        onOpen={() => { closeRecovery(); onOpen(selected.id); }}
        onCompose={() => { closeRecovery(); onCompose(selected.id); }}
        onReply={onReply}
        onStop={() => onStop(selected.id)}
      /> : null}
    </>;
  }

  const providerById = new Map(providers.map((provider) => [provider.id, provider]));
  const descendants = Math.max(0, rows.length - 1);
  const running = rows.filter(({ node }) => node.thread.status === "running").length;
  const attention = rows.filter(({ node }) => node.thread.status === "waiting_permission" || node.thread.status === "error").length;
  const rootTitle = threadTitle(chiefNode.thread);
  const attentionLabel = attention === 1 ? "1 требует внимания" : `${attention} требуют внимания`;
  const collection = collectionStatus?.rootKey === chiefKey ? collectionStatus : undefined;
  const collecting = collection?.phase === "collecting" || collection?.phase === "draining";
  const resultsLabel = collection?.phase === "collecting" ? `Сбор ${collection.settled}/${collection.total}`
    : collection?.phase === "draining" ? "Останавливаем сбор"
      : collection?.hasCollection ? `Итоги · ${collection.settled}` : "Итоги";
  const peekedThread = peekSelection?.chiefId === chiefNode.thread.id
    ? rows.find(({ node }) => node.thread.id === peekSelection.threadId)?.node.thread
    : undefined;

  return (
    <section className={`ff-agent-tray ${expanded ? "is-expanded" : "is-collapsed"}`} aria-labelledby={titleId}>
      <div className="ff-agent-tray-strip">
      <button
        type="button"
        className="ff-agent-tray-header"
        aria-expanded={expanded}
        aria-controls={bodyId}
        aria-label={`Команда «${rootTitle}», ${countLabel(descendants, "агент", "агента", "агентов")}`}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="ff-agent-tray-chevron" aria-hidden="true">{expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</span>
        <span className="ff-agent-tray-mark" aria-hidden="true"><UsersRound size={16} /></span>
        <span className="ff-agent-tray-heading">
          <strong id={titleId}>Команда</strong>
          <small>{countLabel(descendants, "агент", "агента", "агентов")}</small>
        </span>
        <span className="ff-agent-tray-summary" aria-live="polite">
          {attention ? <span className="is-attention">{attentionLabel}</span> : null}
          {running ? <span className="is-running">{running} в работе</span> : null}
          {!contextComplete || contextNotice ? <span className="is-partial">Неполные данные</span> : null}
          {offline ? <span className="is-offline">Нет связи</span> : null}
        </span>
      </button>
      <button type="button" className="ff-agent-results-disclosure" aria-expanded={resultsExpanded} aria-controls={resultsId} onClick={() => setResultsExpanded((value) => !value)} title={collection?.partial ? "Итоги команды: частичный сбор" : "Состояния команды и сбор сохранённых ответов"}>
        {collecting ? <LoaderCircle className="cc-spin" size={14} aria-hidden="true" /> : <ClipboardList size={14} aria-hidden="true" />}<span aria-live="polite">{resultsLabel}</span><ChevronDown size={12} aria-hidden="true" />
      </button>
      </div>

      {/* Keep the collector mounted when its disclosure closes: requests and
          collected excerpts belong to this team, not to the panel's visibility. */}
      <TeamProgress
        key={`${chiefNode.thread.projectId}:${chiefNode.thread.id}`}
        root={chiefNode.thread}
        threads={threads}
        complete={contextComplete}
        offline={offline}
        onOpen={onOpen}
        onPrepareSummary={onPrepareSummary}
        id={resultsId}
        visible={resultsExpanded}
        onCollectionStatusChange={updateCollectionStatus}
      />

        <div id={bodyId} className="ff-agent-tray-body" hidden={!expanded}>
          {contextNotice ? <div className="ff-agent-context-note" role="status"><span>{contextNotice}</span>{onRefreshContext ? <button type="button" onClick={onRefreshContext} disabled={offline || refreshingContext}>Обновить</button> : null}</div> : null}
          <div className="ff-agent-tray-list" role="list" aria-label="Руководитель и дочерние агенты">
            {rows.map(({ node, depth }) => {
              const thread = node.thread;
              const title = threadTitle(thread);
              const chief = thread.id === chiefNode.thread.id;
              const active = thread.status === "running" || thread.status === "waiting_permission";
              const stopping = stoppingIds.has(thread.id);
              const provider = providerById.get(thread.providerId);
              // Opening the composer is a local navigation/draft action and must
              // stay available offline. Network state is enforced only on send.
              const composeDisabled = stopping || thread.status === "archived";
              const stopDisabled = offline || stopping;
              return (
                <div
                  className={`ff-agent-tray-row is-${thread.status} ${thread.id === selected.id ? "is-selected" : ""}`}
                  style={{ "--ff-agent-depth": depth } as CSSProperties}
                  role="listitem"
                  key={thread.id}
                >
                  <button
                    type="button"
                    className="ff-agent-tray-open"
                    onClick={() => { setPeekSelection(undefined); onOpen(thread.id); }}
                    aria-current={thread.id === selected.id ? "true" : undefined}
                    aria-label={`Открыть ${chief ? "руководителя" : "дочернего агента"} «${title}»`}
                  >
                    <span className={`ff-agent-tray-role is-${chief ? "chief" : "child"}`} aria-hidden="true">{chief ? <UsersRound size={14} /> : <GitFork size={13} />}</span>
                    <span className="ff-agent-tray-copy">
                      <span className="ff-agent-tray-title-line"><strong title={title}>{title}</strong><span className={`ff-agent-tray-status is-${thread.status}`}><span aria-hidden="true"><StatusMark status={thread.status} /></span>{statusLabel(thread)}</span></span>
                      <span className="ff-agent-tray-meta">
                        <span title={provider?.name ?? thread.providerId}>{provider?.name ?? providerLabel(thread.providerId)}</span>
                        <span title={`Модель: ${thread.model}`}>{thread.model}</span>
                        <span title={`Глубина рассуждений: ${effortLabel(thread.reasoningEffort, thread.providerId)}`}>{effortLabel(thread.reasoningEffort, thread.providerId)}</span>
                      </span>
                      <time className="ff-agent-tray-updated" dateTime={thread.updatedAt} title={`Обновлено ${absoluteTime(thread.updatedAt)}`}>{elapsedSince(thread.updatedAt, now)} назад</time>
                      {thread.status === "error" && thread.lastError ? <span className="ff-agent-tray-error" title={thread.lastError}>{thread.lastError}</span> : null}
                    </span>
                  </button>

                  <div className="ff-agent-tray-actions" role="group" aria-label={`Действия агента «${title}»`}>
                    {!chief && thread.id !== selected.id ? <button
                      type="button"
                      className={`is-peek ${peekedThread?.id === thread.id ? "is-active" : ""}`}
                      aria-label={`Просмотреть диалог агента «${title}» без перехода`}
                      aria-expanded={peekedThread?.id === thread.id}
                      aria-controls={peekedThread?.id === thread.id ? peekId : undefined}
                      title="Просмотреть диалог здесь"
                      onClick={(event) => {
                        peekTrigger.current = event.currentTarget;
                        setPeekSelection((current) => current?.chiefId === chiefNode.thread.id && current.threadId === thread.id
                          ? undefined : { chiefId: chiefNode.thread.id, threadId: thread.id });
                      }}
                    ><Eye size={15} /></button> : null}
                    <button
                      type="button"
                      className="is-compose"
                      onClick={() => { setPeekSelection(undefined); onCompose(thread.id); }}
                      disabled={composeDisabled}
                      aria-label={`Написать агенту «${title}»`}
                      title={stopping ? "Агент останавливается" : thread.status === "archived" ? "Сначала восстановите чат из архива" : offline ? "Открыть чат и подготовить черновик офлайн" : "Открыть чат и написать агенту"}
                    >
                      <MessageSquareText size={14} />
                      <span>Написать</span>
                    </button>
                    {active ? (
                      <button
                        type="button"
                        className="is-stop"
                        onClick={() => onStop(thread.id)}
                        disabled={stopDisabled}
                        aria-label={`Остановить агента «${title}»`}
                        title={offline ? "Нет подключения" : stopping ? "Останавливаем агента…" : "Остановить агента"}
                      >
                        {stopping ? <LoaderCircle className="cc-spin" size={14} /> : <Square size={12} fill="currentColor" />}
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      {peekedThread ? <AgentPeek
        key={`${peekedThread.projectId}:${chiefNode.thread.id}:${peekedThread.id}`}
        id={peekId}
        thread={peekedThread}
        title={threadTitle(peekedThread)}
        visible={expanded}
        offline={offline}
        stopping={stoppingIds.has(peekedThread.id)}
        onClose={() => { setPeekSelection(undefined); if (peekTrigger.current?.isConnected) peekTrigger.current.focus(); }}
        onOpen={() => { setPeekSelection(undefined); onOpen(peekedThread.id); }}
        onCompose={() => { setPeekSelection(undefined); onCompose(peekedThread.id); }}
        onReply={onReply}
        onStop={() => onStop(peekedThread.id)}
      /> : null}
    </section>
  );
}
