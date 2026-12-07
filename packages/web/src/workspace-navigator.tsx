import {
  Archive,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Command,
  Ellipsis,
  Folder,
  GitBranch,
  GitFork,
  Inbox,
  LoaderCircle,
  MessageSquare,
  MessageSquarePlus,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings2,
  Trash2,
  UsersRound,
  X,
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import type {
  Environment,
  Project,
  ProjectListPageMetadata,
  ProviderInfo,
  Thread,
  ThreadListPageMetadata,
} from "@ff/shared";
import {
  absoluteTime,
  BrandMark,
  errorText,
  InlineError,
  LoadingRows,
  providerLabel,
  relativeTime,
  StatusMark,
  statusLabel,
} from "./components.js";
import type { ConnectionState } from "./components.js";
import {
  clampSidebarWidth,
  expandNavigationForSelectedThread,
  navigationExpansionPath,
  parseCollapsedNavigationState,
  serializeCollapsedNavigationState,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from "./navigation-state.js";
import type {
  CollapsedNavigationState,
} from "./navigation-state.js";
import { isTopmostOverlay, overlayGeneration, registerOverlay } from "./overlay-stack.js";
import { safeLocalStorage } from "./safe-storage.js";
import { api, ApiError } from "./api.js";
import { NAVIGATION_PIN_LIMIT, navigationPinsKey, readNavigationPins, subscribeNavigationPins, writeNavigationPins } from "./navigation-pins.js";
import type { NavigationPin } from "./navigation-pins.js";
import {
  assignmentsForSection,
  moveNavigationItem,
  moveNavigationSection,
  normalizeNavigationOrganization,
  placeNavigationItem,
  removeNavigationItem,
} from "./navigation-organization.js";
import type { NavigationOrganization } from "./navigation-organization.js";
import type { NavigationAssignment, NavigationSection } from "@ff/shared";
import { buildThreadForest, countThreadTree, filterThreadForest, groupThreadForest } from "./thread-tree.js";
import type { ThreadTreeNode } from "./thread-tree.js";

const COLLAPSED_NAVIGATION_KEY = "ff.sidebar.collapsedNavigation";
const MOBILE_NAVIGATOR_QUERY = "(max-width: 899px)";
const FOCUSABLE_SELECTOR = [
  "button:not(:disabled)",
  "a[href]",
  "input:not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "summary",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

type NavigatorView = "all" | "attention" | "running";
type OrganizationRootLoad = {
  status: "loading" | "ready" | "error" | "not_found";
  threads?: Thread[];
  message?: string;
};
type OrganizationProjectLoad = {
  status: "loading" | "ready" | "error" | "not_found";
  project?: Project;
  threads?: Thread[];
  page?: ThreadListPageMetadata;
  loadingMore?: boolean;
  message?: string;
};
export type NavigatorThreadAction = "rename" | "fork" | "archive" | "delete";

export interface WorkspaceNavigatorProps {
  project?: Project;
  projects: Project[];
  threads: Thread[];
  environments: Environment[];
  providers: ProviderInfo[];
  projectsPage?: ProjectListPageMetadata;
  threadsPage?: ThreadListPageMetadata;
  projectSnapshots?: Record<string, { threads: Thread[]; page?: ThreadListPageMetadata; loading?: boolean; error?: string }>;
  isDraft?: boolean;
  selectedId?: string;
  unreadThreadIds: ReadonlySet<string>;
  loading: boolean;
  error?: string;
  open: boolean;
  collapsed: boolean;
  width: number;
  offline: boolean;
  restConnection: ConnectionState;
  streamConnection: ConnectionState;
  creatingChat: boolean;
  loadingMoreProjects: boolean;
  loadingMoreThreads: boolean;
  quickCreateDisabledReason?: string;
  contextNotice?: string;
  onProject: (id: string) => void;
  onSelect: (id: string, projectId?: string) => void;
  onLoadProject?: (id: string, more?: boolean) => void;
  onClose: () => void;
  onToggleCollapsed: () => void;
  onResizeMouseDown: (event: ReactMouseEvent<HTMLDivElement>) => void;
  onResizeKeyboard: (width: number) => void;
  onCreateChat: (projectId?: string) => void;
  onCreateWorktreeChat: () => void;
  onCreateChief: () => void;
  onCreateProject: () => void;
  onConnections?: () => void;
  onSettings: () => void;
  onAppearance: () => void;
  onPalette: () => void;
  onRetry: () => void;
  onLoadMoreProjects: () => void;
  onLoadMoreThreads: () => void;
  onThreadAction: (threadId: string, action: NavigatorThreadAction, projectId?: string) => void;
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

function loadCollapsedNavigation(): CollapsedNavigationState {
  return parseCollapsedNavigationState(safeLocalStorage.getItem(COLLAPSED_NAVIGATION_KEY));
}

function persistCollapsedNavigation(state: CollapsedNavigationState): void {
  safeLocalStorage.setItem(COLLAPSED_NAVIGATION_KEY, serializeCollapsedNavigationState(state));
}

function sameIds(first: ReadonlySet<string>, second: ReadonlySet<string>): boolean {
  return first.size === second.size && [...first].every((id) => second.has(id));
}

function sameCollapsedNavigation(
  first: CollapsedNavigationState,
  second: CollapsedNavigationState,
): boolean {
  return sameIds(first.projectIds, second.projectIds)
    && sameIds(first.environmentIds, second.environmentIds)
    && sameIds(first.threadIds, second.threadIds);
}

function cloneCollapsedNavigation(state: CollapsedNavigationState): CollapsedNavigationState {
  return {
    projectIds: new Set(state.projectIds),
    environmentIds: new Set(state.environmentIds),
    threadIds: new Set(state.threadIds),
  };
}

function toggleCollapsedId(
  state: CollapsedNavigationState,
  kind: keyof CollapsedNavigationState,
  id: string,
): CollapsedNavigationState {
  const next = cloneCollapsedNavigation(state);
  if (next[kind].has(id)) next[kind].delete(id);
  else next[kind].add(id);
  return next;
}

function useMobileNavigator(): boolean {
  const [mobile, setMobile] = useState(() => (
    typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia(MOBILE_NAVIGATOR_QUERY).matches
  ));
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(MOBILE_NAVIGATOR_QUERY);
    const sync = (): void => setMobile(media.matches);
    sync();
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", sync);
      return () => media.removeEventListener("change", sync);
    }
    media.addListener(sync);
    return () => media.removeListener(sync);
  }, []);
  return mobile;
}

function visibleFocusableElements(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((element) => (
    element.getClientRects().length > 0
    && element.getAttribute("aria-hidden") !== "true"
    && !element.closest("[inert]")
  ));
}

function providerTone(provider: ProviderInfo): "is-ok" | "is-configured" | "is-down" {
  if (!provider.health.ok || provider.models.length === 0) return "is-down";
  return provider.health.readiness === "configured" ? "is-configured" : "is-ok";
}

function providerState(provider: ProviderInfo): string {
  if (!provider.health.ok || provider.models.length === 0) return "Недоступен";
  return provider.health.readiness === "configured" ? "Настроен" : "Готов";
}

function connectionLabel(state: ConnectionState): string {
  if (state === "online") return "подключено";
  if (state === "connecting") return "подключение";
  return "нет связи";
}

function viewLabel(view: NavigatorView): string {
  if (view === "attention") return "Требует внимания";
  if (view === "running") return "В работе";
  return "Все чаты";
}

function organizationError(cause: unknown): string {
  if (cause instanceof ApiError && cause.code === "navigation_revision_conflict") {
    return "Разделы изменились в другом окне. ff загрузил актуальный порядок — повторите действие.";
  }
  if (cause instanceof ApiError && cause.code === "navigation_invalid_layout") {
    return "Не удалось сохранить порядок: дочерние агенты и проект нельзя перемещать отдельно друг от друга.";
  }
  return errorText(cause);
}

function omitAssignedRoots(nodes: readonly ThreadTreeNode[], assignedRootIds: ReadonlySet<string>): ThreadTreeNode[] {
  return nodes.filter((node) => !assignedRootIds.has(node.thread.id)).map((node) => ({
    ...node,
    children: omitAssignedRoots(node.children, assignedRootIds),
  }));
}

function retainThreadForest(nodes: readonly ThreadTreeNode[], matches: (thread: Thread) => boolean): ThreadTreeNode[] {
  return nodes.flatMap((node) => {
    const children = retainThreadForest(node.children, matches);
    if (!matches(node.thread) && children.length === 0) return [];
    return [{ ...node, children }];
  });
}

/** The custom sections use the same view rules as the canonical project tree. */
export function filterOrganizationForest(forest: readonly ThreadTreeNode[], view: NavigatorView, showArchived: boolean): ThreadTreeNode[] {
  if (showArchived) return retainThreadForest(forest, (thread) => thread.status === "archived");
  const active = filterThreadForest(forest, { includeArchived: false });
  if (view === "all") return active;
  const group = view === "attention" ? "attention" : "running";
  return retainThreadForest(active, (thread) => threadGroupForNavigator(thread) === group);
}

function threadGroupForNavigator(thread: Thread): "attention" | "running" | "recent" {
  if (thread.status === "waiting_permission" || thread.status === "error") return "attention";
  return thread.status === "running" ? "running" : "recent";
}

function collectThreadIds(nodes: readonly ThreadTreeNode[], ids: Set<string>): void {
  for (const node of nodes) {
    ids.add(node.thread.id);
    collectThreadIds(node.children, ids);
  }
}

/** Resolve a focusable separator key into the next bounded sidebar width. */
export function sidebarWidthForKeyboard(
  width: number,
  key: string,
  accelerated = false,
): number | undefined {
  const current = clampSidebarWidth(width);
  const step = accelerated ? 32 : 8;
  if (key === "ArrowLeft") return clampSidebarWidth(current - step);
  if (key === "ArrowRight") return clampSidebarWidth(current + step);
  if (key === "Home") return SIDEBAR_MIN_WIDTH;
  if (key === "End") return SIDEBAR_MAX_WIDTH;
  return undefined;
}

interface NavigatorMenuPosition {
  left: number;
  width: number;
  maxHeight: number;
  top?: number;
  bottom?: number;
}

/** Fixed viewport geometry: a row near the footer opens up, never under it. */
export function navigatorMenuPosition(
  anchor: { top: number; bottom: number; right: number },
  viewport: { width: number; height: number },
): NavigatorMenuPosition {
  const viewportWidth = Math.max(1, viewport.width);
  const viewportHeight = Math.max(1, viewport.height);
  const margin = Math.min(10, viewportWidth / 4, viewportHeight / 4);
  const gap = 5;
  const width = Math.min(208, viewportWidth - margin * 2);
  const left = Math.max(margin, Math.min(anchor.right - width, viewportWidth - margin - width));
  const above = Math.max(0, Math.min(viewportHeight - margin * 2, anchor.top - gap - margin));
  const below = Math.max(0, Math.min(viewportHeight - margin * 2, viewportHeight - anchor.bottom - gap - margin));
  const down = below >= Math.min(240, above);
  const maxHeight = Math.min(viewportHeight - margin * 2, Math.max(1, Math.min(320, down ? below : above)));
  const edge = Math.max(margin, Math.min(down ? anchor.bottom + gap : viewportHeight - anchor.top + gap, viewportHeight - margin - maxHeight));
  return { left, width, maxHeight, ...(down ? { top: edge } : { bottom: edge }) };
}

/** The portalled menu owns its focus while the mobile drawer remains below it. */
function NavigatorThreadMenu({ id, triggerId, menuRef, onClose, children }: {
  id: string;
  triggerId: string;
  menuRef: React.RefObject<HTMLDivElement | null>;
  onClose: () => void;
  children: ReactNode;
}): ReactNode {
  const token = useRef(Symbol("navigator-thread-menu"));
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [position, setPosition] = useState<NavigatorMenuPosition>();
  const trigger = (): HTMLButtonElement | null => document.getElementById(triggerId) as HTMLButtonElement | null;

  function close(restoreFocus = false, target?: HTMLElement): void {
    const generation = overlayGeneration();
    const wasTopmost = isTopmostOverlay(token.current);
    closeRef.current();
    if (restoreFocus) window.requestAnimationFrame(() => {
      if (!wasTopmost || overlayGeneration() !== generation) return;
      const focusTarget = target?.isConnected ? target : trigger();
      if (focusTarget?.isConnected) focusTarget.focus({ preventScroll: true });
    });
  }

  useLayoutEffect(() => {
    const anchor = trigger();
    if (!anchor) { closeRef.current(); return; }
    setPosition(navigatorMenuPosition(anchor.getBoundingClientRect(), { width: window.innerWidth, height: window.innerHeight }));
  }, [triggerId]);

  useEffect(() => {
    const unregister = registerOverlay(token.current);
    const focusFrame = window.requestAnimationFrame(() => {
      if (isTopmostOverlay(token.current)) menuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    });
    const outside = (event: PointerEvent): void => {
      if (!isTopmostOverlay(token.current)) return;
      const target = event.target as Node;
      if (!trigger()?.contains(target) && !menuRef.current?.contains(target)) close();
    };
    const keyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || !isTopmostOverlay(token.current)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close(true);
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        const anchor = trigger();
        const drawer = anchor?.closest<HTMLElement>('.ff-nav[aria-modal="true"]');
        const scope = drawer ?? document.body;
        const focusable = visibleFocusableElements(scope).filter((item) => !menuRef.current?.contains(item));
        const index = anchor ? focusable.indexOf(anchor) : -1;
        const next = focusable[index + (event.shiftKey ? -1 : 1)]
          ?? (drawer ? focusable[event.shiftKey ? focusable.length - 1 : 0] : undefined);
        close(true, next);
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
      if (!items.length) return;
      event.preventDefault();
      event.stopPropagation();
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
        : index < 0 ? event.key === "ArrowDown" ? 0 : items.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next]?.focus({ preventScroll: true });
      items[next]?.scrollIntoView({ block: "nearest" });
    };
    const closeForLayout = (event: Event): void => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      close(true);
    };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", keyDown);
    window.addEventListener("resize", closeForLayout);
    window.addEventListener("scroll", closeForLayout, true);
    window.visualViewport?.addEventListener("resize", closeForLayout);
    window.visualViewport?.addEventListener("scroll", closeForLayout);
    return () => {
      unregister();
      window.cancelAnimationFrame(focusFrame);
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", keyDown);
      window.removeEventListener("resize", closeForLayout);
      window.removeEventListener("scroll", closeForLayout, true);
      window.visualViewport?.removeEventListener("resize", closeForLayout);
      window.visualViewport?.removeEventListener("scroll", closeForLayout);
    };
  }, [triggerId, menuRef]);

  if (!position) return null;
  return createPortal(<div id={id} className="ff-nav-thread-menu is-floating" role="group" aria-labelledby={triggerId} ref={menuRef} style={position} onBlur={(event) => {
    const next = event.relatedTarget as Node | null;
    if (next && !event.currentTarget.contains(next) && !trigger()?.contains(next)) close();
  }}>{children}</div>, document.body);
}

