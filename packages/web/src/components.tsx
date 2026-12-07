import {
  AlertCircle,
  Check,
  ChevronDown,
  Circle,
  CircleDot,
  Clock3,
  Code2,
  Copy,
  FileCode2,
  LoaderCircle,
  Square,
  SquareTerminal,
  WrapText,
  X,
  XCircle,
} from "lucide-react";
import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ContentBlock, Thread, ToolCallBlock } from "@ff/shared";
import { localMarkdownTarget, parseMarkdownBlocks, parseMarkdownInline } from "./markdown.js";
import type { MarkdownBlock, MarkdownListBlock } from "./markdown.js";
import { isTopmostOverlay, registerOverlay } from "./overlay-stack.js";
import { assistantCopyText, projectTranscript, type TranscriptSegment } from "./transcript-model.js";
import { ThinkingPreview } from "./thinking-preview.js";

export type ConnectionState = "connecting" | "online" | "offline";

export function errorText(cause: unknown): string {
  if (cause instanceof DOMException && cause.name === "TimeoutError") return "Превышено время ожидания ответа от ff.";
  if (cause instanceof DOMException && cause.name === "AbortError") return "Запрос был прерван. Данные можно безопасно обновить или отправить повторно.";
  const candidate = cause && typeof cause === "object" ? cause as { code?: unknown; message?: unknown } : undefined;
  const code = typeof candidate?.code === "string" ? candidate.code : undefined;
  const message = typeof candidate?.message === "string" ? candidate.message : String(cause);
  const translated: Partial<Record<string, string>> = {
    active_child_limit: "У команды уже запущено максимальное число дочерних агентов. Дождитесь завершения одного из них.",
    body_too_large: "Запрос слишком большой.",
    children_exist: "Сначала удалите дочерних агентов.",
    conflict: "Действие конфликтует с уже выполняющейся операцией.",
    duplicate: "Такая запись уже существует.",
    direct_child_limit: "У команды уже создано максимальное число дочерних агентов.",
    environment_deleting: "Рабочая среда уже удаляется.",
    environment_in_use: "Рабочая среда используется активным чатом.",
    environment_unavailable: "Рабочая среда недоступна.",
    host_denied: "Этот адрес не разрешён локальным сервисом ff.",
    internal_error: "Внутренняя ошибка ff. Повторите действие или перезапустите сервис.",
    invalid_branch: "Указано некорректное имя Git-ветки.",
    invalid_cursor: "Некорректная позиция в истории сообщений.",
    invalid_environment: "Выбрана недопустимая рабочая среда.",
    invalid_environment_kind: "Выбран неизвестный тип рабочей среды.",
    invalid_file: "Файл недоступен или находится за пределами рабочей папки.",
    invalid_files: "Можно выбрать от 1 до 10 файлов.",
    invalid_json: "Сервер получил некорректные данные.",
    invalid_model: "Выбранная модель не поддерживается провайдером.",
    invalid_parent: "Невозможно связать агента с этим родительским чатом.",
    invalid_path: "Указан некорректный путь.",
    invalid_permission_decision: "Выбран недопустимый ответ на запрос разрешения.",
    invalid_permission_mode: "Выбран недопустимый режим доступа.",
    invalid_project_name: "Название проекта должно содержать от 1 до 120 символов.",
    invalid_provider: "Выбран неизвестный провайдер.",
    invalid_request: "Проверьте введённые данные и повторите действие.",
    invalid_reasoning_effort: "Эта глубина рассуждений не поддерживается выбранной моделью.",
    invalid_thread_mode: "Выбран недопустимый тип чата.",
    invalid_thread_title: "Название чата должно содержать от 1 до 120 символов.",
    invalid_workspace: "Не удалось подготовить рабочую папку Git.",
    idempotency_key_reused: "Этот ключ повтора уже использован для другого запроса.",
    loopback_required: "Системные окна доступны только при локальном подключении к ff.",
    model_unavailable: "Модель сейчас недоступна.",
    message_too_large: "Сообщение превышает допустимый размер.",
    not_found: "Запрошенный объект не найден.",
    origin_denied: "Эта страница не может обращаться к локальному сервису ff.",
    path_not_registered: "ff может открыть только подключённый проект, рабочую среду или файл внутри них.",
    path_unavailable: "Папка больше не существует.",
    parent_archived: "Сначала восстановите родительскую команду из архива.",
    permission_not_offered: "Провайдер не предложил такой вариант разрешения.",
    platform_unsupported: "Системный выбор папок и файлов сейчас поддерживается только на macOS.",
    project_deleting: "Проект уже удаляется.",
    project_creation_in_progress: "Дождитесь завершения создания рабочей среды проекта.",
    project_updating: "Дождитесь завершения обновления проекта.",
    provider_timeout: "Провайдер не ответил вовремя.",
    provider_cleanup_failed: "ff не смог подтвердить завершение процесса провайдера. Новые запуски заблокированы для защиты рабочей папки.",
    provider_unavailable: "Провайдер сейчас недоступен.",
    response_too_large: "Ответ ff слишком большой. Обновите чат; история будет загружена меньшими страницами.",
    client_message_id_conflict: "Этот идентификатор отправки уже занят другим сообщением.",
    queue_environment_unavailable: "Рабочая папка сообщения из очереди недоступна.",
    queue_capacity_exceeded: "Очередь заполнена. Сократите или удалите одно из ожидающих сообщений.",
    queue_item_delivered: "Это сообщение из очереди уже было доставлено агенту.",
    queue_edit_lease_conflict: "Это сообщение уже редактируется в другом окне. Дождитесь освобождения редактора.",
    queue_edit_lease_expired: "Время защищённого редактирования истекло. Набранный текст сохранён локально.",
    queue_item_starting: "Это сообщение уже запускается — дождитесь начала выполнения.",
    queue_pending: "Сначала будет выполнено сообщение, уже стоящее в очереди.",
    send_now_in_progress: "Уже выполняется отправка с прерыванием. Дождитесь её подтверждения; ваш текст сохранён.",
    send_now_recovery_required: "Не удалось подтвердить завершение отправки с прерыванием. Текст и идентификатор сохранены. Проверьте историю и состояние агента: новая отправка заблокирована, чтобы не прервать другую задачу.",
    queue_start_failed: "Не удалось запустить сообщение из очереди.",
    queue_supervisor_failed: "Не удалось восстановить очередь после перезапуска ff.",
    queue_snapshot_unrepresentable: "Очередь слишком велика для безопасного отображения. Удалите или сократите ожидающие сообщения.",
    queue_version_conflict: "Сообщение изменилось после загрузки. Набранный текст сохранён локально — откройте актуальную версию и повторите.",
    queued_attachment_unavailable: "Одно из вложений очереди больше недоступно.",
    system_action_failed: "Не удалось выполнить системное действие.",
    thread_archived: "Сначала восстановите чат из архива.",
    thread_active: "Сначала завершите или остановите текущий запуск.",
    thread_deleting: "Чат уже удаляется.",
    thread_reconfiguring: "Дождитесь обновления настроек чата.",
    thread_running: "Сначала остановите активный запуск.",
    turn_recovery_pending: "Предыдущий запуск был прерван. Подтвердите его состояние повторной отправкой или обновлением чата.",
    threads_running: "Сначала остановите активные чаты.",
    worktrees_exist: "Сначала удалите управляемые worktree.",
    manager_disposing: "Ядро ff завершает работу. Дождитесь следующего запуска.",
    workspace_cleanup_failed: "Рабочая папка заблокирована после сбоя завершения агента. Перезапустите ff перед новой записью.",
    workspace_busy: "Рабочая папка занята другим агентом. Сообщение можно поставить в очередь.",
    worktree_cleanup_failed: "Не удалось полностью убрать временный worktree. Проверьте состояние Git.",
    worktree_create_failed: "Не удалось создать отдельный Git worktree.",
    worktree_not_clean: "Worktree содержит незакоммиченные изменения и сохранён на диске. Сначала проверьте или зафиксируйте их.",
  };
  if (code && translated[code]) return translated[code]!;
  if (/failed to fetch|networkerror|load failed/iu.test(message)) return "Нет связи с ядром ff. Проверьте, что локальный сервис запущен.";
  return message;
}

