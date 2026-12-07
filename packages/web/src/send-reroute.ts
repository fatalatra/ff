export const QUEUEABLE_SEND_CONFLICT_CODES = [
  "workspace_busy",
  "thread_active",
  "queue_pending",
] as const;

type QueueableSendConflictCode = typeof QUEUEABLE_SEND_CONFLICT_CODES[number];

export interface SubmittedComposerSnapshot {
  threadId: string;
  text: string;
  files: readonly string[];
  draftRevision: number;
  attachmentRevision: number;
}

export interface CurrentComposerSnapshot {
  selectedThreadId?: string;
  text: string;
  files: readonly string[];
  draftRevision: number;
  attachmentRevision: number;
}

/**
 * These 409s prove only that this HTTP attempt was rejected before acceptance.
 * A previously unconfirmed attempt with the same id must retain its identity;
 * callers must settle that uncertainty before allowing an automatic reroute.
 */
export function isQueueableSendConflict(cause: unknown): cause is { status: 409; code: QueueableSendConflictCode } {
  if (!cause || typeof cause !== "object") return false;
  const candidate = cause as { status?: unknown; code?: unknown };
  return candidate.status === 409
    && typeof candidate.code === "string"
    && QUEUEABLE_SEND_CONFLICT_CODES.includes(candidate.code as QueueableSendConflictCode);
}

/** Refuse an automatic reroute after any editor or selection change. */
export function sameComposerSnapshot(
  submitted: SubmittedComposerSnapshot,
  current: CurrentComposerSnapshot,
): boolean {
  return current.selectedThreadId === submitted.threadId
    && current.text.trim() === submitted.text
    && current.draftRevision === submitted.draftRevision
    && current.attachmentRevision === submitted.attachmentRevision
    && current.files.length === submitted.files.length
    && current.files.every((file, index) => file === submitted.files[index]);
}