export function WorkspaceNavigator({
  project,
  projects,
  threads,
  environments,
  providers,
  projectsPage,
  threadsPage,
  projectSnapshots = {},
  isDraft = false,
  selectedId,
  unreadThreadIds,
  loading,
  error,
  open,
  collapsed,
  width,
  offline,
  restConnection,
  streamConnection,
  loadingMoreProjects,
  loadingMoreThreads,
  quickCreateDisabledReason,
  contextNotice,
  onSelect,
  onLoadProject,
  onClose,
  onToggleCollapsed,
  onResizeMouseDown,
  onResizeKeyboard,
  onCreateChat,
  onCreateWorktreeChat,
  onCreateChief,
  onCreateProject,
  onConnections,
  onSettings,
  onAppearance,
  onPalette,
  onRetry,
  onLoadMoreProjects,
  onLoadMoreThreads,
  onThreadAction,
}: WorkspaceNavigatorProps): ReactNode {
  const [view, setView] = useState<NavigatorView>("all");
  const [showArchived, setShowArchived] = useState(false);
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [collapsedNavigation, setCollapsedNavigation] = useState<CollapsedNavigationState>(loadCollapsedNavigation);
  const [actionsThreadId, setActionsThreadId] = useState<string>();
  const [pinsByProject, setPinsByProject] = useState<Record<string, NavigationPin[]>>(() => Object.fromEntries(projects.map((item) => [item.id, readNavigationPins(safeLocalStorage, item.id)])));
  const [pinNotice, setPinNotice] = useState<string>();
  const [organization, setOrganization] = useState<NavigationOrganization>();
  const [organizationLoading, setOrganizationLoading] = useState(true);
  const [organizationSaving, setOrganizationSaving] = useState(false);
  const [organizationNotice, setOrganizationNotice] = useState<string>();
  const [organizationEditing, setOrganizationEditing] = useState(false);
  const [newSectionName, setNewSectionName] = useState("");
  const [renamingSectionId, setRenamingSectionId] = useState<string>();
  const [renamingSectionName, setRenamingSectionName] = useState("");
  const [organizationRootLoads, setOrganizationRootLoads] = useState<Record<string, OrganizationRootLoad>>({});
  const [organizationProjectLoads, setOrganizationProjectLoads] = useState<Record<string, OrganizationProjectLoad>>({});
  const [organizationRootLoadCount, setOrganizationRootLoadCount] = useState(12);
  const navigatorRef = useRef<HTMLElement>(null);
  const overlayTokenRef = useRef(Symbol("workspace-navigator"));
  const createMenuRef = useRef<HTMLDivElement>(null);
  const createMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const createMenuId = useId();
  const actionsMenuRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const mobile = useMobileNavigator();
  const mobileModalOpen = mobile && open;
  const navigatorVisible = mobile ? open : !collapsed;

  const allProjectThreads = useMemo(() => projects.flatMap((candidate) => (candidate.id === project?.id ? threads : projectSnapshots[candidate.id]?.threads ?? []).filter((thread) => thread.projectId === candidate.id)), [project?.id, projects, projectSnapshots, threads]);
  const forest = useMemo(() => buildThreadForest(allProjectThreads), [allProjectThreads]);
  const activeForest = useMemo(() => filterThreadForest(forest, { includeArchived: false }), [forest]);
  const groups = useMemo(() => groupThreadForest(activeForest), [activeForest]);
  const archivedThreads = useMemo(() => allProjectThreads
    .filter((thread) => thread.status === "archived")
    .sort((first, second) => second.updatedAt.localeCompare(first.updatedAt)), [allProjectThreads]);
  const expansionPath = useMemo(
    () => navigationExpansionPath(allProjectThreads, selectedId),
    [selectedId, allProjectThreads],
  );
  const expansionSignature = JSON.stringify(expansionPath);
  const threadsById = useMemo(() => new Map(allProjectThreads.map((thread) => [thread.id, thread])), [allProjectThreads]);
  const environmentById = useMemo(() => new Map(environments.map((environment) => [environment.id, environment])), [environments]);
  const organizationState = organization ? normalizeNavigationOrganization(organization) : undefined;
  const assignedProjectIds = new Set(organizationState?.assignments.filter((assignment) => assignment.itemKind === "project").map((assignment) => assignment.itemId) ?? []);
  const assignedRootThreadIds = new Set(organizationState?.assignments.filter((assignment) => assignment.itemKind === "thread").map((assignment) => assignment.itemId) ?? []);
  const organizationProjects = useMemo(() => Object.values(organizationProjectLoads).flatMap((load) => load.project ? [load.project] : []), [organizationProjectLoads]);
  const organizationThreads = useMemo(() => Object.values(organizationProjectLoads).flatMap((load) => load.threads ?? []), [organizationProjectLoads]);
  const projectsById = useMemo(() => new Map([...projects, ...organizationProjects].map((item) => [item.id, item])), [projects, organizationProjects]);
  const forestByProject = useMemo(() => new Map([...projects, ...organizationProjects].map((item) => [item.id, buildThreadForest([...allProjectThreads, ...organizationThreads].filter((thread) => thread.projectId === item.id))])), [allProjectThreads, organizationProjects, organizationThreads, projects]);
  const assignedSubtreeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const nodes of forestByProject.values()) {
      for (const node of nodes) if (assignedRootThreadIds.has(node.thread.id)) collectThreadIds([node], ids);
    }
    return ids;
  }, [assignedRootThreadIds, forestByProject]);

  function acceptOrganization(next: NavigationOrganization): void {
    const normalized = normalizeNavigationOrganization(next);
    // Focus refreshes race with writes in another tab. A late response may be
    // valid but older, so never let it visually roll the sidebar backwards.
    setOrganization((current) => !current || normalized.revision >= current.revision ? normalized : current);
  }

  useEffect(() => {
    let alive = true;
    setOrganizationLoading(true);
    void api.navigation().then((next) => {
      if (!alive) return;
      acceptOrganization(next);
      setOrganizationNotice(undefined);
    }).catch((cause: unknown) => {
      if (alive) setOrganizationNotice(organizationError(cause));
    }).finally(() => { if (alive) setOrganizationLoading(false); });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    let alive = true;
    const refresh = (): void => {
      if (document.visibilityState === "hidden" || organizationSaving) return;
      void api.navigation().then((next) => {
        if (!alive) return;
        acceptOrganization(next);
        setOrganizationNotice(undefined);
      }).catch(() => undefined);
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      alive = false;
    };
  }, [organizationSaving]);

  useEffect(() => {
    setActionsThreadId(undefined);
    setCreateMenuOpen(false);
    setPinNotice(undefined);
  }, [project?.id]);

  useEffect(() => {
    // Portals are outside the drawer's hidden subtree. Never leave a menu from
    // the previous selection floating over another chat or a collapsed rail.
    setActionsThreadId(undefined);
    setCreateMenuOpen(false);
  }, [selectedId, navigatorVisible]);

  useEffect(() => {
    const syncProject = (projectId: string): void => setPinsByProject((current) => ({ ...current, [projectId]: readNavigationPins(safeLocalStorage, projectId) }));
    projects.forEach((item) => syncProject(item.id));
    const syncPins = (event: StorageEvent): void => {
      projects.forEach((item) => {
        if (event.key === null || event.key === navigationPinsKey(item.id)) syncProject(item.id);
      });
    };
    window.addEventListener("storage", syncPins);
    const unsubscribe = subscribeNavigationPins((changedProjectId, durable) => {
      if (!projects.some((item) => item.id === changedProjectId)) return;
      syncProject(changedProjectId);
      setPinNotice(durable ? undefined : "Браузер не подтвердил сохранение закреплений. Изменения могут потеряться после перезагрузки.");
    });
    return () => {
      window.removeEventListener("storage", syncPins);
      unsubscribe();
    };
  }, [projects]);

  useEffect(() => {
    if (!navigatorVisible || offline || !onLoadProject) return;
    for (const candidate of projects) {
      // A placed project must get its first bounded page even when it is not
      // present in the default tree. Further pages remain an explicit action.
      if ((!collapsedNavigation.projectIds.has(candidate.id) || assignedProjectIds.has(candidate.id)) && candidate.id !== project?.id && !projectSnapshots[candidate.id]) {
        onLoadProject(candidate.id);
      }
    }
  }, [projects, project?.id, projectSnapshots, collapsedNavigation.projectIds, assignedProjectIds, navigatorVisible, offline, onLoadProject]);

  useEffect(() => {
    if (offline || !organizationState) return;
    const missing = organizationState.assignments
      .filter((assignment) => assignment.itemKind === "project" && !projectsById.has(assignment.itemId))
      .slice(0, organizationRootLoadCount);
    if (!missing.length) return;
    let alive = true;
    for (const assignment of missing) {
      const current = organizationProjectLoads[assignment.itemId];
      if (current?.status === "loading" || current?.status === "ready" || current?.status === "not_found" || current?.status === "error") continue;
      setOrganizationProjectLoads((loads) => ({ ...loads, [assignment.itemId]: { status: "loading" } }));
      void api.project(assignment.itemId, { limit: 50 }).then((detail) => {
        if (!alive) return;
        setOrganizationProjectLoads((loads) => ({ ...loads, [assignment.itemId]: { status: "ready", project: detail.project, threads: detail.threads, page: detail.threadPage } }));
      }).catch((cause: unknown) => {
        if (!alive) return;
        const isMissing = cause instanceof ApiError && cause.status === 404;
        setOrganizationProjectLoads((loads) => ({ ...loads, [assignment.itemId]: { status: isMissing ? "not_found" : "error", message: isMissing ? "Проект был удалён." : "Не удалось загрузить проект." } }));
      });
    }
    return () => { alive = false; };
  }, [offline, organizationProjectLoads, organizationRootLoadCount, organizationState, projectsById]);

  useEffect(() => {
    if (offline || !organizationState) return;
    const missing = organizationState.assignments
      .filter((assignment) => assignment.itemKind === "thread" && !threadsById.has(assignment.itemId))
      .slice(0, organizationRootLoadCount);
    if (!missing.length) return;
    let alive = true;
    for (const assignment of missing) {
      const current = organizationRootLoads[assignment.itemId];
      if (current?.status === "loading" || current?.status === "ready" || current?.status === "not_found" || current?.status === "error") continue;
      setOrganizationRootLoads((loads) => ({ ...loads, [assignment.itemId]: { status: "loading" } }));
      void api.teamContext(assignment.itemId, 100).then((context) => {
        if (!alive) return;
        setOrganizationRootLoads((loads) => ({ ...loads, [assignment.itemId]: { status: "ready", threads: context.threads } }));
      }).catch((cause: unknown) => {
        if (!alive) return;
        const isMissing = cause instanceof ApiError && cause.status === 404;
        setOrganizationRootLoads((loads) => ({ ...loads, [assignment.itemId]: {
          status: isMissing ? "not_found" : "error",
          message: isMissing ? "Задача была удалена." : "Не удалось загрузить задачу.",
        } }));
      });
    }
    return () => { alive = false; };
  }, [offline, organizationState, organizationRootLoadCount, organizationRootLoads, threadsById]);

  useEffect(() => {
    setCollapsedNavigation((current) => {
      const next = expandNavigationForSelectedThread(current, allProjectThreads, selectedId);
      if (sameCollapsedNavigation(current, next)) return current;
      persistCollapsedNavigation(next);
      return next;
    });
    // The signature changes only when the selected ancestry changes. Routine
    // status updates must not reopen a section the user deliberately collapsed.
  }, [expansionSignature, selectedId]);

  useEffect(() => {
    if (!mobileModalOpen) return;
    const navigator = navigatorRef.current;
    if (!navigator) return;
    const token = overlayTokenRef.current;
    const unregisterOverlay = registerOverlay(token);
    const previouslyFocused = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : undefined;
    const previousBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const focusFrame = window.requestAnimationFrame(() => {
      const preferred = navigator.querySelector<HTMLElement>(".ff-nav-mobile-close");
      const first = visibleFocusableElements(navigator)[0];
      (preferred && preferred.getClientRects().length > 0 ? preferred : first ?? navigator).focus();
    });

    const trapFocus = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || !isTopmostOverlay(token)) return;
      if (event.key === "Escape") {
        // An open disclosure owns the first Escape; its dedicated handler closes
        // it and restores focus without dismissing the whole mobile navigator.
        if (navigator.querySelector(".ff-nav-create-menu, .ff-nav-thread-menu")) return;
        const health = navigator.querySelector<HTMLDetailsElement>(".ff-nav-health[open]");
        if (health) {
          event.preventDefault();
          event.stopPropagation();
          health.open = false;
          health.querySelector("summary")?.focus();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = visibleFocusableElements(navigator);
      if (focusable.length === 0) {
        event.preventDefault();
        navigator.focus();
        return;
      }
      const first = focusable[0]!;
      const last = focusable.at(-1)!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !navigator.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", trapFocus, true);
    return () => {
      const restoreFocus = unregisterOverlay();
      window.cancelAnimationFrame(focusFrame);
      document.removeEventListener("keydown", trapFocus, true);
      document.body.style.overflow = previousBodyOverflow;
      if (restoreFocus && previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, [mobileModalOpen]);

  useEffect(() => {
    if (!createMenuOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node;
      if (createMenuOpen && !createMenuRef.current?.contains(target)) setCreateMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.key !== "Escape") return;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
      const restoreTarget = createMenuOpen && (
        active === createMenuTriggerRef.current
        || Boolean(active && createMenuRef.current?.contains(active))
      )
        ? createMenuTriggerRef.current
        : undefined;
      event.preventDefault();
      event.stopPropagation();
      setCreateMenuOpen(false);
      setActionsThreadId(undefined);
      window.requestAnimationFrame(() => restoreTarget?.focus());
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [createMenuOpen]);

  function updateCollapsedNavigation(
    transform: (current: CollapsedNavigationState) => CollapsedNavigationState,
  ): void {
    setCollapsedNavigation((current) => {
      const next = transform(current);
      if (sameCollapsedNavigation(current, next)) return current;
      persistCollapsedNavigation(next);
      return next;
    });
  }

  function toggleProject(id: string): void {
    if (!offline && collapsedNavigation.projectIds.has(id)) onLoadProject?.(id);
    updateCollapsedNavigation((current) => toggleCollapsedId(current, "projectIds", id));
  }

  function toggleThread(id: string): void {
    updateCollapsedNavigation((current) => toggleCollapsedId(current, "threadIds", id));
  }

  function togglePin(threadId: string, projectId: string): void {
    const latest = readNavigationPins(safeLocalStorage, projectId);
    const existing = latest.some((pin) => pin.id === threadId);
    const thread = threadsById.get(threadId);
    if (!existing && !thread) return;
    if (!existing && latest.length >= NAVIGATION_PIN_LIMIT) {
      setPinNotice(`Можно закрепить до ${NAVIGATION_PIN_LIMIT} чатов в проекте. Сначала открепите ненужный.`);
      return;
    }
    const pins = existing
      ? latest.filter((pin) => pin.id !== threadId)
      : [...latest, { id: threadId, title: threadTitle(thread!).slice(0, 400) }];
    const durable = writeNavigationPins(safeLocalStorage, projectId, pins);
    setPinsByProject((current) => ({ ...current, [projectId]: pins }));
    setPinNotice(durable ? undefined : "Закрепления сохранены только на время этой сессии: хранилище браузера недоступно.");
  }

  async function reloadOrganization(message?: string): Promise<void> {
    const next = await api.navigation();
    acceptOrganization(next);
    setOrganizationNotice(message);
  }

  async function saveOrganization(next: NavigationOrganization): Promise<void> {
    if (!organization || organizationSaving || offline) return;
    setOrganizationSaving(true);
    setOrganizationNotice(undefined);
    try {
      const saved = await api.updateNavigationLayout({
        expectedRevision: organization.revision,
        sectionIds: next.sections.map((section) => section.id),
        assignments: next.assignments,
      });
      acceptOrganization(saved);
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "navigation_revision_conflict") {
        try { await reloadOrganization(organizationError(cause)); } catch { setOrganizationNotice(organizationError(cause)); }
      } else setOrganizationNotice(organizationError(cause));
    } finally { setOrganizationSaving(false); }
  }

  async function createOrganizationSection(): Promise<void> {
    const name = newSectionName.trim();
    if (!organization || !name || organizationSaving || offline) return;
    setOrganizationSaving(true);
    setOrganizationNotice(undefined);
    try {
      const saved = await api.createNavigationSection({ expectedRevision: organization.revision, name });
      acceptOrganization(saved);
      setNewSectionName("");
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "navigation_revision_conflict") {
        try { await reloadOrganization(organizationError(cause)); } catch { setOrganizationNotice(organizationError(cause)); }
      } else setOrganizationNotice(organizationError(cause));
    } finally { setOrganizationSaving(false); }
  }

  async function renameOrganizationSection(sectionId: string): Promise<void> {
    const name = renamingSectionName.trim();
    if (!organization || !name || organizationSaving || offline) return;
    setOrganizationSaving(true);
    setOrganizationNotice(undefined);
    try {
      const saved = await api.updateNavigationSection(sectionId, { expectedRevision: organization.revision, name });
      acceptOrganization(saved);
      setRenamingSectionId(undefined);
      setRenamingSectionName("");
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "navigation_revision_conflict") {
        try { await reloadOrganization(organizationError(cause)); } catch { setOrganizationNotice(organizationError(cause)); }
      } else setOrganizationNotice(organizationError(cause));
    } finally { setOrganizationSaving(false); }
  }

  async function deleteOrganizationSection(sectionId: string): Promise<void> {
    if (!organization || organizationSaving || offline) return;
    setOrganizationSaving(true);
    setOrganizationNotice(undefined);
    try {
      const saved = await api.deleteNavigationSection(sectionId, { expectedRevision: organization.revision });
      acceptOrganization(saved);
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "navigation_revision_conflict") {
        try { await reloadOrganization(organizationError(cause)); } catch { setOrganizationNotice(organizationError(cause)); }
      } else setOrganizationNotice(organizationError(cause));
    } finally { setOrganizationSaving(false); }
  }

  function placeOrganizationItem(item: Pick<NavigationAssignment, "itemKind" | "itemId">, sectionId?: string): void {
    if (!organizationState) return;
    const next = sectionId
      ? placeNavigationItem(organizationState, item, sectionId)
      : removeNavigationItem(organizationState, item);
    void saveOrganization(next);
  }

  function loadMoreOrganizationProject(projectId: string): void {
    const current = organizationProjectLoads[projectId];
    const cursor = current?.page?.nextCursor;
    if (offline || current?.status !== "ready" || current.loadingMore || !current.page?.hasMore || !cursor) return;
    setOrganizationProjectLoads((loads) => ({ ...loads, [projectId]: { ...current, loadingMore: true } }));
    void api.project(projectId, { limit: 50, cursor }).then((detail) => {
      setOrganizationProjectLoads((loads) => {
        const previous = loads[projectId];
        if (!previous || previous.status !== "ready") return loads;
        const byId = new Map(previous.threads?.map((thread) => [thread.id, thread]) ?? []);
        for (const thread of detail.threads) byId.set(thread.id, thread);
        return { ...loads, [projectId]: { status: "ready", project: detail.project, threads: [...byId.values()], page: detail.threadPage } };
      });
    }).catch(() => {
      setOrganizationProjectLoads((loads) => ({ ...loads, [projectId]: { ...current, status: "error", message: "Не удалось загрузить следующие чаты." } }));
    });
  }

  function runCreate(action: () => void): void {
    setCreateMenuOpen(false);
    action();
  }

  function resizeWithKeyboard(event: ReactKeyboardEvent<HTMLDivElement>): void {
    const nextWidth = sidebarWidthForKeyboard(width, event.key, event.shiftKey);
    if (nextWidth === undefined) return;
    event.preventDefault();
    if (nextWidth !== clampSidebarWidth(width)) onResizeKeyboard(nextWidth);
  }

  const emptyLabel = showArchived
    ? "Архив пуст"
    : view === "attention"
      ? "Ничего не требует внимания"
      : view === "running"
        ? "Сейчас никто не работает"
        : "Здесь пока нет чатов";
  return (
    <aside
      ref={navigatorRef}
      className={`ff-nav ${open ? "is-open" : ""} ${collapsed ? "is-collapsed" : ""}`}
      role={mobileModalOpen ? "dialog" : undefined}
      aria-modal={mobileModalOpen ? true : undefined}
      aria-labelledby="ff-navigator-title"
      aria-hidden={mobile && !open ? true : undefined}
      inert={mobile && !open ? true : undefined}
      tabIndex={mobileModalOpen ? -1 : undefined}
    >
      <div className="ff-nav-collapsed" aria-hidden={!collapsed}>
        <BrandMark />
        <button type="button" onClick={() => onCreateChat()} title="Новый чат" aria-label="Новый чат"><Plus size={18} /></button>
        <button type="button" onClick={onPalette} title="Поиск и команды (⌘K)" aria-label="Поиск и команды"><Search size={17} /></button>
        {groups.attention.length ? <button type="button" className="is-attention" onClick={() => { onToggleCollapsed(); setView("attention"); }} title={`Требует внимания: ${countThreadTree(groups.attention)}`} aria-label={`Требует внимания: ${countThreadTree(groups.attention)}`}><Inbox size={17} /><span>{countThreadTree(groups.attention)}</span></button> : null}
        <span className="ff-nav-collapsed-spacer" />
        <button type="button" onClick={onSettings} disabled={!project} title="Настройки проекта" aria-label="Настройки проекта"><Settings2 size={17} /></button>
        <button type="button" onClick={onToggleCollapsed} title="Развернуть сайдбар" aria-label="Развернуть сайдбар"><PanelLeftOpen size={18} /></button>
      </div>

      <div className="ff-nav-expanded">
        <header className="ff-nav-header">
          <div className="ff-nav-brand"><BrandMark /><strong id="ff-navigator-title">ff</strong></div>
          <div className="ff-nav-header-actions">
            <button type="button" onClick={onToggleCollapsed} className="ff-nav-collapse" title="Свернуть сайдбар" aria-label="Свернуть сайдбар"><PanelLeftClose size={17} /></button>
            <button type="button" onClick={onClose} className="ff-nav-mobile-close" title="Закрыть сайдбар" aria-label="Закрыть сайдбар"><X size={18} /></button>
          </div>
        </header>

        <nav className="ff-nav-primary" aria-label="Основные действия">
          <div className="ff-nav-create" ref={createMenuRef}>
            <button type="button" className={`ff-nav-new${isDraft ? " is-active" : ""}`} aria-current={isDraft ? "page" : undefined} onClick={() => onCreateChat()} title="Новый чат — выбрать папку внутри чата">
              <MessageSquarePlus size={17} />
              <span>Новый чат</span>
              <kbd>⌘N</kbd>
            </button>
            <button ref={createMenuTriggerRef} id={`${createMenuId}-trigger`} type="button" className="ff-nav-new-menu" onClick={() => { setActionsThreadId(undefined); setCreateMenuOpen((value) => !value); }} aria-expanded={createMenuOpen} aria-controls={createMenuOpen ? createMenuId : undefined} aria-label="Другие способы создания"><ChevronDown size={16} /></button>
            {createMenuOpen ? (
              <div id={createMenuId} className="ff-nav-create-menu" role="group" aria-labelledby={`${createMenuId}-trigger`}>
                <button type="button" onClick={() => runCreate(onCreateChat)}><MessageSquare size={16} /><span><strong>Обычный чат</strong><small>Выбрать папку внутри чата</small></span></button>
                <button type="button" onClick={() => runCreate(onCreateWorktreeChat)}><GitBranch size={16} /><span><strong>Чат в новом worktree</strong><small>Изолированная рабочая копия</small></span></button>
                <button type="button" onClick={() => runCreate(onCreateChief)} disabled={Boolean(quickCreateDisabledReason)} title={quickCreateDisabledReason}><UsersRound size={16} /><span><strong>Команда агентов</strong><small>Chief и дочерние задачи</small></span></button>
                <div role="separator" aria-hidden="true" />
                <button type="button" onClick={() => runCreate(onCreateProject)}><Folder size={16} /><span><strong>Открыть папку</strong><small>Добавить локальный проект</small></span></button>
              </div>
            ) : null}
          </div>
          <button type="button" className="ff-nav-search" onClick={onPalette}><Search size={16} /><span>Поиск чатов</span><kbd>⌘K</kbd></button>
        </nav>

        <div className="ff-nav-scroll">
          {contextNotice ? <div className="ff-nav-context-note" role="status">{contextNotice}</div> : null}
          {loading && projects.length === 0 ? <LoadingRows count={4} /> : null}
          {error ? <InlineError message={error} retry={onRetry} /> : null}
          {!projects.length && !loading ? (
            <div className="ff-nav-empty"><Folder size={21} /><strong>Откройте папку проекта</strong><span>Чаты появятся здесь после первого сообщения.</span><button type="button" onClick={onCreateProject} disabled={offline}>Открыть папку</button></div>
          ) : null}

          {pinNotice ? <div className="ff-nav-context-note" role="status">{pinNotice}</div> : null}

          {organizationNotice ? <div className="ff-nav-context-note" role="status"><span>{organizationNotice}</span><button type="button" onClick={() => void reloadOrganization()} disabled={organizationLoading || organizationSaving || offline}>Повторить</button></div> : null}
          {organizationState ? (
            <div className="ff-nav-organization" aria-label="Разделы сайдбара">
              {organizationState.sections.map((section) => (
                <NavigatorOrganizationSection
                  key={section.id}
                  section={section}
                  assignments={assignmentsForSection(organizationState, section.id)}
                  projectsById={projectsById}
                  forestByProject={forestByProject}
                  projectSnapshots={projectSnapshots}
                  selectedProjectId={project?.id}
                  collapsedProjectIds={collapsedNavigation.projectIds}
                  threadsPage={threadsPage}
                  loadingMoreThreads={loadingMoreThreads}
                  onLoadProject={onLoadProject}
                  onLoadMoreThreads={onLoadMoreThreads}
                  onLoadMoreOrganizationProject={loadMoreOrganizationProject}
                  onToggleProject={toggleProject}
                  onCreateProjectChat={(projectId) => onCreateChat(projectId)}
                  rootLoads={organizationRootLoads}
                  projectLoads={organizationProjectLoads}
                  rootLoadLimitReached={organizationState.assignments.filter((assignment) => assignment.itemKind === "thread" && !threadsById.has(assignment.itemId)).length > organizationRootLoadCount}
                  onLoadMoreRoots={() => setOrganizationRootLoadCount((count) => count + 12)}
                  onRetryRoot={(id) => setOrganizationRootLoads((loads) => { const next = { ...loads }; delete next[id]; return next; })}
                  onRetryProject={(id) => setOrganizationProjectLoads((loads) => { const next = { ...loads }; delete next[id]; return next; })}
                  view={view}
                  showArchived={showArchived}
                  environmentById={environmentById}
                  selectedId={isDraft ? undefined : selectedId}
                  unreadThreadIds={unreadThreadIds}
                  collapsedThreads={collapsedNavigation.threadIds}
                  actionsThreadId={navigatorVisible ? actionsThreadId : undefined}
                  actionsMenuRef={actionsMenuRef}
                  onSelect={onSelect}
                  onToggle={toggleThread}
                  onTogglePin={(id, projectId) => togglePin(id, projectId)}
                  onOpenActions={(id) => { setCreateMenuOpen(false); setActionsThreadId(id); }}
                  onAction={(id, action, projectId) => onThreadAction(id, action, projectId)}
                  sections={organizationState.sections}
                  saving={organizationSaving || offline}
                  renaming={renamingSectionId === section.id}
                  renameValue={renamingSectionName}
                  onRenameValue={setRenamingSectionName}
                  onStartRename={() => { setRenamingSectionId(section.id); setRenamingSectionName(section.name); }}
                  onRename={() => void renameOrganizationSection(section.id)}
                  onCancelRename={() => { setRenamingSectionId(undefined); setRenamingSectionName(""); }}
                  onDelete={() => void deleteOrganizationSection(section.id)}
                  onMoveSection={(direction) => void saveOrganization(moveNavigationSection(organizationState, section.id, direction))}
                  onMoveItem={(item, direction) => void saveOrganization(moveNavigationItem(organizationState, item, direction))}
                  onPlaceItem={placeOrganizationItem}
                  editing={organizationEditing}
                />
              ))}
              {organizationEditing ? <form className="ff-nav-section-create" onSubmit={(event) => { event.preventDefault(); void createOrganizationSection(); }}>
                <input value={newSectionName} onChange={(event) => setNewSectionName(event.target.value)} maxLength={80} placeholder="Новый раздел" aria-label="Название нового раздела" disabled={organizationSaving || offline} />
                <button type="submit" disabled={!newSectionName.trim() || organizationSaving || offline} title="Создать раздел" aria-label="Создать раздел"><Plus size={14} /></button>
              </form> : null}
            </div>
          ) : organizationLoading ? <div className="ff-nav-organization-loading"><LoaderCircle className="cc-spin" size={13} />Разделы…</div> : null}

          {projects.length ? <div className="ff-nav-projects-heading"><span>Проекты</span><div className="ff-nav-project-tools"><select aria-label="Фильтр чатов" value={showArchived ? "archived" : view} onChange={(event) => { const value = event.target.value; setShowArchived(value === "archived"); if (value !== "archived") setView(value as NavigatorView); }}><option value="all">Все чаты</option><option value="attention">Требуют внимания</option><option value="running">В работе</option><option value="archived">Архив</option></select>{organizationState ? <button type="button" onClick={() => setOrganizationEditing((value) => !value)} disabled={organizationSaving || offline} aria-pressed={organizationEditing} aria-label={organizationEditing ? "Завершить упорядочивание" : "Упорядочить сайдбар"} title={organizationEditing ? "Готово" : "Упорядочить сайдбар"}>{organizationEditing ? <X size={14} /> : <Ellipsis size={15} />}</button> : null}<button type="button" onClick={onCreateProject} disabled={offline} aria-label="Добавить проект" title="Открыть папку проекта"><Plus size={14} /></button></div></div> : null}

          {projects.map((candidate) => {
            if (assignedProjectIds.has(candidate.id)) return null;
            const selected = candidate.id === project?.id;
            const expanded = !collapsedNavigation.projectIds.has(candidate.id);
            const snapshot = projectSnapshots[candidate.id];
            const projectLoading = selected ? loading : snapshot?.loading || (!snapshot && Boolean(onLoadProject));
            const projectError = selected ? error : snapshot?.error;
            const rawProjectForest = buildThreadForest(allProjectThreads.filter((thread) => thread.projectId === candidate.id));
            const projectForest = filterThreadForest(omitAssignedRoots(rawProjectForest, assignedRootThreadIds), { includeArchived: false });
            const projectGroups = groupThreadForest(projectForest);
            const visibleForest = view === "attention" ? projectGroups.attention : view === "running" ? projectGroups.running : projectForest;
            const projectArchived = archivedThreads.filter((thread) => thread.projectId === candidate.id && !assignedSubtreeIds.has(thread.id));
            const projectPins = pinsByProject[candidate.id] ?? [];
            const pinnedIds = new Set(projectPins.map((pin) => pin.id));
            const projectAssignment = organizationState?.assignments.find((assignment) => assignment.itemKind === "project" && assignment.itemId === candidate.id);
            const projectHasMovedRoot = allProjectThreads.some((thread) => thread.projectId === candidate.id && !thread.parentId && assignedRootThreadIds.has(thread.id));
            const page = selected ? threadsPage : snapshot?.page;
            const selectThread = (id: string): void => onSelect(id, candidate.id);
            return (
              <section className={`ff-nav-project ${selected ? "is-selected" : ""}`} key={candidate.id}>
                <div className="ff-nav-project-header">
                <button
                  type="button"
                  className="ff-nav-project-row"
                  onClick={() => toggleProject(candidate.id)}
                  aria-expanded={expanded}
                  aria-controls={expanded ? `ff-nav-project-${candidate.id}` : undefined}
                  title={candidate.path}
                >
                  <ChevronRight size={13} className={expanded ? "is-open" : ""} aria-hidden="true" />
                  <span className="ff-nav-project-glyph"><Folder size={15} /></span>
                  <span><strong>{candidate.name}</strong><small className="cc-sr-only">{candidate.path}</small></span>
                </button>
                <button type="button" className="ff-nav-project-create" onClick={() => onCreateChat(candidate.id)} title={`Новый чат · ${candidate.name}`} aria-label={`Новый чат в проекте «${candidate.name}»`}><Plus size={15} /></button>
                {organizationEditing && organizationState?.sections.length ? <select className="ff-nav-project-organize" value={projectAssignment?.sectionId ?? ""} onChange={(event) => {
                  const sectionId = event.target.value || undefined;
                  if (sectionId && projectHasMovedRoot) { setOrganizationNotice("Сначала верните верхние задачи проекта в общий список, затем перемещайте весь проект."); return; }
                  placeOrganizationItem({ itemKind: "project", itemId: candidate.id }, sectionId);
                }} disabled={organizationSaving || offline} aria-label={`Разместить проект «${candidate.name}»`} title="Разместить проект в разделе"><option value="">В общем списке</option>{organizationState.sections.map((section) => <option value={section.id} key={section.id}>{section.name}</option>)}</select> : null}
                </div>

                {expanded ? (
                  <div className="ff-nav-project-content" id={`ff-nav-project-${candidate.id}`}>
                    {projectLoading && !visibleForest.length && !projectArchived.length ? <LoadingRows count={2} /> : null}
                    {projectError && !selected ? <InlineError message={projectError} retry={() => onLoadProject?.(candidate.id)} /> : null}
                    {!projectLoading && !projectError && (showArchived ? projectArchived.length === 0 : visibleForest.length === 0) ? (
                      <div className="ff-nav-list-empty"><span>{emptyLabel}</span></div>
                    ) : null}
                    {!showArchived && view === "all" && projectPins.length > 0 ? <div className="ff-nav-pins" aria-label={`Закреплённые чаты проекта ${candidate.name}`}>{projectPins.map((pin) => (
                      <NavigatorPinnedRow key={pin.id} pin={pin} thread={threadsById.get(pin.id)} selected={!isDraft && selectedId === pin.id} unread={unreadThreadIds.has(pin.id)} onSelect={selectThread} onUnpin={(id) => togglePin(id, candidate.id)} />
                    ))}</div> : null}
                    {!showArchived ? visibleForest.map((node) => (
                      <NavigatorThreadBranch
                        key={node.thread.id}
                        node={node}
                        environmentById={environmentById}
                        selectedId={isDraft ? undefined : selectedId}
                        unreadThreadIds={unreadThreadIds}
                        collapsedThreads={collapsedNavigation.threadIds}
                        pinnedIds={pinnedIds}
                        actionsThreadId={navigatorVisible ? actionsThreadId : undefined}
                        actionsMenuRef={actionsMenuRef}
                        onSelect={selectThread}
                        onToggle={toggleThread}
                        onTogglePin={(id) => togglePin(id, candidate.id)}
                        onOpenActions={(id) => { setCreateMenuOpen(false); setActionsThreadId(id); }}
                        onAction={(id, action) => onThreadAction(id, action, candidate.id)}
                        organizationSections={organizationState?.sections}
                        organizationAssignment={organizationState?.assignments.find((assignment) => assignment.itemKind === "thread" && assignment.itemId === node.thread.id)}
                        onPlaceInSection={(item, sectionId) => placeOrganizationItem(item, sectionId)}
                        organizationDisabled={organizationSaving || offline}
                      />
                    )) : projectArchived.map((thread) => (
                      <NavigatorArchivedRow key={thread.id} thread={thread} selected={!isDraft && thread.id === selectedId} unread={unreadThreadIds.has(thread.id)} onSelect={selectThread} />
                    ))}

                    {page?.hasMore ? <button type="button" className="ff-nav-load-more" onClick={() => selected ? onLoadMoreThreads() : onLoadProject?.(candidate.id, true)} disabled={selected ? loadingMoreThreads : snapshot?.loading}>{(selected ? loadingMoreThreads : snapshot?.loading) ? <LoaderCircle className="cc-spin" size={13} /> : <ArrowDown size={13} />}Ещё чаты</button> : null}
                  </div>
                ) : null}
              </section>
            );
          })}

          {projectsPage?.hasMore ? <button type="button" className="ff-nav-load-more" onClick={onLoadMoreProjects} disabled={loadingMoreProjects}>{loadingMoreProjects ? <LoaderCircle className="cc-spin" size={13} /> : <ArrowDown size={13} />}Ещё проекты</button> : null}

          {archivedThreads.length > 0 ? (
            <button type="button" aria-pressed={showArchived} className={`ff-nav-archive ${showArchived ? "is-active" : ""}`} onClick={() => setShowArchived((value) => !value)}>
              <Archive size={14} /><span>{showArchived ? `Назад · ${viewLabel(view)}` : "Архив"}</span><b>{archivedThreads.length}</b>
            </button>
          ) : null}
        </div>

        <footer className="ff-nav-footer">
          <details className="ff-nav-health" onKeyDown={(event) => {
            if (event.key !== "Escape" || !event.currentTarget.open) return;
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.open = false;
            event.currentTarget.querySelector("summary")?.focus();
          }}>
            <summary title={`API: ${connectionLabel(restConnection)} · Live: ${connectionLabel(streamConnection)}`} aria-label={`Подключения. API: ${connectionLabel(restConnection)}. Live: ${connectionLabel(streamConnection)}`}><span className="ff-nav-connection" aria-hidden="true"><i className={`is-${restConnection}`} /><i className={`is-${streamConnection}`} /></span><span>Подключения</span><ChevronDown size={12} aria-hidden="true" /></summary>
            <div className="ff-nav-health-detail">
              <strong>Подключения</strong>
              <p>API: {connectionLabel(restConnection)} · Live: {connectionLabel(streamConnection)}</p>
              {providers.length ? providers.map((provider) => <div className={providerTone(provider)} key={provider.id}><i aria-hidden="true" /><span><strong>{providerLabel(provider.id)} · {providerState(provider)}</strong><small>{provider.health.detail}</small></span></div>) : <p>Список провайдеров пока не загружен.</p>}
              <button type="button" onClick={onConnections} disabled={!onConnections}>Управлять провайдерами</button>
            </div>
          </details>
          <div className="ff-nav-footer-actions">
            <button type="button" onClick={onAppearance} title="Оформление"><Palette size={16} /><span>Оформление</span></button>
            <button type="button" onClick={onConnections} disabled={!onConnections} title="Провайдеры"><Settings2 size={16} /><span>Провайдеры</span></button>
            <button type="button" onClick={onSettings} disabled={!project} title="Настройки проекта"><Settings2 size={16} /><span>Настройки</span></button>
            <button type="button" onClick={onPalette} title="Команды"><Command size={16} /><span>Команды</span></button>
          </div>
        </footer>
      </div>

      {!collapsed ? (
        <div
          className="ff-nav-resize"
          onMouseDown={onResizeMouseDown}
          onKeyDown={resizeWithKeyboard}
          role="separator"
          tabIndex={0}
          aria-label="Ширина сайдбара"
          aria-orientation="vertical"
          aria-valuemin={SIDEBAR_MIN_WIDTH}
          aria-valuemax={SIDEBAR_MAX_WIDTH}
          aria-valuenow={clampSidebarWidth(width)}
          aria-valuetext={`${clampSidebarWidth(width)} пикселей`}
          title="Изменить ширину: стрелки влево и вправо, Shift — быстрее"
        />
      ) : null}
    </aside>
  );
}