export function relativeTime(value: string): string {
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) return value;
  const seconds = Math.round((timestamp - Date.now()) / 1_000);
  const formatter = new Intl.RelativeTimeFormat("ru-RU", { numeric: "auto" });
  if (Math.abs(seconds) < 60) return formatter.format(seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return formatter.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return formatter.format(hours, "hour");
  return formatter.format(Math.round(hours / 24), "day");
}

export function absoluteTime(value: string): string {
  const timestamp = new Date(value);
  return Number.isNaN(timestamp.getTime())
    ? value
    : new Intl.DateTimeFormat("ru-RU", {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(timestamp);
}

export function tokenCount(value: number): string {
  return new Intl.NumberFormat("ru-RU", { notation: value >= 10_000 ? "compact" : "standard" }).format(value);
}

export function statusLabel(thread: Thread): string {
  if (thread.status === "waiting_permission") return "Ждёт подтверждения";
  if (thread.status === "running") return "В работе";
  if (thread.status === "error") return "Ошибка";
  if (thread.status === "archived") return "В архиве";
  return "Готов";
}

export function providerLabel(providerId: string): string {
  if (providerId === "glm") return "GLM";
  if (providerId.includes("grok")) return "Grok";
  return providerId.replace(/^acp-/, "");
}

export function BrandMark(): ReactNode {
  return <div className="cc-brand-mark" aria-label="ff"><span /><span /></div>;
}

export function StatusMark({ status }: { status: Thread["status"] }): ReactNode {
  if (status === "running") return <LoaderCircle className="cc-spin" size={13} />;
  if (status === "waiting_permission") return <Clock3 size={13} />;
  if (status === "error") return <XCircle size={13} />;
  if (status === "archived") return <Circle size={12} />;
  return <CircleDot size={13} />;
}

export interface ConfirmationRequestGate {
  begin: () => { accepted: boolean; result: Promise<boolean> };
  settle: (confirmed: boolean) => boolean;
  activate: () => void;
  dispose: () => void;
  isActive: () => boolean;
}

/**
 * Single-flight confirmation primitive. Keeping it separate from React makes
 * the promise lifecycle explicit and testable: a second click is rejected,
 * settlement is idempotent, and unmount always resolves a pending caller.
 */
export function createConfirmationRequestGate(): ConfirmationRequestGate {
  let disposed = false;
  let pending: { resolve: (confirmed: boolean) => void } | undefined;

  function settle(confirmed: boolean): boolean {
    if (!pending) return false;
    const current = pending;
    pending = undefined;
    current.resolve(confirmed);
    return true;
  }

  return {
    begin() {
      if (disposed || pending) return { accepted: false, result: Promise.resolve(false) };
      let resolve!: (confirmed: boolean) => void;
      const result = new Promise<boolean>((next) => { resolve = next; });
      pending = { resolve };
      return { accepted: true, result };
    },
    settle,
    activate() {
      disposed = false;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      settle(false);
    },
    isActive: () => Boolean(pending),
  };
}

export interface ConfirmationDialogOptions {
  title: string;
  message: string;
  confirmLabel: string;
  tone?: "warning" | "danger";
}

export function useConfirmationDialog(): {
  requestConfirmation: (options: ConfirmationDialogOptions) => Promise<boolean>;
  confirmationDialog: ReactNode;
} {
  const gateRef = useRef<ConfirmationRequestGate | null>(null);
  if (!gateRef.current) gateRef.current = createConfirmationRequestGate();
  const gate = gateRef.current;
  const [request, setRequest] = useState<ConfirmationDialogOptions>();

  const requestConfirmation = useCallback((options: ConfirmationDialogOptions): Promise<boolean> => {
    const attempt = gate.begin();
    if (attempt.accepted) setRequest(options);
    return attempt.result;
  }, [gate]);

  const settle = useCallback((confirmed: boolean): void => {
    if (!gate.settle(confirmed)) return;
    setRequest(undefined);
  }, [gate]);

  // React StrictMode intentionally replays effect setup/cleanup in development.
  // Reactivate on setup while still resolving any request on every cleanup.
  useEffect(() => {
    gate.activate();
    return () => gate.dispose();
  }, [gate]);

  const confirmationDialog = request && typeof document !== "undefined"
    ? createPortal(
        <ConfirmationDialog options={request} onCancel={() => settle(false)} onConfirm={() => settle(true)} />,
        document.body,
      )
    : null;

  return { requestConfirmation, confirmationDialog };
}

function ConfirmationDialog({ options, onCancel, onConfirm }: {
  options: ConfirmationDialogOptions;
  onCancel: () => void;
  onConfirm: () => void;
}): ReactNode {
  const messageId = useId();
  const tone = options.tone ?? "warning";
  return (
    <Modal
      title={options.title}
      role="alertdialog"
      layer="confirmation"
      ariaDescribedBy={messageId}
      onClose={onCancel}
    >
      <div className={`cc-confirm-dialog is-${tone}`}>
        <div className="cc-confirm-message">
          <span className="cc-confirm-icon" aria-hidden="true"><AlertCircle size={19} /></span>
          <p id={messageId}>{options.message}</p>
        </div>
        <footer>
          <button type="button" className="cc-secondary-button" autoFocus onClick={onCancel}>Отмена</button>
          <button type="button" className={`cc-confirm-button is-${tone}`} onClick={onConfirm}>{options.confirmLabel}</button>
        </footer>
      </div>
    </Modal>
  );
}

export function Modal({
  title,
  description,
  wide = false,
  closeDisabled = false,
  role = "dialog",
  layer = "default",
  ariaDescribedBy,
  onClose,
  children,
}: {
  title: string;
  description?: string;
  wide?: boolean;
  closeDisabled?: boolean;
  role?: "dialog" | "alertdialog";
  layer?: "default" | "confirmation";
  ariaDescribedBy?: string;
  onClose: () => void;
  children: ReactNode;
}): ReactNode {
  const dialogRef = useRef<HTMLElement>(null);
  const stackTokenRef = useRef(Symbol("modal"));
  const titleId = useId();
  const descriptionId = useId();
  const closeRef = useRef(onClose);
  const closeDisabledRef = useRef(closeDisabled);
  // Capture the opener before commit. An autoFocus child may already own focus
  // by the time passive effects run.
  const previousFocusRef = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  closeRef.current = onClose;
  closeDisabledRef.current = closeDisabled;
  useEffect(() => {
    if (layer !== "confirmation") return;
    const lowerLayers = [...document.querySelectorAll<HTMLElement>(".cc-modal-backdrop:not(.is-confirmation)")]
      .map((backdrop) => ({
        backdrop,
        dialog: backdrop.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]'),
        inert: backdrop.inert,
        ariaHidden: backdrop.getAttribute("aria-hidden"),
        ariaModal: backdrop.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]')?.getAttribute("aria-modal") ?? null,
      }));
    for (const { backdrop, dialog } of lowerLayers) {
      backdrop.inert = true;
      backdrop.setAttribute("aria-hidden", "true");
      dialog?.removeAttribute("aria-modal");
    }
    return () => {
      for (const { backdrop, dialog, inert, ariaHidden, ariaModal } of lowerLayers) {
        backdrop.inert = inert;
        if (ariaHidden === null) backdrop.removeAttribute("aria-hidden");
        else backdrop.setAttribute("aria-hidden", ariaHidden);
        if (dialog) {
          if (ariaModal === null) dialog.removeAttribute("aria-modal");
          else dialog.setAttribute("aria-modal", ariaModal);
        }
      }
    };
  }, [layer]);
  useEffect(() => {
    const stackToken = stackTokenRef.current;
    const unregisterOverlay = registerOverlay(stackToken);
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      if (!isTopmostOverlay(stackToken)) return;
      if (event.key === "Escape" && !closeDisabledRef.current) {
        event.preventDefault();
        closeRef.current();
      }
      if (event.key !== "Tab" || !dialogRef.current) return;
      const focusable = [...dialogRef.current.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [href], [tabindex]:not([tabindex="-1"])',
      )].filter((element) => !element.hidden && getComputedStyle(element).display !== "none" && getComputedStyle(element).visibility !== "hidden");
      if (!focusable.length) {
        event.preventDefault();
        dialogRef.current.focus();
        return;
      }
      const first = focusable[0]!;
      const last = focusable.at(-1)!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    const frame = window.requestAnimationFrame(() => {
      if (!dialogRef.current?.contains(document.activeElement)) dialogRef.current?.focus();
    });
    return () => {
      const restoreFocus = unregisterOverlay();
      window.cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKeyDown);
      if (restoreFocus && previousFocusRef.current?.isConnected) previousFocusRef.current.focus();
    };
  }, []);

  return (
    <div
      className={`cc-modal-backdrop ${layer === "confirmation" ? "is-confirmation" : ""}`}
      role="presentation"
      onMouseDown={(event) => event.target === event.currentTarget && !closeDisabled && isTopmostOverlay(stackTokenRef.current) && onClose()}
    >
      <section
        ref={dialogRef}
        tabIndex={-1}
        className={`cc-modal ${wide ? "is-wide" : ""} ${layer === "confirmation" ? "is-confirmation" : ""}`}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={ariaDescribedBy ?? (description ? descriptionId : undefined)}
      >
        <header className="cc-modal-header">
          <div>
            <h2 id={titleId}>{title}</h2>
            {description ? <p id={descriptionId}>{description}</p> : null}
          </div>
          <button type="button" className="cc-icon-button" onClick={onClose} disabled={closeDisabled} aria-label={closeDisabled ? "Дождитесь завершения операции" : "Закрыть окно"}>
            <X size={18} />
          </button>
        </header>
        {children}
      </section>
    </div>
  );
}

