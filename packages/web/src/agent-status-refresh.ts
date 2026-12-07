import type { Thread } from "@ff/shared";

export interface AgentStatusContext {
  projectId: string | undefined;
  thread: Thread | undefined;
  liveRevision: number;
  mutationEpoch: number;
}

/** A background child GET must not replace a newer REST, live, or local state. */
export async function refreshBackgroundAgentStatus(
  threadId: string,
  projectId: string,
  getContext: () => AgentStatusContext,
  read: () => Promise<Thread>,
  apply: (thread: Thread) => void,
): Promise<boolean> {
  const started = getContext();
  if (started.projectId !== projectId || started.thread?.id !== threadId
    || started.thread.projectId !== projectId) return false;
  const snapshot = await read();
  const current = getContext();
  if (snapshot.id !== threadId || snapshot.projectId !== projectId
    || current.projectId !== projectId || current.thread !== started.thread
    || current.liveRevision !== started.liveRevision
    || current.mutationEpoch !== started.mutationEpoch) return false;
  apply(snapshot);
  return true;
}