function NavigatorOrganizationSection({ section, assignments, projectsById, forestByProject, projectSnapshots, selectedProjectId, collapsedProjectIds, threadsPage, loadingMoreThreads, onLoadProject, onLoadMoreThreads, onLoadMoreOrganizationProject, onToggleProject, onCreateProjectChat, rootLoads, projectLoads, rootLoadLimitReached, onLoadMoreRoots, onRetryRoot, onRetryProject, view, showArchived, environmentById, selectedId, unreadThreadIds, collapsedThreads, actionsThreadId, actionsMenuRef, onSelect, onToggle, onTogglePin, onOpenActions, onAction, sections, saving, renaming, renameValue, onRenameValue, onStartRename, onRename, onCancelRename, onDelete, onMoveSection, onMoveItem, onPlaceItem, editing }: {
  section: NavigationSection;
  assignments: readonly NavigationAssignment[];
  projectsById: ReadonlyMap<string, Project>;
  forestByProject: ReadonlyMap<string, ThreadTreeNode[]>;
  projectSnapshots: Record<string, { threads: Thread[]; page?: ThreadListPageMetadata; loading?: boolean; error?: string }>;
  selectedProjectId?: string;
  collapsedProjectIds: ReadonlySet<string>;
  threadsPage?: ThreadListPageMetadata;
  loadingMoreThreads: boolean;
  onLoadProject?: (id: string, more?: boolean) => void;
  onLoadMoreThreads: () => void;
  onLoadMoreOrganizationProject: (id: string) => void;
  onToggleProject: (id: string) => void;
  onCreateProjectChat: (id: string) => void;
  rootLoads: Readonly<Record<string, OrganizationRootLoad>>;
  projectLoads: Readonly<Record<string, OrganizationProjectLoad>>;
  rootLoadLimitReached: boolean;
  onLoadMoreRoots: () => void;
  onRetryRoot: (id: string) => void;
  onRetryProject: (id: string) => void;
  view: NavigatorView;
  showArchived: boolean;
  environmentById: ReadonlyMap<string, Environment>;
  selectedId?: string;
  unreadThreadIds: ReadonlySet<string>;
  collapsedThreads: ReadonlySet<string>;
  actionsThreadId?: string;
  actionsMenuRef: React.RefObject<HTMLDivElement | null>;
  onSelect: (id: string, projectId?: string) => void;
  onToggle: (id: string) => void;
  onTogglePin: (id: string, projectId: string) => void;
  onOpenActions: (id: string | undefined) => void;
  onAction: (id: string, action: NavigatorThreadAction, projectId?: string) => void;
  sections: readonly NavigationSection[];
  saving: boolean;
  renaming: boolean;
  renameValue: string;
  onRenameValue: (value: string) => void;
  onStartRename: () => void;
  onRename: () => void;
  onCancelRename: () => void;
  onDelete: () => void;
  onMoveSection: (direction: "up" | "down") => void;
  onMoveItem: (item: Pick<NavigationAssignment, "itemKind" | "itemId">, direction: "up" | "down") => void;
  onPlaceItem: (item: Pick<NavigationAssignment, "itemKind" | "itemId">, sectionId?: string) => void;
  editing: boolean;
}): ReactNode {
  const [collapsed, setCollapsed] = useState(false);
  const rootsById = new Map<string, ThreadTreeNode>();
  for (const nodes of forestByProject.values()) for (const node of nodes) rootsById.set(node.thread.id, node);
  return <section className="ff-nav-organization-section" aria-label={`Раздел «${section.name}»`}>
    <header className="ff-nav-organization-header">
      {renaming ? <form onSubmit={(event) => { event.preventDefault(); onRename(); }}><input value={renameValue} onChange={(event) => onRenameValue(event.target.value)} maxLength={80} aria-label="Новое название раздела" autoFocus /><button type="submit" disabled={!renameValue.trim() || saving}>Сохранить</button><button type="button" onClick={onCancelRename} disabled={saving}>Отмена</button></form> : <button type="button" className="ff-nav-organization-title-toggle" onClick={() => setCollapsed((value) => !value)} aria-expanded={!collapsed} aria-controls={`ff-nav-section-${section.id}`}><ChevronRight size={13} className={collapsed ? "" : "is-open"} aria-hidden="true" /><strong>{section.name}</strong></button>}
      {!renaming && editing ? <span className="ff-nav-organization-actions"><button type="button" onClick={() => onMoveSection("up")} disabled={saving || section.position === 0} aria-label={`Поднять раздел «${section.name}»`} title="Поднять раздел"><ArrowUp size={13} /></button><button type="button" onClick={() => onMoveSection("down")} disabled={saving || section.position === sections.length - 1} aria-label={`Опустить раздел «${section.name}»`} title="Опустить раздел"><ArrowDown size={13} /></button><button type="button" onClick={onStartRename} disabled={saving} aria-label={`Переименовать раздел «${section.name}»`} title="Переименовать"><Pencil size={13} /></button><button type="button" onClick={onDelete} disabled={saving} aria-label={`Убрать раздел «${section.name}»`} title="Убрать раздел; чаты и проекты останутся"><X size={14} /></button></span> : null}
    </header>
    {!collapsed && <div id={`ff-nav-section-${section.id}`}>{assignments.length ? assignments.map((assignment) => {
      const project = assignment.itemKind === "project" ? projectsById.get(assignment.itemId) : undefined;
      const loadedRoot = assignment.itemKind === "thread" && rootLoads[assignment.itemId]?.threads ? buildThreadForest(rootLoads[assignment.itemId]!.threads!).find((node) => node.thread.id === assignment.itemId) : undefined;
      const root = assignment.itemKind === "thread" ? rootsById.get(assignment.itemId) ?? loadedRoot : undefined;
      const rootLoad = assignment.itemKind === "thread" ? rootLoads[assignment.itemId] : undefined;
      const title = project?.name ?? (root ? threadTitle(root.thread) : "Недоступный элемент");
      const projectId = project?.id ?? root?.thread.projectId;
      return <div className="ff-nav-organization-item" key={`${assignment.itemKind}:${assignment.itemId}`}>
        {editing ? <div className="ff-nav-organization-item-tools"><button type="button" onClick={() => onMoveItem(assignment, "up")} disabled={saving || assignment.position === 0} aria-label={`Поднять «${title}»`}><ArrowUp size={12} /></button><button type="button" onClick={() => onMoveItem(assignment, "down")} disabled={saving || assignment.position === assignments.length - 1} aria-label={`Опустить «${title}»`}><ArrowDown size={12} /></button><select value={assignment.sectionId} disabled={saving} aria-label={`Переместить «${title}» в раздел`} onChange={(event) => onPlaceItem(assignment, event.target.value || undefined)}><option value="">В общий список</option>{sections.map((candidate) => <option value={candidate.id} key={candidate.id}>{candidate.name}</option>)}</select><button type="button" onClick={() => onPlaceItem(assignment)} disabled={saving} aria-label={`Вернуть «${title}» в общий список`} title="Вернуть в общий список"><X size={13} /></button></div> : null}
        {project ? <OrganizationProjectTree project={project} forest={filterOrganizationForest(forestByProject.get(project.id) ?? [], view, showArchived)} snapshot={projectSnapshots[project.id] ?? projectLoads[project.id]} selectedProjectId={selectedProjectId} collapsed={collapsedProjectIds.has(project.id)} threadsPage={threadsPage} loadingMoreThreads={loadingMoreThreads} onLoadProject={onLoadProject} onLoadMoreThreads={onLoadMoreThreads} onLoadMoreOrganizationProject={onLoadMoreOrganizationProject} onToggleProject={onToggleProject} onCreateProjectChat={onCreateProjectChat} environmentById={environmentById} selectedId={selectedId} unreadThreadIds={unreadThreadIds} collapsedThreads={collapsedThreads} actionsThreadId={actionsThreadId} actionsMenuRef={actionsMenuRef} onSelect={onSelect} onToggle={onToggle} onTogglePin={onTogglePin} onOpenActions={onOpenActions} onAction={onAction} /> : assignment.itemKind === "project" ? <OrganizationProjectFallback load={projectLoads[assignment.itemId]} onRetry={() => onRetryProject(assignment.itemId)} /> : root && projectId ? <OrganizationRootTree root={root} view={view} showArchived={showArchived} environmentById={environmentById} selectedId={selectedId} unreadThreadIds={unreadThreadIds} collapsedThreads={collapsedThreads} actionsThreadId={actionsThreadId} actionsMenuRef={actionsMenuRef} projectId={projectId} onSelect={onSelect} onToggle={onToggle} onTogglePin={onTogglePin} onOpenActions={onOpenActions} onAction={onAction} sections={sections} assignment={assignment} onPlaceItem={onPlaceItem} disabled={saving} /> : <OrganizationRootFallback load={rootLoad} onRetry={() => onRetryRoot(assignment.itemId)} />}
      </div>;
    }) : <div className="ff-nav-list-empty">Добавьте проект или верхнюю задачу через меню «…».</div>}</div>}
    {rootLoadLimitReached ? <button type="button" className="ff-nav-load-more" onClick={onLoadMoreRoots} disabled={saving}>Загрузить ещё размещённые чаты</button> : null}
  </section>;
}