async function copyText(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
}

export type OpenLocalPath = (path: string, line?: number) => void;

function InlineText({ text, onOpenLocalPath }: { text: string; onOpenLocalPath?: OpenLocalPath }): ReactNode {
  const tokens = parseMarkdownInline(text);
  return tokens.map((token, index) => {
    if (token.type === "code") return <code key={index}>{token.text}</code>;
    if (token.type === "strong") return <strong key={index}>{token.text}</strong>;
    if (token.type === "link") {
      if (!token.href) return <span className="cc-unsafe-link" title="Ссылка заблокирована" key={index}>{token.text}</span>;
      const external = /^https?:\/\//i.test(token.href);
      const local = localMarkdownTarget(token.href);
      if (local) {
        return onOpenLocalPath
          ? <button type="button" className="cc-local-file-link" onClick={() => onOpenLocalPath(local.path, local.line)} title={local.line ? `Показать файл в Finder · строка ${local.line}` : "Показать файл в Finder"} key={index}>{token.text}</button>
          : <span className="cc-unsafe-link" title="Локальный файл недоступен" key={index}>{token.text}</span>;
      }
      return <a href={token.href} target={external ? "_blank" : undefined} rel={external ? "noreferrer noopener" : undefined} key={index}>{token.text}</a>;
    }
    return <span key={index}>{token.text}</span>;
  });
}

