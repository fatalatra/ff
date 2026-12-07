import type { Thread } from "@ff/shared";

export type ThreadTreeGroup = "attention" | "running" | "recent";

export interface ThreadTreeNode {
  thread: Thread;
  children: ThreadTreeNode[];
  /** Highest-priority state anywhere in this thread's subtree. */
  aggregate: ThreadTreeGroup;
  /** Most recent activity anywhere in this thread's subtree. */
  latestAt: string;
}

export interface ThreadTreeFilter {
  query?: string;
  includeArchived?: boolean;
}

export interface ThreadTreeGroups {
  attention: ThreadTreeNode[];
  running: ThreadTreeNode[];
  recent: ThreadTreeNode[];
}

const GROUP_RANK: Record<ThreadTreeGroup, number> = {
  attention: 0,
  running: 1,
  recent: 2,
};

export function threadGroup(thread: Thread): ThreadTreeGroup {
  if (thread.status === "waiting_permission" || thread.status === "error") return "attention";
  if (thread.status === "running") return "running";
  return "recent";
}

function newer(first: string, second: string): string {
  return first.localeCompare(second) >= 0 ? first : second;
}

function compareNodes(first: ThreadTreeNode, second: ThreadTreeNode): number {
  return GROUP_RANK[first.aggregate] - GROUP_RANK[second.aggregate]
    || second.latestAt.localeCompare(first.latestAt)
    || first.thread.title.localeCompare(second.thread.title);
}

function finalize(node: ThreadTreeNode): ThreadTreeNode {
  node.children = node.children.map(finalize).sort(compareNodes);
  node.aggregate = node.children.reduce<ThreadTreeGroup>((aggregate, child) => (
    GROUP_RANK[child.aggregate] < GROUP_RANK[aggregate] ? child.aggregate : aggregate
  ), threadGroup(node.thread));
  node.latestAt = node.children.reduce((latest, child) => newer(latest, child.latestAt), node.thread.updatedAt);
  return node;
}

function wouldCreateCycle(thread: Thread, byId: Map<string, Thread>): boolean {
  const visited = new Set([thread.id]);
  let parentId = thread.parentId;
  while (parentId) {
    if (visited.has(parentId)) return true;
    visited.add(parentId);
    const parent = byId.get(parentId);
    if (parent?.projectId !== thread.projectId) break;
    parentId = parent.parentId;
  }
  return false;
}

/** Build a defensive forest: missing parents and cyclic relationships become roots. */
export function buildThreadForest(threads: readonly Thread[]): ThreadTreeNode[] {
  // A repeated snapshot must not attach the same mutable node twice. Keep the
  // first occurrence consistently for parent resolution and rendered rows.
  const byId = new Map<string, Thread>();
  for (const thread of threads) if (!byId.has(thread.id)) byId.set(thread.id, thread);
  const uniqueThreads = [...byId.values()];
  const nodes = new Map<string, ThreadTreeNode>(uniqueThreads.map((thread) => [thread.id, {
    thread,
    children: [],
    aggregate: threadGroup(thread),
    latestAt: thread.updatedAt,
  }]));
  const roots: ThreadTreeNode[] = [];

  for (const thread of uniqueThreads) {
    const node = nodes.get(thread.id)!;
    const parent = thread.parentId ? nodes.get(thread.parentId) : undefined;
    if (parent?.thread.projectId === thread.projectId && !wouldCreateCycle(thread, byId)) parent.children.push(node);
    else roots.push(node);
  }

  return roots.map(finalize).sort(compareNodes);
}

function matches(thread: Thread, query: string): boolean {
  return `${thread.title} ${thread.providerId} ${thread.model}`.toLowerCase().includes(query);
}

function filterNode(node: ThreadTreeNode, query: string, includeArchived: boolean): ThreadTreeNode | undefined {
  const children = node.children
    .map((child) => filterNode(child, query, includeArchived))
    .filter((child): child is ThreadTreeNode => Boolean(child));
  const selfEligible = includeArchived || node.thread.status !== "archived";
  const selfMatches = selfEligible && (!query || matches(node.thread, query));

  // An otherwise hidden parent remains visible when it is needed to explain a
  // matching/active descendant's lineage.
  if (!selfMatches && children.length === 0) return undefined;
  return {
    thread: node.thread,
    children,
    // Filtering only changes what is rendered. Keep the full team's rolled-up
    // state so a hidden running/blocked child can never make its Chief look idle.
    aggregate: node.aggregate,
    latestAt: node.latestAt,
  };
}

/** Filter without flattening: matching descendants always retain their ancestors. */
export function filterThreadForest(forest: readonly ThreadTreeNode[], options: ThreadTreeFilter = {}): ThreadTreeNode[] {
  const query = options.query?.trim().toLowerCase() ?? "";
  return forest
    .map((root) => filterNode(root, query, options.includeArchived ?? false))
    .filter((root): root is ThreadTreeNode => Boolean(root))
    .sort(compareNodes);
}

export function groupThreadForest(forest: readonly ThreadTreeNode[]): ThreadTreeGroups {
  const groups: ThreadTreeGroups = { attention: [], running: [], recent: [] };
  for (const root of forest) groups[root.aggregate].push(root);
  return groups;
}

export function countThreadTree(forest: readonly ThreadTreeNode[]): number {
  return forest.reduce((count, node) => count + 1 + countThreadTree(node.children), 0);
}