function OrganizationProjectTree({ project, forest, snapshot, selectedProjectId, collapsed, threadsPage, loadingMoreThreads, onLoadProject, onLoadMoreThreads, onLoadMoreOrganizationProject, onToggleProject, onCreateProjectChat, environmentById, selectedId, unreadThreadIds, collapsedThreads, actionsThreadId, actionsMenuRef, onSelect, onToggle, onTogglePin, onOpenActions, onAction }: {
  project: Project;
  forest: readonly ThreadTreeNode[];
  snapshot?: { project?: Project; threads?: Thread[]; page?: ThreadListPageMetadata; loading?: boolean; loadingMore?: boolean; error?: string };
  selectedProjectId?: string;
  collapsed: boolean;
  threadsPage?: ThreadListPageMetadata;
  loadingMoreThreads: boolean;
  onLoadProject?: (id: string, more?: boolean) => void;
  onLoadMoreThreads: () => void;
  onLoadMoreOrganizationProject: (id: string) => void;
  onToggleProject: (id: string) => void;
  onCreateProjectChat: (id: string) => void;
  environmentById: ReadonlyMap<string, Environment>;
  selectedId?: string;
  unreadThreadIds: ReadonlySet<string>;
  collapsedThreads: ReadonlySet<string>;
  actionsThreadId?: string;
  actionsMenuRef: React.RefObject<HTMLDivElement | null>;
  onSelect: (id: string, projectId?: string) => void;
  onToggle: (id: string) => void;
  onTogglePin: (id: string, projectId: string) => void;
  onOpenActions: (id: string | undefined) => void;
  onAction: (id: string, action: NavigatorThreadAction, projectId?: string) => void;
}): ReactNode {
  const selected = project.id === selectedProjectId;
  const page = selected ? threadsPage : snapshot?.page;
  const loadingMore = selected ? loadingMoreThreads : Boolean(snapshot?.loading || snapshot?.loadingMore);
  const usesStandaloneSnapshot = !projectSnapshotsOwns(project.id, snapshot, selectedProjectId);
  return <div className="ff-nav-organization-project">
    <div className="ff-nav-project-header">
      <button type="button" className="ff-nav-project-row" onClick={() => onToggleProject(project.id)} aria-expanded={!collapsed} aria-controls={!collapsed ? `ff-nav-project-${project.id}` : undefined} title={project.path}>
        <ChevronRight size={13} className={collapsed ? "" : "is-open"} aria-hidden="true" />
        <span className="ff-nav-project-glyph"><Folder size={15} /></span>
        <span><strong>{project.name}</strong><small className="cc-sr-only">{project.path}</small></span>
      </button>
      <button type="button" className="ff-nav-project-create" onClick={() => onCreateProjectChat(project.id)} title={`Новый чат · ${project.name}`} aria-label={`Новый чат в проекте «${project.name}»`}><Plus size={15} /></button>
    </div>
    {!collapsed ? <div className="ff-nav-project-content" id={`ff-nav-project-${project.id}`}>
      {snapshot?.error && !selected ? <InlineError message={snapshot.error} retry={() => onLoadProject?.(project.id)} /> : null}
      {!snapshot?.loading && !snapshot?.error && !forest.length ? <div className="ff-nav-list-empty">Нет чатов в текущем фильтре</div> : null}
      {forest.map((node) => <NavigatorThreadBranch key={node.thread.id} node={node} environmentById={environmentById} selectedId={selectedId} unreadThreadIds={unreadThreadIds} collapsedThreads={collapsedThreads} pinnedIds={new Set()} actionsThreadId={actionsThreadId} actionsMenuRef={actionsMenuRef} onSelect={(id) => onSelect(id, project.id)} onToggle={onToggle} onTogglePin={(id) => onTogglePin(id, project.id)} onOpenActions={onOpenActions} onAction={(id, action) => onAction(id, action, project.id)} />)}
      {page?.hasMore ? <button type="button" className="ff-nav-load-more" onClick={() => selected ? onLoadMoreThreads() : usesStandaloneSnapshot ? onLoadMoreOrganizationProject(project.id) : onLoadProject?.(project.id, true)} disabled={loadingMore}>{loadingMore ? <LoaderCircle className="cc-spin" size={13} /> : <ArrowDown size={13} />}Ещё чаты</button> : null}
    </div> : null}
  </div>;
}