export function CodeBlock({
  code,
  language,
  onError,
}: {
  code: string;
  language?: string;
  onError?: (message: string) => void;
}): ReactNode {
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const copiedTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    if (copiedTimer.current !== undefined) window.clearTimeout(copiedTimer.current);
  }, []);

  async function copy(): Promise<void> {
    try {
      await copyText(code);
      setCopied(true);
      if (copiedTimer.current !== undefined) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => {
        copiedTimer.current = undefined;
        setCopied(false);
      }, 1_500);
    } catch (cause) {
      onError?.(errorText(cause));
    }
  }

  return (
    <div className={`cc-code-block ${wrapped ? "is-wrapped" : ""}`}>
      <div className="cc-code-toolbar">
        <span>{language || "text"}</span>
        <span className="cc-code-toolbar-actions">
          <button type="button" onClick={() => setWrapped((value) => !value)} aria-label={wrapped ? "Отключить перенос строк" : "Переносить длинные строки"} aria-pressed={wrapped} title={wrapped ? "Показывать длинные строки с прокруткой" : "Переносить длинные строки"}><WrapText size={13} />{wrapped ? "Без переноса" : "Перенос"}</button>
          <button type="button" onClick={() => void copy()} aria-label={copied ? "Код скопирован" : "Копировать код"} aria-live="polite">
            {copied ? <Check size={13} /> : <Copy size={13} />}
            {copied ? "Скопировано" : "Копировать"}
          </button>
        </span>
      </div>
      <pre><code>{code}</code></pre>
    </div>
  );
}

