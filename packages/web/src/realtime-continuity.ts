import type { ServerEvent } from "@ff/shared";

export interface RealtimeContinuityState {
  streamId?: string;
  eventSequence?: number;
}

const SERVER_EVENT_TYPES = new Set<ServerEvent["type"]>([
  "hello",
  "subscribed",
  "project.created",
  "project.updated",
  "project.deleted",
  "environment.created",
  "environment.deleted",
  "thread.created",
  "thread.updated",
  "thread.deleted",
  "message.created",
  "thread.event",
  "thread.turn_started",
  "thread.turn_ended",
  "thread.queue_updated",
]);

/** Validate the transport envelope before it can mutate client state. */
export function parseServerEventEnvelope(raw: string): ServerEvent {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError("Realtime frame must be an object");
  }
  const type = (parsed as { type?: unknown }).type;
  if (typeof type !== "string" || !SERVER_EVENT_TYPES.has(type as ServerEvent["type"])) {
    throw new TypeError("Realtime frame has an unknown event type");
  }
  return parsed as ServerEvent;
}

export interface RealtimeFrameIdentity {
  type: string;
  streamId?: string;
  eventSequence?: number;
}

export interface RealtimeContinuityResult {
  state: RealtimeContinuityState;
  continuityLost: boolean;
}

/**
 * Transport sequences are scoped to one websocket stream. They detect loss;
 * thread revisions remain the only ordering primitive for domain state.
 */
export function advanceRealtimeContinuity(
  current: RealtimeContinuityState,
  frame: RealtimeFrameIdentity,
): RealtimeContinuityResult {
  let continuityLost = false;
  let streamId = current.streamId;
  let eventSequence = current.eventSequence;

  if (frame.type === "hello") {
    if (current.streamId && frame.streamId !== current.streamId) continuityLost = true;
    if (frame.streamId) streamId = frame.streamId;
  }

  if (frame.eventSequence !== undefined) {
    if (frame.type !== "hello" && current.eventSequence !== undefined && frame.eventSequence !== current.eventSequence + 1) {
      continuityLost = true;
    }
    eventSequence = frame.eventSequence;
  } else if (current.streamId) {
    // Once hello established the versioned protocol, a sequence-less frame is
    // malformed. A REST snapshot is safer than silently accepting a hole.
    continuityLost = true;
    eventSequence = undefined;
  }

  return { state: { streamId, eventSequence }, continuityLost };
}

/** Preserve stream identity across a close so a restarted daemon is detected,
 * while resetting the per-connection sequence expected by the next hello. */
export function closeRealtimeContinuity(current: RealtimeContinuityState): RealtimeContinuityState {
  return { streamId: current.streamId };
}

export interface ByteBoundedEventBuffer<T> {
  events: T[];
  encodedBytes: number;
}

export function jsonEncodedBytes(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Bound reconciliation memory by both frame count and actual encoded bytes. */
export function appendByteBoundedEvent<T>(
  current: ByteBoundedEventBuffer<T>,
  item: T,
  countLimit: number,
  byteLimit: number,
): ByteBoundedEventBuffer<T> & { overflowed: boolean } {
  if (!Number.isSafeInteger(countLimit) || countLimit < 1) {
    throw new RangeError("Event buffer count limit must be a positive safe integer");
  }
  if (!Number.isSafeInteger(byteLimit) || byteLimit < 3) {
    throw new RangeError("Event buffer byte limit must be at least three bytes");
  }
  const itemBytes = jsonEncodedBytes(item) + 1;
  if (!Number.isFinite(itemBytes) || itemBytes + 2 > byteLimit) {
    return { events: [], encodedBytes: 0, overflowed: true };
  }
  if (current.events.length >= countLimit || current.encodedBytes + itemBytes + 2 > byteLimit) {
    return { events: [item], encodedBytes: itemBytes, overflowed: true };
  }
  return {
    events: [...current.events, item],
    encodedBytes: current.encodedBytes + itemBytes,
    overflowed: false,
  };
}
