import { api, ApiError } from "./api.js";
import { isQueueableSendConflict } from "./send-reroute.js";

export type AgentReplyDelivery = "send" | "send_now" | "queue";
export interface AgentReplyResult {
  /** queued acknowledges admission (or a replay already delivered), not completion. */
  delivery: "sent" | "queued";
}

interface RejectionOptions {
  cause?: unknown;
  status?: number;
  code?: string;
  queueSuggested?: boolean;
}

/**
 * Only a proven first-attempt rejection may release the caller's durable intent.
 * A failed retry cannot disprove acceptance by the earlier timed-out request.
 * Preflight callers must apply the same !retry rule before constructing this.
 */
export class AgentReplyRejectedError extends Error {
  override readonly name = "AgentReplyRejectedError";
  readonly definitive = true;
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly queueSuggested: boolean;

  constructor(message: string, options: RejectionOptions = {}) {
    super(message, { cause: options.cause });
    this.status = options.status;
    this.code = options.code;
    this.queueSuggested = options.queueSuggested ?? false;
  }
}

/**
 * Submit an already-persisted, text-only child reply without changing its ID,
 * body, or endpoint. "send_now" interrupts and continues in the same thread;
 * it is not in-flight steering. "send" retains its original idle-turn contract.
 * The caller owns project/thread preflight and durable retry intent lifecycle.
 */
export async function sendAgentReply(
  threadId: string,
  text: string,
  delivery: AgentReplyDelivery,
  clientMessageId: string,
  retry: boolean,
): Promise<AgentReplyResult> {
  try {
    if (delivery === "queue") {
      await api.enqueue(threadId, text, undefined, clientMessageId);
      return { delivery: "queued" };
    }
    if (delivery === "send_now") await api.sendNow(threadId, text, undefined, clientMessageId);
    else await api.send(threadId, text, undefined, clientMessageId);
    return { delivery: "sent" };
  } catch (cause) {
    if (delivery === "queue" && cause instanceof ApiError
      && cause.status === 409 && cause.code === "queue_item_delivered") {
      // Core.queueReplayOrConflict validates this exact queue request's durable
      // fingerprint before emitting queue_item_delivered. No cross-endpoint
      // POST or speculative replay is needed to acknowledge it.
      return { delivery: "queued" };
    }
    if (!retry && cause instanceof ApiError && cause.status >= 400 && cause.status < 500) {
      const queueSuggested = delivery === "send" && isQueueableSendConflict(cause);
      const ownTurnStarted = cause.code === "thread_active" || cause.code === "queue_pending";
      throw new AgentReplyRejectedError(
        queueSuggested
          ? ownTurnStarted
            ? "Агент уже начал работу. Сообщение не отправлено. После обновления статуса выберите «Отправить сейчас» для прерывания или «В очередь», чтобы дождаться завершения."
            : "Рабочая папка занята другим агентом. Сообщение не отправлено — выберите «В очередь», чтобы отправить его после текущей работы."
          : cause.message,
        { cause, status: cause.status, code: cause.code, queueSuggested },
      );
    }
    // Preserve uncertainty: the caller must retry the identical persisted
    // endpoint + request ID + text, never switch automatically to the queue.
    throw cause;
  }
}