function MarkdownList({ block, onOpenLocalPath }: { block: MarkdownListBlock; onOpenLocalPath?: OpenLocalPath }): ReactNode {
  const items = block.items.map((item, index) => (
    <li key={index}>
      <InlineText text={item.text} onOpenLocalPath={onOpenLocalPath} />
      {item.children.map((child, childIndex) => <MarkdownList block={child} onOpenLocalPath={onOpenLocalPath} key={childIndex} />)}
    </li>
  ));
  return block.ordered ? <ol start={block.start}>{items}</ol> : <ul>{items}</ul>;
}

function MarkdownBlockView({ block, onError, onOpenLocalPath }: { block: MarkdownBlock; onError?: (message: string) => void; onOpenLocalPath?: OpenLocalPath }): ReactNode {
  if (block.type === "code") return <CodeBlock language={block.language} code={block.code} onError={onError} />;
  if (block.type === "heading") {
    const content = <InlineText text={block.text} onOpenLocalPath={onOpenLocalPath} />;
    if (block.level === 1) return <h1>{content}</h1>;
    if (block.level === 2) return <h2>{content}</h2>;
    if (block.level === 3) return <h3>{content}</h3>;
    if (block.level === 4) return <h4>{content}</h4>;
    if (block.level === 5) return <h5>{content}</h5>;
    return <h6>{content}</h6>;
  }
  if (block.type === "list") return <MarkdownList block={block} onOpenLocalPath={onOpenLocalPath} />;
  if (block.type === "blockquote") {
    return <blockquote>{block.blocks.map((child, index) => <MarkdownBlockView block={child} onError={onError} onOpenLocalPath={onOpenLocalPath} key={index} />)}</blockquote>;
  }
  if (block.type === "table") {
    return (
      <div className="cc-markdown-table-scroll" tabIndex={0} role="region" aria-label="Таблица в сообщении">
        <table>
          <thead><tr>{block.headers.map((header, index) => <th scope="col" key={index}><InlineText text={header} onOpenLocalPath={onOpenLocalPath} /></th>)}</tr></thead>
          <tbody>{block.rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex}><InlineText text={cell} onOpenLocalPath={onOpenLocalPath} /></td>)}</tr>)}</tbody>
        </table>
      </div>
    );
  }
  return <p>{block.lines.map((line, index) => <span key={index}>{index ? <br /> : null}<InlineText text={line} onOpenLocalPath={onOpenLocalPath} /></span>)}</p>;
}

