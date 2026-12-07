import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUp, Bot, FolderOpen, Gauge, GitBranch, LoaderCircle, ShieldCheck } from "lucide-react";
import { API_LIMITS, PROJECTLESS_PROJECT_ID, type Environment, type PermissionMode, type Project, type ProviderInfo, type ReasoningEffort } from "@ff/shared";
import { api } from "./api.js";
import { errorText } from "./components.js";
import { safeSessionStorage, storageIsPersistent } from "./safe-storage.js";
import { canEditAfterDraftFailure, loadDraftChatState, saveDraftChatState, settleDraftChatRequest, type DraftChatCreateOptions, type DraftChatState } from "./draft-chat-state.js";
import { SelectMenu, type SelectMenuOption } from "./select-menu.js";
import "./draft-chat.css";

const CHECKOUT = "__project_checkout__";
const NEW_WORKTREE = "__new_worktree__";
const PICK_FOLDER = "__pick_folder__";
export type { DraftChatCreateOptions } from "./draft-chat-state.js";

interface DraftChatProps {
  projects: Project[];
  providers: ProviderInfo[];
  environments: Environment[];
  draftId: string;
  recoveryDrafts?: DraftChatState[];
  offline: boolean;
  onCreate: (options: DraftChatCreateOptions) => Promise<boolean>;
  onAddProject: (path: string) => Promise<Project>;
  onOpenDraft?: (id: string) => void;
  onError: (message: string) => void;
}

const effortLabels: Record<ReasoningEffort, string> = {
  default: "Авто", none: "Выкл", low: "Низкая", medium: "Средняя", high: "Высокая", xhigh: "Максимальная",
};
const accessOptions: SelectMenuOption[] = [
  { value: "ask", label: "Спрашивать", description: "Подтверждать действия агента" },
  { value: "accept_edits", label: "Разрешить правки", description: "Изменять файлы, спрашивать перед командами" },
  { value: "auto", label: "Полный доступ", description: "Выполнять действия без подтверждения" },
  { value: "read_only", label: "Только чтение", description: "Изучать проект без изменений" },
];