function projectSnapshotsOwns(projectId: string, snapshot: { project?: Project } | undefined, selectedProjectId: string | undefined): boolean {
  return projectId === selectedProjectId || !snapshot?.project;
}

function OrganizationRootTree({ root, view, showArchived, environmentById, selectedId, unreadThreadIds, collapsedThreads, actionsThreadId, actionsMenuRef, projectId, onSelect, onToggle, onTogglePin, onOpenActions, onAction, sections, assignment, onPlaceItem, disabled }: {
  root: ThreadTreeNode;
  view: NavigatorView;
  showArchived: boolean;
  environmentById: ReadonlyMap<string, Environment>;
  selectedId?: string;
  unreadThreadIds: ReadonlySet<string>;
  collapsedThreads: ReadonlySet<string>;
  actionsThreadId?: string;
  actionsMenuRef: React.RefObject<HTMLDivElement | null>;
  projectId: string;
  onSelect: (id: string, projectId?: string) => void;
  onToggle: (id: string) => void;
  onTogglePin: (id: string, projectId: string) => void;
  onOpenActions: (id: string | undefined) => void;
  onAction: (id: string, action: NavigatorThreadAction, projectId?: string) => void;
  sections: readonly NavigationSection[];
  assignment: NavigationAssignment;
  onPlaceItem: (item: Pick<NavigationAssignment, "itemKind" | "itemId">, sectionId?: string) => void;
  disabled: boolean;
}): ReactNode {
  const visible = filterOrganizationForest([root], view, showArchived)[0];
  if (!visible) return <div className="ff-nav-list-empty">Нет чатов в текущем фильтре</div>;
  return <NavigatorThreadBranch node={visible} environmentById={environmentById} selectedId={selectedId} unreadThreadIds={unreadThreadIds} collapsedThreads={collapsedThreads} pinnedIds={new Set()} actionsThreadId={actionsThreadId} actionsMenuRef={actionsMenuRef} onSelect={(id) => onSelect(id, projectId)} onToggle={onToggle} onTogglePin={(id) => onTogglePin(id, projectId)} onOpenActions={onOpenActions} onAction={(id, action) => onAction(id, action, projectId)} organizationSections={sections} organizationAssignment={assignment} onPlaceInSection={onPlaceItem} organizationDisabled={disabled} />;
}