export function MarkdownText({ text, onError, onOpenLocalPath }: { text: string; onError?: (message: string) => void; onOpenLocalPath?: OpenLocalPath }): ReactNode {
  const deferredText = useDeferredValue(text);
  const blocks = useMemo(() => parseMarkdownBlocks(deferredText), [deferredText]);
  return (
    <div className="cc-markdown cc-prose">
      {blocks.map((block, index) => <MarkdownBlockView block={block} onError={onError} onOpenLocalPath={onOpenLocalPath} key={index} />)}
    </div>
  );
}

function stringValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function toolSummary(block: ToolCallBlock): string {
  if (block.title) return block.title;
  const input = block.input && typeof block.input === "object" ? block.input as Record<string, unknown> : {};
  const path = [input.path, input.file, input.filePath].find((value) => typeof value === "string");
  const command = [input.command, input.cmd].find((value) => typeof value === "string");
  const query = [input.query, input.pattern].find((value) => typeof value === "string");
  const name = block.name.toLowerCase();
  const phase = (labels: Record<ToolCallBlock["status"], string>): string => labels[block.status];
  if (name.includes("read")) return path
    ? phase({ pending: `Прочитать ${path}`, running: `Чтение ${path}`, completed: `Прочитан ${path}`, failed: `Ошибка чтения ${path}`, denied: `Чтение ${path} отклонено` })
    : phase({ pending: "Прочитать файл", running: "Чтение файла", completed: "Файл прочитан", failed: "Ошибка чтения файла", denied: "Чтение файла отклонено" });
  if (name.includes("write") || name.includes("edit") || name.includes("patch")) return path
    ? phase({ pending: `Изменить ${path}`, running: `Изменение ${path}`, completed: `Изменён ${path}`, failed: `Ошибка изменения ${path}`, denied: `Изменение ${path} отклонено` })
    : phase({ pending: "Изменить файлы", running: "Изменение файлов", completed: "Файлы изменены", failed: "Ошибка изменения файлов", denied: "Изменение файлов отклонено" });
  if (name.includes("shell") || name.includes("exec") || name.includes("bash")) return command
    ? phase({ pending: `Запустить: ${command}`, running: `Выполняется: ${command}`, completed: `Выполнено: ${command}`, failed: `Ошибка команды: ${command}`, denied: `Команда отклонена: ${command}` })
    : phase({ pending: "Запустить команду", running: "Выполнение команды", completed: "Команда выполнена", failed: "Ошибка команды", denied: "Команда отклонена" });
  if (name.includes("search") || name.includes("grep")) return query
    ? phase({ pending: `Найти: ${query}`, running: `Поиск: ${query}`, completed: `Найдено: ${query}`, failed: `Ошибка поиска: ${query}`, denied: `Поиск отклонён: ${query}` })
    : phase({ pending: "Найти в проекте", running: "Поиск по проекту", completed: "Поиск завершён", failed: "Ошибка поиска", denied: "Поиск отклонён" });
  if (name.includes("list")) return path
    ? phase({ pending: `Просмотреть ${path}`, running: `Просмотр ${path}`, completed: `Просмотрен ${path}`, failed: `Ошибка просмотра ${path}`, denied: `Просмотр ${path} отклонён` })
    : phase({ pending: "Просмотреть файлы", running: "Просмотр файлов", completed: "Файлы просмотрены", failed: "Ошибка просмотра файлов", denied: "Просмотр файлов отклонён" });
  return block.name;
}

function toolStatus(block: ToolCallBlock): string {
  if (block.status === "pending") return "В очереди";
  if (block.status === "running") return "Выполняется";
  if (block.status === "completed") return "Готово";
  if (block.status === "denied") return "Отклонено";
  return "Ошибка";
}

