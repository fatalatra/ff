import { useEffect, useLayoutEffect, useState } from "react";
import type { Project, Thread, ThreadListPageMetadata, ThreadListResponse } from "@ff/shared";
import { api, type ListPageQuery } from "./api.js";

export interface SidebarProjectSnapshot {
  threads: Thread[];
  page?: ThreadListPageMetadata;
  loading?: boolean;
  error?: string;
}

interface SidebarProjectsInput {
  projects: Project[];
  selectedProjectId?: string;
  selectedThreads: Thread[];
  selectedPage?: ThreadListPageMetadata;
  offline: boolean;
  refreshVersion: number;
}

function threadsForProject(threads: Thread[], projectId: string): Thread[] {
  return threads.every((thread) => thread.projectId === projectId) ? threads : threads.filter((thread) => thread.projectId === projectId);
}

/** One queue for folder disclosures; responses can only update their own folder. */
export function createSidebarProjectsStore(
  read: (projectId: string, page?: ListPageQuery) => Promise<ThreadListResponse>,
  publish: (snapshots: Record<string, SidebarProjectSnapshot>) => void,
) {
  let snapshots: Record<string, SidebarProjectSnapshot> = {};
  let projects = new Set<string>();
  let selected: string | undefined;
  let offline = false;
  let active = 0;
  let nextRequest = 0;
  let disposed = false;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const versions = new Map<string, number>();
  const queue: { projectId: string; version: number; cursor?: string }[] = [];

  const emit = () => { if (!disposed) publish(snapshots); };
  function update(projectId: string, snapshot: SidebarProjectSnapshot) {
    snapshots = { ...snapshots, [projectId]: snapshot };
    emit();
  }
  function invalidate(projectId: string) {
    versions.set(projectId, ++nextRequest);
    for (let index = queue.length - 1; index >= 0; index--) {
      if (queue[index]!.projectId === projectId) queue.splice(index, 1);
    }
  }
  function valid(projectId: string, version: number) {
    return !disposed && !offline && projects.has(projectId) && selected !== projectId && versions.get(projectId) === version;
  }
  function pump() {
    while (!disposed && !offline && active < 2 && queue.length > 0) {
      const request = queue.shift()!;
      const { projectId, version, cursor } = request;
      if (!valid(projectId, version)) continue;
      active++;
      void Promise.resolve().then(() => read(projectId, { limit: 50, ...(cursor ? { cursor } : {}) })).then((response) => {
        if (!valid(projectId, version)) return;
        const rows = cursor ? [...(snapshots[projectId]?.threads ?? []), ...response.threads] : response.threads;
        const byId = new Map<string, Thread>();
        for (const thread of rows) {
          if (thread.projectId !== projectId) continue;
          const previous = byId.get(thread.id);
          // An overlapping older page must not roll back an already visible row.
          if (!previous || thread.updatedAt >= previous.updatedAt) byId.set(thread.id, thread);
        }
        update(projectId, { threads: [...byId.values()], page: response.page, loading: false });
      }).catch((error: unknown) => {
        if (valid(projectId, version)) update(projectId, {
          threads: snapshots[projectId]?.threads ?? [],
          page: snapshots[projectId]?.page,
          loading: false,
          error: error instanceof Error ? error.message : "Не удалось загрузить чаты",
        });
      }).finally(() => { active--; pump(); });
    }
  }
  function loadProject(projectId: string, more = false) {
    if (disposed || offline || !projects.has(projectId) || projectId === selected) return;
    const previous = snapshots[projectId];
    if (previous?.loading) return;
    if (more && (!previous?.page?.hasMore || !previous.page.nextCursor)) return;
    if (!more && previous?.page && !previous.error) return;
    const version = ++nextRequest;
    versions.set(projectId, version);
    update(projectId, { threads: previous?.threads ?? [], page: previous?.page, loading: true });
    queue.push({ projectId, version, ...(more ? { cursor: previous!.page!.nextCursor } : {}) });
    pump();
  }
  return {
    loadProject,
    configure(input: Omit<SidebarProjectsInput, "refreshVersion">) {
      // React StrictMode replays effect setup after cleanup on the same store.
      disposed = false;
      projects = new Set(input.projects.map((project) => project.id));
      const previousSelected = selected;
      selected = input.selectedProjectId;
      offline = input.offline;
      let changed = false;
      const next = { ...snapshots };
      for (const projectId of Object.keys(next)) {
        if (!projects.has(projectId)) {
          invalidate(projectId);
          delete next[projectId];
          changed = true;
        } else if (offline || (projectId === selected && previousSelected !== selected)) {
          invalidate(projectId);
          if (next[projectId]?.loading) { next[projectId] = { ...next[projectId]!, loading: false }; changed = true; }
        }
      }
      if (selected && projects.has(selected)) {
        const previous = next[selected];
        if (previous?.threads !== input.selectedThreads || previous.page !== input.selectedPage || previous.error || previous.loading) {
          next[selected] = { threads: threadsForProject(input.selectedThreads, selected), page: input.selectedPage };
          changed = true;
        }
      }
      if (changed) { snapshots = next; emit(); }
      pump();
    },
    refresh(delay = 200) {
      if (disposed) return;
      if (refreshTimer) clearTimeout(refreshTimer);
      // Invalidate now, before the debounce delay, so a pre-event response cannot land.
      for (const projectId of Object.keys(snapshots)) {
        if (projectId !== selected) {
          invalidate(projectId);
          snapshots = { ...snapshots, [projectId]: { ...snapshots[projectId]!, loading: false } };
        }
      }
      emit();
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        for (const projectId of Object.keys(snapshots)) {
          if (projectId === selected || !projects.has(projectId) || offline) continue;
          const previous = snapshots[projectId]!;
          // A refresh replaces the first page and its cursor as one snapshot.
          // This removes deleted rows instead of retaining stale pagination tails.
          snapshots = { ...snapshots, [projectId]: { threads: previous.threads } };
          loadProject(projectId);
        }
      }, delay);
    },
    dispose() {
      disposed = true;
      for (const projectId of versions.keys()) invalidate(projectId);
      queue.length = 0;
      if (refreshTimer) clearTimeout(refreshTimer);
    },
  };
}

export function useSidebarProjects(input: SidebarProjectsInput) {
  const [snapshots, setSnapshots] = useState<Record<string, SidebarProjectSnapshot>>({});
  const [store] = useState(() => createSidebarProjectsStore(api.threads, setSnapshots));
  // Configure before the navigator's passive disclosure effects request folders.
  // Child passive effects run before parent passive effects on initial mount.
  useLayoutEffect(() => {
    store.configure(input);
  }, [store, input.projects, input.selectedProjectId, input.selectedThreads, input.selectedPage, input.offline]);
  useEffect(() => {
    store.refresh();
  }, [store, input.refreshVersion, input.offline]);
  useEffect(() => () => store.dispose(), [store]);

  // Selected-project navigation is owned by App; never render its older folder cache.
  const visible = Object.fromEntries(input.projects.flatMap(({ id }) => {
    const snapshot = id === input.selectedProjectId
      ? { threads: threadsForProject(input.selectedThreads, id), page: input.selectedPage }
      : snapshots[id];
    return snapshot ? [[id, snapshot]] : [];
  })) as Record<string, SidebarProjectSnapshot>;
  return { snapshots: visible, loadProject: store.loadProject };
}