/** A local draft becomes a real thread only when the first message is sent. */
export function DraftChat({ projects, providers, environments, draftId, recoveryDrafts = [], offline, onCreate, onAddProject, onOpenDraft, onError }: DraftChatProps): ReactNode {
  const [saved] = useState(() => loadDraftChatState(safeSessionStorage, draftId));
  // A missing entry is possible only if storage was manually cleared while the
  // screen was mounted. Keep the in-memory editor usable; do not resurrect a
  // different draft or a pending request.
  const initial = saved ?? { id: draftId, prompt: "", projectId: "", environmentValue: CHECKOUT, permissionMode: "ask" as PermissionMode };
  const [pending, setPending] = useState(saved?.pending);
  const [prompt, setPrompt] = useState(() => initial.prompt);
  const [projectId, setProjectId] = useState(() => saved?.pending?.projectId ?? initial.projectId);
  const [addedProject, setAddedProject] = useState<Project>();
  const [environmentValue, setEnvironmentValue] = useState(saved?.pending
    ? saved.pending.isolate ? NEW_WORKTREE : saved.pending.environmentId ?? CHECKOUT
    : initial.environmentValue);
  const [modelChoice, setModelChoice] = useState<string | undefined>(saved?.pending ? JSON.stringify([saved.pending.providerId, saved.pending.model]) : initial.modelChoice);
  const [effort, setEffort] = useState<ReasoningEffort | undefined>(saved?.pending?.reasoningEffort ?? initial.effort);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(saved?.pending?.permissionMode ?? initial.permissionMode);
  const [storagePersistent, setStoragePersistent] = useState(true);
  const [working, setWorking] = useState<"sending" | "picking">();
  const [loadedEnvironments, setLoadedEnvironments] = useState<{ projectId: string; items: Environment[] }>();
  const locked = Boolean(working || pending);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const textarea = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setStoragePersistent(safeSessionStorage.isPersistent()); }, []);
  useEffect(() => {
    if (!projectId || offline) return;
    let active = true;
    void api.environments(projectId).then((result) => {
      if (active) setLoadedEnvironments({ projectId, items: result });
    }).catch((cause: unknown) => {
      if (active) onError(errorText(cause));
    });
    return () => { active = false; };
  }, [projectId, offline]);

  // The daemon-owned row exists solely to group ordinary chats in the
  // navigator. It is never a folder the picker may select.
  const visibleProjects = projects.filter((item) => item.id !== PROJECTLESS_PROJECT_ID);
  const allProjects = addedProject && !visibleProjects.some((item) => item.id === addedProject.id) ? [...visibleProjects, addedProject] : visibleProjects;
  const project = projectId === PROJECTLESS_PROJECT_ID ? undefined : allProjects.find((item) => item.id === projectId);
  const projectless = !project;
  const availableProviders = providers.filter((item) => item.health.ok && item.models.length > 0);
  const choices = availableProviders.flatMap((provider) => provider.models.map((model) => ({ provider, model, value: JSON.stringify([provider.id, model.id]) })));
  const preferredProvider = availableProviders.find((item) => item.id === project?.defaultProviderId) ?? availableProviders[0];
  const preferredModel = preferredProvider?.models.find((item) => item.id === project?.defaultModel)
    ?? preferredProvider?.models.find((item) => item.isDefault) ?? preferredProvider?.models[0];
  const selection = modelChoice
    ? choices.find((item) => item.value === modelChoice)
    : choices.find((item) => item.provider.id === preferredProvider?.id && item.model.id === preferredModel?.id);
  const efforts = selection?.model.reasoningEfforts?.length ? selection.model.reasoningEfforts : ["default" as const];
  const selectedEffort = effort && efforts.includes(effort) ? effort : selection?.model.defaultReasoningEffort ?? efforts[0] ?? "default";
  const rememberedModel = modelChoice ?? selection?.value;
  const rememberedEffort = effort ?? selectedEffort;
  // A personal chat has no local workspace. The daemon enforces this too, but
  // the control must not imply that “full access” can touch user files.
  const effectivePermissionMode: PermissionMode = projectless ? "read_only" : permissionMode;
  useEffect(() => {
    const saved = saveDraftChatState(safeSessionStorage, { id: draftId, prompt, projectId, environmentValue, modelChoice: rememberedModel, effort: rememberedEffort, permissionMode, pending });
    setStoragePersistent(saved && storageIsPersistent(safeSessionStorage));
  }, [draftId, prompt, projectId, environmentValue, rememberedModel, rememberedEffort, permissionMode, pending]);
  const projectEnvironments = (loadedEnvironments?.projectId === projectId ? loadedEnvironments.items : environments)
    .filter((item) => item.projectId === projectId);
  const selectedEnvironment = projectEnvironments.find((item) => item.id === environmentValue);
  const environmentValid = environmentValue === CHECKOUT || environmentValue === NEW_WORKTREE || Boolean(selectedEnvironment);
  const tooLong = Array.from(prompt).length > API_LIMITS.messageChars;
  const blocked = offline ? "Нет связи с ff. Черновик сохранён."
    : !selection ? "Выберите доступную модель. Подключения можно проверить в настройках."
        : !environmentValid ? "Эта рабочая папка больше недоступна. Выберите другую."
          : tooLong ? "Сообщение слишком длинное." : undefined;

  function chooseProject(nextId: string): void {
    if (busyRef.current || pending) return;
    setProjectId(nextId);
    setEnvironmentValue((current) => current === NEW_WORKTREE ? NEW_WORKTREE : CHECKOUT);
  }

  async function pickFolder(): Promise<void> {
    if (busyRef.current || pending || offline) return;
    busyRef.current = true;
    setWorking("picking");
    try {
      const result = await api.pickDirectory();
      if (result.status !== "selected" || !mounted.current) return;
      const nextProject = await onAddProject(result.path);
      if (mounted.current) {
        setAddedProject(nextProject);
        setProjectId(nextProject.id);
        setEnvironmentValue((current) => current === NEW_WORKTREE ? NEW_WORKTREE : CHECKOUT);
        textarea.current?.focus();
      }
    } catch (cause) {
      if (mounted.current) onError(errorText(cause));
    } finally {
      busyRef.current = false;
      if (mounted.current) setWorking(undefined);
    }
  }

  async function submit(): Promise<void> {
    if (busyRef.current || offline || (!pending && (blocked || !prompt.trim() || !selection))) return;
    const request = pending ?? (selection ? {
      clientRequestId: globalThis.crypto?.randomUUID?.() ?? `create-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
      // An empty project is a real choice: the server creates a private
      // projectless workspace for this chat, without gaining file access.
      projectId: project?.id ?? "", prompt: prompt.trim(), providerId: selection.provider.id, model: selection.model.id,
      reasoningEffort: selectedEffort, permissionMode: effectivePermissionMode,
      ...(project && (environmentValue === NEW_WORKTREE ? { isolate: true }
        : environmentValue === CHECKOUT ? {} : { environmentId: environmentValue })),
    } : undefined);
    if (!request) return;
    // A create call without a durable immutable request ID can create a
    // duplicate chat after a reload. Keep the editor untouched and ask the
    // user to free browser storage first.
    if (!storageIsPersistent(safeSessionStorage)
      || !saveDraftChatState(safeSessionStorage, { id: draftId, prompt, projectId, environmentValue, modelChoice, effort, permissionMode, pending: request })) {
      setStoragePersistent(false);
      onError("Не удалось надёжно сохранить черновик. Освободите место в данных сайта и повторите отправку — текст не потерян.");
      return;
    }
    const wasPending = Boolean(pending);
    busyRef.current = true;
    setWorking("sending");
    setPending(request);
    try {
      const created = await onCreate(request);
      if (created) {
        // A successful creation can unmount this screen before its promise settles.
        // Clear only this submitted draft, never a newer draft in another screen.
        settleDraftChatRequest(safeSessionStorage, draftId, request, true);
        if (mounted.current) { setPrompt(""); setPending(undefined); }
      } else if (!wasPending) {
        // Root prechecks returned before any request was dispatched.
        settleDraftChatRequest(safeSessionStorage, draftId, request, false);
        if (mounted.current) setPending(undefined);
      }
    } catch (cause) {
      if (canEditAfterDraftFailure(cause, wasPending)) {
        settleDraftChatRequest(safeSessionStorage, draftId, request, false);
        if (mounted.current) setPending(undefined);
      }
      if (mounted.current) onError(errorText(cause));
    } finally {
      busyRef.current = false;
      if (mounted.current) setWorking(undefined);
    }
  }

  const environmentOptions: SelectMenuOption[] = [
    { value: CHECKOUT, label: "Рабочая папка", description: project?.path },
    ...projectEnvironments.filter((item) => item.kind === "worktree").map((item) => ({ value: item.id, label: item.branch ?? item.path, description: item.path })),
    { value: NEW_WORKTREE, label: "Новый worktree", description: "Отдельная ветка и папка выбранного проекта" },
  ];
  // Explicitly targeted checkout IDs are valid too, without masquerading as worktrees.
  if (selectedEnvironment?.kind === "checkout") environmentOptions.unshift({ value: selectedEnvironment.id, label: "Рабочая папка", description: selectedEnvironment.path });

  return <section className="cc-draft-chat" aria-label="Новый чат">
    <div className="cc-draft-chat-content">
      <header><h1>Что будем делать?</h1><p>Опишите задачу. Папку проекта можно выбрать при необходимости.</p></header>
      <form className="cc-draft-composer" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <textarea ref={textarea} autoFocus value={prompt} readOnly={Boolean(pending)} disabled={Boolean(working)} aria-label="Сообщение нового чата"
          placeholder="Спросите, исследуйте или поручите задачу…" rows={4}
          onChange={(event) => setPrompt(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submit(); } }} />
        <div className="cc-draft-composer-controls">
          <SelectMenu value={selection?.value ?? ""} options={[...(!selection ? [{ value: "", label: "Выбрать модель", disabled: true }] : []), ...choices.map(({ value, provider, model }) => ({ value, label: model.name, group: provider.name }))]}
            onChange={(value) => { setModelChoice(value); setEffort(undefined); }} ariaLabel="Модель нового чата" compactLabel={selection?.model.name ?? "Выбрать модель"} disabled={locked} icon={<Bot size={17} />} />
          <SelectMenu value={selectedEffort} options={efforts.map((value) => ({ value, label: selection?.provider.id === "glm" && value === "high" ? "Вкл" : effortLabels[value] }))}
            onChange={(value) => setEffort(value as ReasoningEffort)} ariaLabel="Глубина рассуждений" disabled={locked || !selection || efforts.length < 2} icon={<Gauge size={16} />} />
          <SelectMenu value={effectivePermissionMode} options={projectless ? [{ value: "read_only", label: "Без доступа к файлам", description: "Обычный чат не использует локальную папку" }] : accessOptions} onChange={(value) => setPermissionMode(value as PermissionMode)} ariaLabel="Доступ агента" disabled={locked || projectless} icon={<ShieldCheck size={16} />} />
          <button className={`cc-draft-send${pending ? " is-retry" : ""}`} type="submit" disabled={Boolean(working) || offline || (!pending && (Boolean(blocked) || !prompt.trim()))} aria-label={pending ? "Повторить отправку" : "Отправить и начать чат"} title={pending ? "Повторить тот же запрос" : blocked ?? "Отправить сообщение"}>
            {working === "sending" ? <LoaderCircle size={20} className="cc-spin" /> : <ArrowUp size={21} />}
            {pending && <span>{working === "sending" ? "Отправляем…" : "Повторить отправку"}</span>}
          </button>
        </div>
      </form>
      <div className="cc-draft-context">
        <SelectMenu value={project?.id ?? ""} options={[{ value: "", label: "Без проекта", description: "Обычный чат без доступа к локальным файлам" }, ...allProjects.map((item) => ({ value: item.id, label: item.name, description: item.path })), { value: PICK_FOLDER, label: "Открыть папку…", description: "Выбрать папку на компьютере" }]}
          onChange={(value) => { if (value === PICK_FOLDER) void pickFolder(); else chooseProject(value); }} ariaLabel="Папка проекта" compactLabel={project?.name ?? "Без проекта"} busy={working === "picking"} disabled={locked || offline} icon={<FolderOpen size={17} />} title={project?.path} />
        {project && <SelectMenu value={environmentValue} options={environmentOptions} onChange={setEnvironmentValue} ariaLabel="Рабочая среда нового чата" compactLabel={!environmentValid ? "Выбрать среду" : undefined} disabled={locked} icon={<GitBranch size={16} />} />}
        <span className="cc-draft-key-hint">Enter — отправить · Shift+Enter — новая строка</span>
      </div>
      {recoveryDrafts.length > 0 && onOpenDraft ? <div className="cc-draft-recovery" aria-label="Сохранённые черновики">
        <strong>Сохранённые черновики</strong>
        {recoveryDrafts.map((draft) => <button type="button" key={draft.id} onClick={() => onOpenDraft(draft.id)}>
          {draft.pending ? "Повторить неотправленный запрос" : "Открыть черновик"}
          {draft.prompt.trim() ? <span>{draft.prompt.trim().slice(0, 72)}</span> : null}
        </button>)}
      </div> : null}
      <p className="cc-draft-status" role="status">{working === "picking" ? "Выберите папку в открывшемся окне…" : working === "sending" ? "Создаём чат и отправляем сообщение…" : pending ? "Подтверждение отправки не получено. Повторите отправку: сообщение и его настройки сохранены." : blocked ?? (project ? (environmentValue === NEW_WORKTREE ? "Для этой задачи создадим отдельный worktree." : project.path) : "Обычный чат без доступа к локальным файлам.")}{!storagePersistent ? " Браузер не может сохранить этот черновик после перезагрузки, но текст остаётся в открытом окне." : ""}</p>
    </div>
  </section>;
}

/** The raw registry is intentionally not parsed here. It may be truncated or
 * corrupt, but the user can copy it before choosing an explicit reset. */
export function DraftChatStorageRecovery({ raw, onReset, onError }: { raw: string; onReset: () => void; onError: (message: string) => void }): ReactNode {
  const [copied, setCopied] = useState(false);
  async function copy(): Promise<void> {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(raw);
      setCopied(true);
    } catch {
      onError("Не удалось скопировать автоматически. Выделите текст ниже и скопируйте его вручную.");
    }
  }
  return <section className="cc-draft-chat" aria-label="Восстановление черновиков">
    <div className="cc-draft-chat-content cc-draft-storage-recovery">
      <header><h1>Не удалось прочитать сохранённые черновики</h1><p>Новые чаты не будут созданы поверх этих данных.</p></header>
      <textarea readOnly value={raw} aria-label="Данные для восстановления черновиков" rows={7} />
      <div><button type="button" onClick={() => void copy()}>{copied ? "Скопировано" : "Скопировать данные"}</button><button type="button" onClick={onReset}>Создать чистый черновик</button></div>
    </div>
  </section>;
}