function OrganizationRootFallback({ load, onRetry }: { load?: OrganizationRootLoad; onRetry: () => void }): ReactNode {
  if (load?.status === "loading") return <div className="ff-nav-organization-recovery" role="status"><LoaderCircle className="cc-spin" size={13} />Загрузка задачи…</div>;
  if (load?.status === "not_found") return <div className="ff-nav-organization-recovery">{load.message}</div>;
  return <div className="ff-nav-organization-recovery" role={load?.status === "error" ? "status" : undefined}><span>{load?.message ?? "Задача ещё загружается."}</span><button type="button" onClick={onRetry}>Повторить</button></div>;
}

function OrganizationProjectFallback({ load, onRetry }: { load?: OrganizationProjectLoad; onRetry: () => void }): ReactNode {
  if (load?.status === "loading") return <div className="ff-nav-organization-recovery" role="status"><LoaderCircle className="cc-spin" size={13} />Загрузка проекта…</div>;
  if (load?.status === "not_found") return <div className="ff-nav-organization-recovery">{load.message}</div>;
  return <div className="ff-nav-organization-recovery" role={load?.status === "error" ? "status" : undefined}><span>{load?.message ?? "Проект ещё загружается."}</span><button type="button" onClick={onRetry}>Повторить</button></div>;
}

