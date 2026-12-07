import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { randomUUID } from "node:crypto";
import { API_LIMITS, FF_VERSION, type ServerEvent } from "@ff/shared";
import { WebSocket, WebSocketServer } from "ws";

function eventThreadId(event: ServerEvent): string | undefined {
  switch (event.type) {
    case "thread.created":
    case "thread.updated":
      return event.thread.id;
    case "thread.deleted":
      return event.threadId;
    case "message.created":
    case "thread.transcript_replaced":
      return event.message.threadId;
    case "thread.event":
    case "thread.turn_started":
    case "thread.turn_ended":
    case "thread.queue_updated":
      return event.threadId;
    default:
      return undefined;
  }
}

function detailedEventThreadId(event: ServerEvent): string | undefined {
  switch (event.type) {
    case "message.created":
    case "thread.transcript_replaced":
      return event.message.threadId;
    case "thread.event":
    case "thread.queue_updated":
      return event.threadId;
    default:
      return undefined;
  }
}

export class EventHub {
  private readonly wss: WebSocketServer;
  private readonly subscriptions = new Map<WebSocket, Set<string>>();
  private readonly sequences = new Map<WebSocket, number>();
  private readonly threadRevisions = new Map<string, number>();
  private readonly streamId = randomUUID();

  constructor(private readonly options: {
    maxBufferedBytes?: number;
    maxInboundBytes?: number;
    maxSubscriptionThreads?: number;
  } = {}) {
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.options.maxInboundBytes ?? API_LIMITS.websocketInboundBytes,
    });
    this.wss.on("connection", (socket) => {
      this.subscriptions.set(socket, new Set());
      this.sequences.set(socket, 0);
      socket.send(JSON.stringify({
        type: "hello",
        version: FF_VERSION,
        streamId: this.streamId,
        eventSequence: 0,
      } satisfies ServerEvent));
      socket.on("message", (raw) => {
        try {
          const event: unknown = JSON.parse(raw.toString());
          if (!event || typeof event !== "object" || !("type" in event)) throw new Error("Invalid event");
          const record = event as Record<string, unknown>;
          if (record.type === "subscribe") {
            const max = this.options.maxSubscriptionThreads ?? API_LIMITS.websocketSubscriptionThreads;
            if (
              !Array.isArray(record.threadIds)
              || record.threadIds.length > max
              || record.threadIds.some((id) => typeof id !== "string" || !id || id.length > API_LIMITS.idempotencyKeyChars)
            ) {
              socket.close(1008, `threadIds must contain at most ${max} valid ids`);
              return;
            }
            const threadIds = [...new Set(record.threadIds as string[])];
            this.subscriptions.set(socket, new Set(threadIds));
            this.send(socket, { type: "subscribed", threadIds });
            return;
          }
          if (record.type === "ping") {
            this.send(socket, { type: "hello", version: FF_VERSION, streamId: this.streamId });
            return;
          }
          socket.close(1008, "unsupported client event");
        } catch {
          socket.close(1008, "malformed client event");
        }
      });
      socket.on("close", () => {
        this.subscriptions.delete(socket);
        this.sequences.delete(socket);
      });
      socket.on("error", () => {
        // Protocol/size errors are represented by the close code. The socket
        // owns no domain state, so there is nothing else to recover here.
      });
    });
  }

  private send(socket: WebSocket, event: ServerEvent): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    const nextSequence = (this.sequences.get(socket) ?? 0) + 1;
    const payload = JSON.stringify({ ...event, eventSequence: nextSequence } satisfies ServerEvent);
    const maxBufferedBytes = this.options.maxBufferedBytes ?? API_LIMITS.websocketBufferedBytes;
    if (socket.bufferedAmount + Buffer.byteLength(payload) > maxBufferedBytes) {
      socket.close(1013, "client is too slow; reconnect and reconcile over REST");
      return;
    }
    this.sequences.set(socket, nextSequence);
    socket.send(payload, (error) => {
      if (error && socket.readyState === WebSocket.OPEN) socket.close(1011, "event delivery failed");
    });
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(request, socket, head, (client) => this.wss.emit("connection", client, request));
  }

  /** Current authoritative watermark for an atomic, synchronous thread snapshot. */
  snapshotRevision(threadId: string): number {
    return this.threadRevisions.get(threadId) ?? 0;
  }

  publish(event: ServerEvent): void {
    const threadId = eventThreadId(event);
    const detailedThreadId = detailedEventThreadId(event);
    const revision = threadId === undefined ? undefined : (this.threadRevisions.get(threadId) ?? 0) + 1;
    if (threadId !== undefined && revision !== undefined) this.threadRevisions.set(threadId, revision);
    const authoritativeEvent: ServerEvent = revision === undefined ? event : { ...event, revision };
    for (const [socket, subscription] of this.subscriptions) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (detailedThreadId && !subscription.has(detailedThreadId)) continue;
      this.send(socket, authoritativeEvent);
    }
    if (event.type === "thread.deleted" && threadId) this.threadRevisions.delete(threadId);
  }

  close(): void {
    for (const client of this.wss.clients) client.close(1001, "server shutdown");
    this.subscriptions.clear();
    this.sequences.clear();
    this.threadRevisions.clear();
    this.wss.close();
  }
}
