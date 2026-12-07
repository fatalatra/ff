import { ArrowUpRight, ChevronDown, ChevronRight, ClipboardList, FileText, LoaderCircle, Square } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Thread, ThreadStatus } from "@ff/shared";
import { api, isApiTimeout } from "./api.js";
import { errorText } from "./components.js";
import { buildTeamReport, collectTeamChild, countTeamStates, loadedTeamThreads, TEAM_COLLECTION_TIMEOUT_MS, TEAM_RESULT_LIMIT, TEAM_STATUS_LABELS, TeamSummaryPreparationGate, teamThreadTitle } from "./team-progress-state.js";
import type { TeamResult } from "./team-progress-state.js";
import "./team-progress.css";

export interface TeamProgressProps {
  root: Thread;
  threads: Thread[];
  complete: boolean;
  offline: boolean;
  onOpen: (id: string) => void;
  onPrepareSummary: (rootId: string, text: string) => boolean;
  /** Presentation only: hiding the panel never cancels its collection. */
  visible?: boolean;
  id?: string;
  onCollectionStatusChange?: (status: TeamCollectionStatus) => void;
}

export interface TeamCollectionStatus {
  rootKey: string;
  phase: "idle" | "collecting" | "draining";
  settled: number;
  total: number;
  hasCollection: boolean;
  partial: boolean;
}

interface Collection {
  rootKey: string;
  root: Thread;
  results: TeamResult[];
  loadedCount: number;
  complete: boolean;
  startedAt: string;
  stopped: boolean;
}

interface CollectionJob {
  rootKey: string;
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
}

const STATUS_ORDER: ThreadStatus[] = ["running", "waiting_permission", "error", "idle", "archived"];