function NavigatorThreadBranch({ node, environmentById, selectedId, unreadThreadIds, collapsedThreads, pinnedIds, actionsThreadId, actionsMenuRef, depth = 0, onSelect, onToggle, onTogglePin, onOpenActions, onAction, organizationSections, organizationAssignment, onPlaceInSection, organizationDisabled = false }: {
  node: ThreadTreeNode;
  environmentById: ReadonlyMap<string, Environment>;
  selectedId?: string;
  unreadThreadIds: ReadonlySet<string>;
  collapsedThreads: ReadonlySet<string>;
  pinnedIds: ReadonlySet<string>;
  actionsThreadId?: string;
  actionsMenuRef: React.RefObject<HTMLDivElement | null>;
  depth?: number;
  onSelect: (id: string) => void;
  onToggle: (id: string) => void;
  onTogglePin: (id: string) => void;
  onOpenActions: (id: string | undefined) => void;
  onAction: (threadId: string, action: NavigatorThreadAction) => void;
  organizationSections?: readonly NavigationSection[];
  organizationAssignment?: NavigationAssignment;
  onPlaceInSection?: (item: Pick<NavigationAssignment, "itemKind" | "itemId">, sectionId?: string) => void;
  organizationDisabled?: boolean;
}): ReactNode {
  const { thread } = node;
  const hasChildren = node.children.length > 0;
  const collapsed = collapsedThreads.has(thread.id);
  const selected = selectedId === thread.id;
  const unread = unreadThreadIds.has(thread.id);
  const mode = threadMode(thread);
  const menuOpen = actionsThreadId === thread.id;
  const pinned = pinnedIds.has(thread.id);
  const role = mode === "chief" ? "Команда" : mode === "child" ? "Дочерний агент" : providerLabel(thread.providerId);
  const environment = environmentById.get(thread.environmentId);
  const environmentLabel = environment ? `${environment.kind === "worktree" ? "Worktree" : "Рабочая копия"}${environment.branch ? ` · ${environment.branch}` : ""}\n${environment.path}` : "";
  const actionsTriggerId = useId();
  const actionsPanelId = useId();
  function chooseAction(action: () => void): void {
    // A modal opened by the action must remember this stable trigger, not a
    // menu button which is about to unmount from its portal.
    document.getElementById(actionsTriggerId)?.focus({ preventScroll: true });
    onOpenActions(undefined);
    action();
  }
  return (
    <div className={`ff-nav-thread ${selected ? "is-selected" : ""} ${menuOpen ? "has-open-menu" : ""}`} style={{ "--ff-thread-depth": Math.min(depth, 4) } as React.CSSProperties}>
      <div className="ff-nav-thread-row">
        <span className="ff-nav-thread-indent" />
        {hasChildren ? (
          <button
            type="button"
            className="ff-nav-thread-toggle"
            onClick={() => onToggle(thread.id)}
            aria-label={collapsed ? "Развернуть дочерние чаты" : "Свернуть дочерние чаты"}
            aria-expanded={!collapsed}
            aria-controls={!collapsed ? `ff-nav-thread-children-${thread.id}` : undefined}
          >{collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}</button>
        ) : <span className="ff-nav-thread-toggle is-placeholder" />}
        <button type="button" className="ff-nav-thread-main" onClick={() => onSelect(thread.id)} aria-current={selected ? "page" : undefined} title={`${threadTitle(thread)}\n${role} · ${thread.model}${pinned ? " · Закреплён" : ""}${environmentLabel ? `\n${environmentLabel}` : ""}`}>
          <span className={`ff-nav-thread-icon is-${mode}`}>{mode === "chief" ? <UsersRound size={14} /> : mode === "child" ? <GitFork size={13} /> : <MessageSquare size={14} />}</span>
          <span className="ff-nav-thread-copy"><strong title={threadTitle(thread)}>{threadTitle(thread)}</strong><small>{role} · {thread.model}</small></span>
          <span className={`ff-nav-thread-state is-${node.aggregate}`} title={`${statusLabel(thread)} · ${absoluteTime(thread.updatedAt)}`}>
            {hasChildren && collapsed ? <span className="ff-nav-thread-child-count" title="Скрытые дочерние чаты">{countThreadTree(node.children)}</span> : null}
            {unread ? <b>Новый</b> : null}{thread.status !== "idle" && thread.status !== "archived" ? <span className="ff-nav-thread-state-icon" aria-hidden="true">{thread.status === "running" ? <LoaderCircle className="ff-nav-task-spinner" size={15} /> : <StatusMark status={thread.status} />}</span> : <time dateTime={thread.updatedAt}>{relativeTime(thread.updatedAt)}</time>}<span className="cc-sr-only">Статус: {statusLabel(thread)}.{hasChildren && collapsed ? ` Скрыто дочерних чатов: ${countThreadTree(node.children)}.` : ""}</span>
          </span>
        </button>
        <button id={actionsTriggerId} type="button" className="ff-nav-thread-actions-trigger" onClick={() => { onOpenActions(menuOpen ? undefined : thread.id); }} aria-expanded={menuOpen} aria-controls={menuOpen ? actionsPanelId : undefined} aria-label={`Действия с чатом «${threadTitle(thread)}»`}><Ellipsis size={15} /></button>
        {menuOpen ? (
          <NavigatorThreadMenu id={actionsPanelId} triggerId={actionsTriggerId} menuRef={actionsMenuRef} onClose={() => onOpenActions(undefined)}>
            <button type="button" onClick={() => chooseAction(() => onTogglePin(thread.id))}>{pinned ? <PinOff size={14} /> : <Pin size={14} />}{pinned ? "Открепить" : "Закрепить"}</button>
            <div role="separator" aria-hidden="true" />
            <button type="button" onClick={() => chooseAction(() => onAction(thread.id, "rename"))}><Pencil size={14} />Переименовать</button>
            <button type="button" onClick={() => chooseAction(() => onAction(thread.id, "fork"))}><GitFork size={14} />Создать ветку</button>
            <button type="button" onClick={() => chooseAction(() => onAction(thread.id, "archive"))}><Archive size={14} />В архив</button>
            {!thread.parentId && organizationSections?.length && onPlaceInSection ? <>
              <div role="separator" aria-hidden="true" />
              {organizationSections.map((section) => <button type="button" key={section.id} disabled={organizationDisabled || organizationAssignment?.sectionId === section.id} onClick={() => chooseAction(() => onPlaceInSection({ itemKind: "thread", itemId: thread.id }, section.id))}>В «{section.name}»</button>)}
              {organizationAssignment ? <button type="button" disabled={organizationDisabled} onClick={() => chooseAction(() => onPlaceInSection({ itemKind: "thread", itemId: thread.id }))}>В общий список</button> : null}
            </> : null}
            <div role="separator" aria-hidden="true" />
            <button type="button" className="is-danger" onClick={() => chooseAction(() => onAction(thread.id, "delete"))}><Trash2 size={14} />Удалить</button>
          </NavigatorThreadMenu>
        ) : null}
      </div>
      {hasChildren && !collapsed ? <div className="ff-nav-thread-children" id={`ff-nav-thread-children-${thread.id}`}>{node.children.map((child) => (
        <NavigatorThreadBranch
          key={child.thread.id}
          node={child}
          environmentById={environmentById}
          selectedId={selectedId}
          unreadThreadIds={unreadThreadIds}
          collapsedThreads={collapsedThreads}
          pinnedIds={pinnedIds}
          actionsThreadId={actionsThreadId}
          actionsMenuRef={actionsMenuRef}
          depth={depth + 1}
          onSelect={onSelect}
          onToggle={onToggle}
          onTogglePin={onTogglePin}
          onOpenActions={onOpenActions}
          onAction={onAction}
          organizationSections={organizationSections}
          organizationAssignment={organizationAssignment}
          onPlaceInSection={onPlaceInSection}
          organizationDisabled={organizationDisabled}
        />
      ))}</div> : null}
    </div>
  );
}