function countLabel(value: number, singular: string, few: string, many: string): string {
  const remainder = value % 100;
  if (remainder >= 11 && remainder <= 14) return `${value} ${many}`;
  const last = value % 10;
  if (last === 1) return `${value} ${singular}`;
  if (last >= 2 && last <= 4) return `${value} ${few}`;
  return `${value} ${many}`;
}

export function ToolBlock({ block, onError, onOpenLocalPath }: { block: ToolCallBlock; onError?: (message: string) => void; onOpenLocalPath?: OpenLocalPath }): ReactNode {
  return (
    <details className={`cc-tool-call status-${block.status}`}>
      <summary>
        <span className="cc-tool-icon"><SquareTerminal size={15} /></span>
        <span className="cc-tool-summary-copy">
          <strong title={toolSummary(block)}>{toolSummary(block)}</strong>
        </span>
        <span className="cc-tool-state">
          {block.status === "running" ? <LoaderCircle className="cc-spin" size={13} /> : block.status === "completed" ? <Check size={13} /> : block.status === "failed" ? <AlertCircle size={13} /> : null}
          {toolStatus(block)}
        </span>
        <ChevronDown className="cc-tool-chevron" size={15} />
      </summary>
      <div className="cc-tool-detail">
        {block.output ? (
          <div>
            <span className="cc-tool-detail-label">Результат</span>
            <CodeBlock code={block.output} onError={onError} />
          </div>
        ) : null}
        <details className="cc-tool-input">
          <summary>Параметры вызова</summary>
          <CodeBlock code={stringValue(block.input)} onError={onError} />
        </details>
        {block.locations?.length ? <div className="cc-tool-locations">{block.locations.map((location, index) => {
          const target = localMarkdownTarget(location);
          return <span key={`${location}-${index}`}>{index ? " · " : null}{target && onOpenLocalPath ? <button type="button" className="cc-tool-location-link" onClick={() => onOpenLocalPath(target.path, target.line)} title={target.line ? `Показать файл в Finder · строка ${target.line}` : "Показать файл в Finder"}>{location}</button> : location}</span>;
        })}</div> : null}
      </div>
    </details>
  );
}

function RawContentBlocks({ blocks, onError, onOpenLocalPath }: { blocks: readonly ContentBlock[]; onError?: (message: string) => void; onOpenLocalPath?: OpenLocalPath }): ReactNode {
  return blocks.map((block, index) => {
    if (block.type === "text") return <MarkdownText text={block.text} onError={onError} onOpenLocalPath={onOpenLocalPath} key={`text-${index}`} />;
    if (block.type === "thinking") {
      return (
        <details className="cc-thinking" key={`thinking-${index}`}>
          <summary><Code2 size={14} />Ход рассуждений<ChevronDown size={14} /></summary>
          <MarkdownText text={block.text} onError={onError} onOpenLocalPath={onOpenLocalPath} />
        </details>
      );
    }
    if (block.type === "tool_call") return <ToolBlock block={block} onError={onError} onOpenLocalPath={onOpenLocalPath} key={block.id} />;
    // Legacy persisted cancellation has no structured code. Match only the
    // core's exact normal-stop marker; cleanup/ownership failures stay alerts.
    if (block.message === "Turn cancelled.") {
      return <div className="cc-block-cancelled" role="status" key={`cancelled-${index}`}><Square size={13} aria-hidden="true" />Остановлено пользователем</div>;
    }
    return <div className="cc-block-error" role="alert" key={`error-${index}`}>
      <details>
        <summary><AlertCircle size={15} /><span title={block.message}>{block.message}</span><ChevronDown size={14} /></summary>
        <CodeBlock code={block.message} onError={onError} />
      </details>
    </div>;
  });
}