export function TeamProgress({ root, threads, complete, offline, onOpen, onPrepareSummary, visible = true, id, onCollectionStatusChange }: TeamProgressProps): ReactNode {
  const rootKey = `${root.projectId}:${root.id}`;
  const latestRootKey = useRef(rootKey);
  latestRootKey.current = rootKey;
  const mounted = useRef(true);
  const currentJob = useRef<CollectionJob | undefined>(undefined);
  const [operation, setOperation] = useState<"collecting" | "draining">();
  const [collection, setCollection] = useState<Collection>();
  const [expanded, setExpanded] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const [summaryNotice, setSummaryNotice] = useState<string>();
  const summaryPreparation = useMemo(() => new TeamSummaryPreparationGate(), []);
  const panelId = useId();
  const headingId = useId();
  const team = useMemo(() => loadedTeamThreads(root, threads), [root, threads]);
  const counts = useMemo(() => countTeamStates(team), [team]);
  const children = team.slice(1);
  const visibleCollection = collection?.rootKey === rootKey ? collection : undefined;
  const hasCollection = Boolean(visibleCollection);
  const summaryPrepared = Boolean(visibleCollection && summaryPreparation.isPrepared(visibleCollection));
  const results = visibleCollection?.results ?? [];
  const messages = results.filter((item) => item.outcome === "message").length;
  const settled = results.filter((item) => item.outcome !== "pending").length;
  const unavailable = results.filter((item) => item.outcome === "error" || item.outcome === "cancelled" || item.outcome === "unfinished").length;
  const partial = Boolean(visibleCollection && (!visibleCollection.complete || visibleCollection.loadedCount > results.length || unavailable || visibleCollection.stopped || results.some((item) => item.incomplete)));

  useEffect(() => {
    onCollectionStatusChange?.({ rootKey, phase: operation ?? "idle", settled, total: results.length, hasCollection, partial });
  }, [onCollectionStatusChange, rootKey, operation, settled, results.length, hasCollection, partial]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (currentJob.current) {
        currentJob.current.controller.abort();
        clearTimeout(currentJob.current.timer);
      }
    };
  }, []);

  useEffect(() => {
    setCollection(undefined);
    setExpanded(false);
    setActionError(undefined);
    setSummaryNotice(undefined);
    if (currentJob.current && currentJob.current.rootKey !== rootKey) {
      currentJob.current.controller.abort();
      clearTimeout(currentJob.current.timer);
      setOperation("draining");
    }
  }, [rootKey]);

  function cancelCollection(reason = "Сбор остановлен пользователем."): void {
    const job = currentJob.current;
    if (!job) return;
    job.controller.abort();
    clearTimeout(job.timer);
    setOperation("draining");
    setCollection((current) => current?.rootKey === job.rootKey ? {
      ...current,
      stopped: true,
      results: current.results.map((item) => item.outcome === "pending" ? { ...item, outcome: "cancelled", detail: reason } : item),
    } : current);
  }

  async function collect(): Promise<void> {
    if (offline || currentJob.current || !children.length) return;
    const selected = children.slice(0, TEAM_RESULT_LIMIT);
    const job: CollectionJob = { rootKey, controller: new AbortController() };
    currentJob.current = job;
    setOperation("collecting");
    setExpanded(true);
    setActionError(undefined);
    setSummaryNotice(undefined);
    setCollection({ rootKey, root, results: selected.map((thread) => ({ thread, outcome: "pending" })), loadedCount: children.length, complete, startedAt: new Date().toISOString(), stopped: false });
    job.timer = setTimeout(() => {
      if (mounted.current && currentJob.current === job) cancelCollection("Сбор остановлен по общему лимиту 45 секунд. Полученные выдержки сохранены в этом окне.");
    }, TEAM_COLLECTION_TIMEOUT_MS);
    let cursor = 0;
    async function worker(): Promise<void> {
      while (!job.controller.signal.aborted && cursor < selected.length) {
        const thread = selected[cursor++]!;
        let result: TeamResult;
        try {
          result = await collectTeamChild(thread, { signal: job.controller.signal, readPage: api.thread });
        } catch (cause) {
          result = { thread, outcome: "error", detail: isApiTimeout(cause) ? "Истёк срок ожидания API (до 30 секунд на запрос)." : errorText(cause).slice(0, 500) };
        }
        if (!mounted.current || job.controller.signal.aborted || currentJob.current !== job || latestRootKey.current !== job.rootKey) return;
        setCollection((current) => current?.rootKey === job.rootKey ? { ...current, results: current.results.map((item) => item.thread.id === thread.id ? result : item) } : current);
      }
    }
    try {
      // Queued admission aborts immediately. Already-running API promises keep
      // their slots until the native timeout/completion, so remounts stay bounded.
      await Promise.all(Array.from({ length: Math.min(3, selected.length) }, () => worker()));
    } finally {
      clearTimeout(job.timer);
      if (currentJob.current === job) {
        currentJob.current = undefined;
        if (mounted.current) setOperation(undefined);
      }
    }
  }

  function prepareSummary(): void {
    if (!visibleCollection || operation || summaryPrepared || root.status === "archived" || latestRootKey.current !== visibleCollection.rootKey) return;
    try {
      const accepted = summaryPreparation.prepare(visibleCollection, () => onPrepareSummary(root.id, buildTeamReport(visibleCollection)));
      setActionError(accepted ? undefined : "Не удалось добавить сводку в черновик. Собранные выдержки остаются здесь; проверьте уведомление редактора.");
      setSummaryNotice(accepted ? "Сводка добавлена в черновик руководителя. Сообщение не отправлено." : undefined);
    } catch (cause) {
      setActionError(errorText(cause));
    }
  }

  return (
    <section id={id} className="ff-team-progress" hidden={!visible} aria-labelledby={headingId}>
      <header className="ff-team-progress-header">
        <div><strong id={headingId}>Итоги команды</strong><small>Сохранённые ответы агентов</small></div>
        <button type="button" onClick={() => void collect()} disabled={offline || Boolean(operation) || !children.length} title={offline ? "Нет подключения" : operation ? "Дождитесь завершения текущего сбора" : !children.length ? "В загруженном контексте нет дочерних агентов" : "Прочитать последние сохранённые ответы, ничего не отправляя"}>
          {operation === "collecting" ? <LoaderCircle size={14} className="cc-spin" /> : <ClipboardList size={14} />}Собрать итоги
        </button>
      </header>
      <details className="ff-team-state-details">
        <summary><ChevronRight size={13} aria-hidden="true" />Состояния · {complete ? `Чатов: ${team.length}` : `Загружено чатов: ${team.length}`}</summary>
        <ul className="ff-team-state-counts" aria-label="Состояния загруженных чатов, включая руководителя">{STATUS_ORDER.filter((status) => counts[status] > 0).map((status) => <li className={`is-${status}`} key={status}><i aria-hidden="true" /><span>{TEAM_STATUS_LABELS[status]}</span><b>{counts[status]}</b></li>)}</ul>
        <p className="ff-team-progress-note">«Без активного запуска» не означает, что задача выполнена.{!children.length ? " В загруженном контексте нет дочерних агентов." : ""}{!complete ? " Показана только загруженная часть команды." : ""}{offline ? " Нет связи: состояния могли устареть." : ""}</p>
      </details>
      {operation ? <div className="ff-team-collection-status" role="status"><LoaderCircle size={13} className="cc-spin" /><span>{operation === "draining" ? "Сбор остановлен. Завершаем уже отправленные запросы — до 30 секунд; новые не запускаются." : `Читаем сохранённые ответы: ${settled} из ${results.length}. Не больше трёх запросов одновременно.`}</span>{operation === "collecting" ? <button type="button" onClick={() => cancelCollection()}><Square size={11} />Остановить сбор</button> : null}</div> : null}
      {visibleCollection ? <>
        <button type="button" className="ff-team-results-toggle" aria-expanded={expanded} aria-controls={expanded ? panelId : undefined} onClick={() => setExpanded((value) => !value)}>
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<span>Сохранённые ответы · {messages}</span><small>{partial ? "Частичный сбор" : operation ? "Собираем" : "Снимки чатов"}</small>
        </button>
        {expanded ? <div className="ff-team-results" id={panelId}>
          <p className="ff-team-results-scope">{new Date(visibleCollection.startedAt).toLocaleString("ru-RU")} · выбрано {results.length} из {visibleCollection.loadedCount} загруженных дочерних чатов.{visibleCollection.loadedCount > results.length ? ` Лимит одного сбора — ${TEAM_RESULT_LIMIT}.` : ""} Это отдельные снимки, не оценка качества. Текущие незавершённые ответы не включены.</p>
          <ol>{results.map((result) => <li key={result.thread.id} className={`is-${result.outcome}`}>
            <div className="ff-team-result-heading"><button type="button" onClick={() => onOpen(result.thread.id)}><strong>{teamThreadTitle(result.thread)}</strong><ArrowUpRight size={13} /></button><small>{TEAM_STATUS_LABELS[result.thread.status]}</small></div>
            {result.outcome === "pending" ? <p className="ff-team-result-note">Ожидаем сохранённый ответ…</p> : null}
            {result.sourceAt ? <p className="ff-team-result-source">Сохранённое сообщение · <time dateTime={result.sourceAt}>{new Date(result.sourceAt).toLocaleString("ru-RU")}</time>{result.shortened ? " · выдержка сокращена" : ""}</p> : null}
            {result.excerpt ? <details><summary><FileText size={13} />Показать выдержку</summary><pre>{result.excerpt}</pre></details> : null}
            {result.detail ? <p className="ff-team-result-note">{result.detail}</p> : null}
          </li>)}</ol>
          <footer><span>Текст появится в черновике руководителя. Отправка — отдельно.</span><button type="button" onClick={prepareSummary} disabled={Boolean(operation) || !settled || summaryPrepared || root.status === "archived"} title={root.status === "archived" ? "Сначала восстановите чат руководителя" : summaryPrepared ? "Эта сводка уже добавлена. Для новой сводки соберите итоги заново." : "Подготовить фактическую сводку без отправки"}><FileText size={14} />{summaryPrepared ? "Сводка уже в черновике" : "В черновик руководителя"}</button></footer>
        </div> : null}
      </> : null}
      {actionError ? <p className="ff-team-action-error" role="alert">{actionError}</p> : null}
      {summaryNotice ? <p className="ff-team-progress-note" role="status">{summaryNotice}</p> : null}
    </section>
  );
}