function NavigatorPinnedRow({ pin, thread, selected, unread, onSelect, onUnpin }: {
  pin: NavigationPin;
  thread?: Thread;
  selected: boolean;
  unread: boolean;
  onSelect: (id: string) => void;
  onUnpin: (id: string) => void;
}): ReactNode {
  const title = thread ? threadTitle(thread) : pin.title;
  return (
    <div className={`ff-nav-pinned-row ${selected ? "is-selected" : ""}`}>
      <button type="button" className="ff-nav-pinned-main" onClick={() => onSelect(pin.id)} aria-current={selected ? "page" : undefined} title={`${title}${thread ? `\n${providerLabel(thread.providerId)} · ${thread.model}` : "\nОткрыть сохранённый чат"}`}>
        <Pin size={13} aria-hidden="true" />
        <strong>{title}</strong>
        {thread ? <span className="ff-nav-pinned-state">{thread.status !== "idle" && thread.status !== "archived" ? <span aria-hidden="true"><StatusMark status={thread.status} /></span> : null}<span className="cc-sr-only">{statusLabel(thread)}{unread ? ". Есть непрочитанный ответ" : ""}</span>{unread ? <i aria-hidden="true" /> : null}</span> : null}
      </button>
      <button type="button" className="ff-nav-unpin" onClick={(event) => {
        // Removing a focused shortcut must not strand keyboard focus on body.
        const focusTarget = event.currentTarget.closest(".ff-nav-project")?.querySelector<HTMLButtonElement>(".ff-nav-project-create");
        focusTarget?.focus();
        onUnpin(pin.id);
      }} title="Открепить чат" aria-label={`Открепить чат «${title}»`}><PinOff size={13} /></button>
    </div>
  );
}

function NavigatorArchivedRow({ thread, selected, unread, onSelect }: { thread: Thread; selected: boolean; unread: boolean; onSelect: (id: string) => void }): ReactNode {
  return (
    <button type="button" className={`ff-nav-archived-row ${selected ? "is-selected" : ""}`} onClick={() => onSelect(thread.id)} aria-current={selected ? "page" : undefined}>
      <Archive size={14} />
      <span><strong>{threadTitle(thread)}</strong><small>{providerLabel(thread.providerId)} · {thread.model}</small></span>
      {unread ? <b>Новый</b> : <time title={absoluteTime(thread.updatedAt)}>{relativeTime(thread.updatedAt)}</time>}
    </button>
  );
}
