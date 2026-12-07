import type { ThreadHistorySearchMatch, ThreadHistorySearchResponse } from "@ff/shared";

export interface GlobalThreadSearchResult {
  matches: ThreadHistorySearchMatch[];
  hasMore: boolean;
  failedProjectIds: string[];
}

/** Search folders independently without flooding the API or publishing an obsolete query. */
export function scheduleGlobalThreadSearch(
  projectIds: readonly string[],
  query: string,
  search: (projectId: string, query: string) => Promise<ThreadHistorySearchResponse>,
  onResult: (result: GlobalThreadSearchResult) => void,
  delayMs = 180,
): () => void {
  let cancelled = false;
  const timer = setTimeout(() => {
    void (async () => {
      const ids = [...new Set(projectIds)];
      const found = new Map<string, ThreadHistorySearchMatch>();
      const failedProjectIds: string[] = [];
      let cursor = 0;
      let hasMore = false;
      await Promise.all(Array.from({ length: Math.min(3, ids.length) }, async () => {
        while (!cancelled && cursor < ids.length) {
          const projectId = ids[cursor++]!;
          try {
            const result = await search(projectId, query);
            if (cancelled) return;
            hasMore ||= result.page.hasMore;
            for (const match of result.matches) {
              if (match.thread.projectId === projectId) found.set(match.thread.id, match);
            }
          } catch {
            if (!cancelled) failedProjectIds.push(projectId);
          }
        }
      }));
      if (cancelled) return;
      const matches = [...found.values()].sort((a, b) => (
        b.thread.updatedAt.localeCompare(a.thread.updatedAt) || b.thread.id.localeCompare(a.thread.id)
      ));
      onResult({ matches: matches.slice(0, 100), hasMore: hasMore || matches.length > 100, failedProjectIds });
    })();
  }, delayMs);
  return () => { cancelled = true; clearTimeout(timer); };
}