function ActivityGroup({ segment, live = false, onError, onOpenLocalPath }: {
  segment: Extract<TranscriptSegment, { type: "activity" }>;
  live?: boolean;
  onError?: (message: string) => void;
  onOpenLocalPath?: OpenLocalPath;
}): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const { tools, failed, denied, running, pending, thinking } = segment.summary;
  const working = running + pending > 0;
  const lastBlock = segment.blocks.at(-1);
  const activeThinking = live && lastBlock?.type === "thinking";
  // The bar reflects successful tool calls only. A rejected or failed call is
  // deliberately not advanced as though it were a successful action.
  const completed = tools - failed - denied - running - pending;
  const executionLabel = `Выполнено ${completed} из ${tools}`;
  const count = tools
    ? countLabel(tools, "действие", "действия", "действий")
    : countLabel(thinking, "рассуждение", "рассуждения", "рассуждений");
  const title = working
    ? (running ? "Выполняются действия" : "Действия ожидают запуска")
    : tools ? "Действия агента" : `Ход рассуждений · ${count}`;
  return <details className="ff-transcript-activity" onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary>
      {activeThinking && !expanded ? <ThinkingPreview text={lastBlock.text} active /> : <>
        {working ? <LoaderCircle size={14} className="cc-spin" /> : <Code2 size={14} />}
        <span>{title}</span>
      </>}
      {failed ? <small className="is-error"><AlertCircle size={12} />{countLabel(failed, "ошибка", "ошибки", "ошибок")}</small> : null}
      {denied ? <small className="is-warning">{countLabel(denied, "отклонение", "отклонения", "отклонений")}</small> : null}
      <ChevronDown size={14} className="ff-activity-chevron" />
      {tools ? <>
        <span className="ff-activity-counter">{executionLabel}</span>
        <progress
          className="ff-activity-progress"
          value={completed}
          max={tools}
          aria-label={`${executionLabel} известных действий агента.`}
        />
      </> : null}
    </summary>
    {expanded ? <div className="ff-transcript-activity-body"><RawContentBlocks blocks={segment.blocks} onError={onError} onOpenLocalPath={onOpenLocalPath} /></div> : null}
  </details>;
}

export function ContentBlocks({ blocks, live = false, onError, onOpenLocalPath }: { blocks: ContentBlock[]; live?: boolean; onError?: (message: string) => void; onOpenLocalPath?: OpenLocalPath }): ReactNode {
  const segments = useMemo(() => projectTranscript(blocks), [blocks]);
  return segments.map((segment) => segment.type === "activity"
    ? <ActivityGroup key={segment.key} segment={segment} live={live && segment === segments.at(-1)} onError={onError} onOpenLocalPath={onOpenLocalPath} />
    : <RawContentBlocks key={segment.key} blocks={[segment.block]} onError={onError} onOpenLocalPath={onOpenLocalPath} />);
}

export function MessageCopyAction({ blocks, onError }: { blocks: ContentBlock[]; onError?: (message: string) => void }): ReactNode {
  const text = useMemo(() => assistantCopyText(blocks), [blocks]);
  const [state, setState] = useState<"idle" | "copying" | "copied">("idle");
  const [failure, setFailure] = useState<string>();
  const alive = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; clearTimeout(timer.current); };
  }, []);
  async function copy(): Promise<void> {
    if (state === "copying") return;
    setState("copying");
    setFailure(undefined);
    try {
      await copyText(text);
      if (!alive.current) return;
      setState("copied");
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setState("idle"), 1800);
    } catch {
      if (!alive.current) return;
      setState("idle");
      const message = "Не удалось скопировать. Выделите текст ответа и скопируйте вручную.";
      setFailure(message);
      onError?.(message);
    }
  }
  if (!text.trim()) return null;
  return <footer className="ff-message-actions">
    <button type="button" onClick={() => void copy()} disabled={state === "copying"} aria-label={state === "copied" ? "Ответ скопирован" : "Скопировать ответ"} title="Скопировать текст ответа без команд и рассуждений">
      {state === "copied" ? <Check size={14} /> : <Copy size={14} />}
    </button>
    <span role="status">{state === "copied" ? "Скопировано" : failure ?? ""}</span>
  </footer>;
}

export function EmptyState({ icon, title, body, action }: { icon: ReactNode; title: string; body: string; action?: ReactNode }): ReactNode {
  return (
    <div className="cc-empty-state">
      <div className="cc-empty-icon">{icon}</div>
      <h2>{title}</h2>
      <p>{body}</p>
      {action}
    </div>
  );
}

export function LoadingRows({ count = 4 }: { count?: number }): ReactNode {
  return (
    <div className="cc-loading-rows" role="status" aria-live="polite" aria-busy="true">
      <span className="cc-sr-only">Загрузка…</span>
      {Array.from({ length: count }, (_, index) => <div className="cc-loading-row" aria-hidden="true" key={index}><span /><span /></div>)}
    </div>
  );
}

export function InlineError({ message, retry, title = "Не удалось загрузить данные" }: { message: string; retry?: () => void; title?: string }): ReactNode {
  return (
    <div className="cc-inline-error" role="alert">
      <AlertCircle size={17} />
      <div><strong>{title}</strong><span>{message}</span></div>
      {retry ? <button type="button" onClick={retry}>Повторить</button> : null}
    </div>
  );
}

export function FileGlyph(): ReactNode {
  return <FileCode2 size={15} />;
}
