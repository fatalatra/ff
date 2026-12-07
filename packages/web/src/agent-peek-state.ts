import type { Thread, ThreadDetail } from "@ff/shared";

/** Owns physical snapshot reads independently of a peek's effects/visibility. */
export class AgentPeekReadGate {
  private readonly pending = new Map<string, Promise<ThreadDetail>>();

  read(projectId: string, threadId: string, operation: () => Promise<ThreadDetail>): { promise: Promise<ThreadDetail>; joined: boolean } {
    const key = JSON.stringify([projectId, threadId]);
    const existing = this.pending.get(key);
    if (existing) return { promise: existing, joined: true };
    // Register before invoking the operation so synchronous/reentrant readers
    // also join one request. UI cleanup must never clear this ownership.
    const promise = Promise.resolve().then(operation);
    this.pending.set(key, promise);
    const release = (): void => {
      if (this.pending.get(key) === promise) this.pending.delete(key);
    };
    void promise.then(release, release);
    return { promise, joined: false };
  }
}

export const agentPeekReadGate = new AgentPeekReadGate();

/**
 * REST can recover lifecycle updates missed by the live stream. For tied clocks,
 * a response is authoritative only if no newer prop arrived during its request.
 */
export function resolvePeekThread(
  current: Thread,
  snapshot: Thread | undefined,
  currentPropRevision: number,
  requestedPropRevision: number | undefined,
): Thread {
  if (!snapshot || snapshot.id !== current.id || snapshot.projectId !== current.projectId) return current;
  const currentTime = Date.parse(current.updatedAt);
  const snapshotTime = Date.parse(snapshot.updatedAt);
  if (Number.isFinite(currentTime) && Number.isFinite(snapshotTime) && currentTime !== snapshotTime) {
    return snapshotTime > currentTime ? snapshot : current;
  }
  return requestedPropRevision === currentPropRevision ? snapshot : current;
}
