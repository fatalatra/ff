import type { ReasoningEffort, Usage } from "@ff/shared";
import type { ToolDefinition } from "./tools.js";

export interface ApiToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export type ApiMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string;
      reasoning_content?: string;
      tool_calls?: ApiToolCall[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

export interface CompletionRequest {
  model: string;
  messages: ApiMessage[];
  tools: ToolDefinition[];
  maxTokens: number;
  thinking: boolean;
  reasoningEffort: ReasoningEffort;
  requestId: string;
}

export interface StreamedCompletion {
  content: string;
  reasoningContent: string;
  toolCalls: ApiToolCall[];
  finishReason?: string;
  usage?: Usage;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface StreamToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string | Record<string, unknown>;
  };
}

interface CompletionChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: StreamToolCallDelta[] | null;
    };
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: StreamToolCallDelta[] | null;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  } | null;
}

interface AccumulatedToolCall {
  id: string;
  name: string;
  arguments: string;
}

const MAX_ERROR_RESPONSE_BYTES = 16_000;
const MAX_NON_STREAM_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_STREAM_BYTES = 32 * 1024 * 1024;
const MAX_SSE_BUFFER_CHARS = 2 * 1024 * 1024;
const MAX_CONTENT_CHARS = 1024 * 1024;
const MAX_REASONING_CHARS = 1024 * 1024;
const MAX_TOOL_CALLS = 128;
const MAX_TOOL_NAME_CHARS = 512;
const MAX_TOOL_ID_CHARS = 2_048;
const MAX_TOOL_ARGUMENT_CHARS = 512 * 1024;
const MAX_TOTAL_TOOL_ARGUMENT_CHARS = 1024 * 1024;

/** Per-response inactivity deadlines, not a limit on an agent turn's duration. */
export interface CompletionTimeouts {
  firstByteMs?: number;
  idleMs?: number;
}

class GlmApiTimeoutError extends Error {
  constructor(stage: "first byte" | "next response bytes", milliseconds: number) {
    super(`GLM API timed out waiting for ${stage} after ${milliseconds}ms. The request was not retried.`);
    this.name = "GlmApiTimeoutError";
  }
}

class ResponseDeadline {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly idleMs: number;
  private readonly onAbort = (): void => { this.controller.abort(this.external.reason); };

  constructor(private readonly external: AbortSignal, timeouts: CompletionTimeouts) {
    const firstByteMs = timeouts.firstByteMs ?? 180_000;
    this.idleMs = timeouts.idleMs ?? 120_000;
    for (const milliseconds of [firstByteMs, this.idleMs]) {
      if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0 || milliseconds > 2_147_483_647) {
        throw new RangeError("GLM response deadlines must be positive bounded integer milliseconds");
      }
    }
    external.addEventListener("abort", this.onAbort, { once: true });
    if (external.aborted) this.onAbort();
    else this.arm("first byte", firstByteMs);
  }

  private arm(stage: "first byte" | "next response bytes", milliseconds: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.controller.abort(new GlmApiTimeoutError(stage, milliseconds)), milliseconds);
  }

  wait<T>(operation: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        this.signal.removeEventListener("abort", onAbort);
        reject(this.signal.reason);
      };
      this.signal.addEventListener("abort", onAbort, { once: true });
      // Observe the underlying operation even if an injected fetch/reader
      // ignores cancellation and settles after this caller has already left.
      void operation.then((value) => {
        this.signal.removeEventListener("abort", onAbort);
        if (this.signal.aborted) reject(this.signal.reason);
        else resolve(value);
      }, (error: unknown) => {
        this.signal.removeEventListener("abort", onAbort);
        reject(this.signal.aborted ? this.signal.reason : error);
      });
      if (this.signal.aborted) onAbort();
    });
  }

  async read(reader: ReadableStreamDefaultReader<Uint8Array>) {
    this.signal.throwIfAborted();
    const result = await this.wait(reader.read());
    if (!result.done && result.value.byteLength > 0) this.arm("next response bytes", this.idleMs);
    return result;
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.external.removeEventListener("abort", this.onAbort);
  }
}

function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>, reason?: unknown): void {
  // Stream cancellation closes pending reads synchronously, but its underlying
  // cancel hook may never settle. Do not replace a completed/aborted turn with
  // an unbounded wait for that hook.
  void reader.cancel(reason).catch(() => {});
}

export async function createChatCompletion(
  fetchImpl: FetchLike,
  baseUrl: string,
  apiKey: string,
  request: CompletionRequest,
  signal: AbortSignal,
  onText: (text: string) => void,
  onReasoning: (text: string) => void,
  timeouts: CompletionTimeouts = {},
): Promise<StreamedCompletion> {
  const deadline = new ResponseDeadline(signal, timeouts);
  try {
    deadline.signal.throwIfAborted();
    const fetching = fetchImpl(completionUrl(baseUrl), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "Accept-Language": "en-US,en",
      },
      body: JSON.stringify({
        model: request.model,
        messages: request.messages,
        tools: request.tools,
        tool_choice: "auto",
        stream: true,
        tool_stream: true,
        max_tokens: request.maxTokens,
        request_id: request.requestId,
        thinking: {
          type: request.reasoningEffort === "none"
            ? "disabled"
            : request.reasoningEffort === "high"
              ? "enabled"
              : request.thinking ? "enabled" : "disabled",
          clear_thinking: false,
        },
      }),
      signal: deadline.signal,
    });
    void fetching.then((lateResponse) => {
      if (deadline.signal.aborted) void lateResponse.body?.cancel(deadline.signal.reason).catch(() => {});
    }, () => {});
    const response = await deadline.wait(fetching);

    if (!response.ok) {
      const detail = await responseTextLimited(response, MAX_ERROR_RESPONSE_BYTES, apiKey, deadline);
      const safeDetail = detail ? cleanApiError(detail, apiKey) : "";
      throw new Error(`GLM API returned HTTP ${response.status}${safeDetail ? `: ${safeDetail}` : ""}`);
    }

    const state = createAccumulationState(onText, onReasoning);
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      if (!response.body) throw new Error("GLM API returned an empty streaming response");
      const terminalMarkerSeen = await consumeSse(response.body, (data) => {
        if (data === "[DONE]") return true;
        state.add(parseChunk(data));
        return false;
      }, deadline);
      if (!terminalMarkerSeen) {
        throw new Error("GLM API response stream ended before its [DONE] marker");
      }
    } else {
      const raw = await responseTextBounded(response, MAX_NON_STREAM_RESPONSE_BYTES, false, deadline);
      if (!raw.trim()) throw new Error("GLM API returned an empty response");
      state.add(parseChunk(raw));
    }
    return state.finish();
  } finally {
    deadline.dispose();
  }
}

function createAccumulationState(onText: (text: string) => void, onReasoning: (text: string) => void): {
  add: (chunk: CompletionChunk) => void;
  finish: () => StreamedCompletion;
} {
  let content = "";
  let reasoningContent = "";
  let finishReason: string | undefined;
  let usage: Usage | undefined;
  const toolCalls = new Map<number, AccumulatedToolCall>();
  let totalToolArgumentChars = 0;

  const add = (chunk: CompletionChunk): void => {
    const choice = chunk.choices?.[0];
    const delta = choice?.delta ?? choice?.message;
    if (typeof delta?.content === "string" && delta.content.length > 0) {
      assertWithinLimit(content.length + delta.content.length, MAX_CONTENT_CHARS, "response text");
      content += delta.content;
      onText(delta.content);
    }
    if (typeof delta?.reasoning_content === "string" && delta.reasoning_content.length > 0) {
      assertWithinLimit(
        reasoningContent.length + delta.reasoning_content.length,
        MAX_REASONING_CHARS,
        "reasoning text",
      );
      reasoningContent += delta.reasoning_content;
      onReasoning(delta.reasoning_content);
    }
    for (const incoming of delta?.tool_calls ?? []) {
      const index = typeof incoming.index === "number" ? incoming.index : toolCalls.size;
      if (!toolCalls.has(index) && toolCalls.size >= MAX_TOOL_CALLS) {
        throw new Error(`GLM API response exceeded the tool-call limit (${MAX_TOOL_CALLS})`);
      }
      const existing = toolCalls.get(index) ?? { id: "", name: "", arguments: "" };
      if (incoming.id) {
        assertWithinLimit(incoming.id.length, MAX_TOOL_ID_CHARS, "tool-call id");
        existing.id = incoming.id;
      }
      if (incoming.function?.name) {
        assertWithinLimit(existing.name.length + incoming.function.name.length, MAX_TOOL_NAME_CHARS, "tool name");
        existing.name += incoming.function.name;
      }
      let nextArguments = existing.arguments;
      if (typeof incoming.function?.arguments === "string") {
        nextArguments += incoming.function.arguments;
      } else if (incoming.function?.arguments && typeof incoming.function.arguments === "object") {
        nextArguments = JSON.stringify(incoming.function.arguments);
      }
      assertWithinLimit(nextArguments.length, MAX_TOOL_ARGUMENT_CHARS, "tool arguments");
      const nextTotal = totalToolArgumentChars - existing.arguments.length + nextArguments.length;
      assertWithinLimit(nextTotal, MAX_TOTAL_TOOL_ARGUMENT_CHARS, "combined tool arguments");
      totalToolArgumentChars = nextTotal;
      existing.arguments = nextArguments;
      toolCalls.set(index, existing);
    }
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    if (chunk.usage) {
      usage = {
        inputTokens: finiteNumber(chunk.usage.prompt_tokens),
        outputTokens: finiteNumber(chunk.usage.completion_tokens),
        cacheReadTokens: finiteNumber(chunk.usage.prompt_tokens_details?.cached_tokens),
      };
    }
  };

  const finish = (): StreamedCompletion => ({
    content,
    reasoningContent,
    toolCalls: [...toolCalls.entries()]
      .sort(([left], [right]) => left - right)
      .map(([index, call]) => ({
        id: call.id || `glm_tool_${index}`,
        type: "function",
        function: { name: call.name, arguments: call.arguments || "{}" },
      })),
    finishReason,
    usage,
  });
  return { add, finish };
}

async function consumeSse(
  stream: ReadableStream<Uint8Array>,
  onData: (data: string) => boolean,
  deadline: ResponseDeadline,
): Promise<boolean> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await deadline.read(reader);
      if (done) break;
      totalBytes += value.byteLength;
      assertWithinLimit(totalBytes, MAX_STREAM_BYTES, "response stream");
      buffer += decoder.decode(value, { stream: true });
      const drained = drainEvents(buffer, onData, false);
      if (drained.terminal) {
        cancelReader(reader);
        return true;
      }
      buffer = drained.tail;
      assertWithinLimit(buffer.length, MAX_SSE_BUFFER_CHARS, "SSE event buffer");
    }
    buffer += decoder.decode();
    const drained = drainEvents(buffer, onData, true);
    assertWithinLimit(drained.tail.length, MAX_SSE_BUFFER_CHARS, "SSE event buffer");
    return drained.terminal;
  } catch (error) {
    cancelReader(reader, error);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function drainEvents(buffer: string, onData: (data: string) => boolean, flush: boolean): { tail: string; terminal: boolean } {
  const boundary = /\r?\n\r?\n|\r\r/gu;
  let cursor = 0;
  for (let match = boundary.exec(buffer); match; match = boundary.exec(buffer)) {
    if (emitSseEvent(buffer.slice(cursor, match.index).replaceAll("\r\n", "\n").replaceAll("\r", "\n"), onData)) {
      return { tail: "", terminal: true };
    }
    cursor = boundary.lastIndex;
  }
  const tail = buffer.slice(cursor);
  if (flush && tail.length > 0) {
    return { tail: "", terminal: emitSseEvent(tail.replaceAll("\r\n", "\n").replaceAll("\r", "\n"), onData) };
  }
  return { tail, terminal: false };
}

function emitSseEvent(event: string, onData: (data: string) => boolean): boolean {
  const parts: string[] = [];
  for (const line of event.split("\n")) {
    if (line.startsWith("data:")) parts.push(line.slice(5).replace(/^ /u, ""));
  }
  return parts.length > 0 && onData(parts.join("\n"));
}

function parseChunk(data: string): CompletionChunk {
  try {
    const parsed: unknown = JSON.parse(data);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as CompletionChunk;
  } catch {
    throw new Error("GLM API returned malformed JSON in its response stream");
  }
}

function completionUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/u, "");
  return trimmed.endsWith("/chat/completions") ? trimmed : `${trimmed}/chat/completions`;
}

async function responseTextLimited(response: Response, maxLength: number, secret: string, deadline: ResponseDeadline): Promise<string> {
  const text = await responseTextBounded(response, maxLength, true, deadline);
  return redactSecret(text, secret).slice(0, maxLength).trim();
}

async function responseTextBounded(response: Response, maxBytes: number, truncate: boolean, deadline: ResponseDeadline): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let result = "";
  try {
    while (true) {
      const { done, value } = await deadline.read(reader);
      if (done) {
        result += decoder.decode();
        return result;
      }
      const remaining = maxBytes - totalBytes;
      if (value.byteLength > remaining) {
        if (!truncate) throw new Error(`GLM API response exceeded the ${maxBytes}-byte limit`);
        if (remaining > 0) result += decoder.decode(value.subarray(0, remaining), { stream: true });
        result += decoder.decode();
        cancelReader(reader);
        return result;
      }
      totalBytes += value.byteLength;
      result += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    cancelReader(reader, error);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function cleanApiError(value: string, secret: string): string {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === "object") {
      const object = parsed as Record<string, unknown>;
      const nested = object.error && typeof object.error === "object" ? (object.error as Record<string, unknown>).message : undefined;
      const message = nested ?? object.message ?? object.error;
      if (typeof message === "string") return redactSecret(message, secret).slice(0, 2000);
    }
  } catch {
    // Fall back to a bounded, whitespace-normalized body.
  }
  return redactSecret(value.replace(/\s+/gu, " "), secret).slice(0, 2000);
}

function redactSecret(value: string, secret: string): string {
  return secret ? value.replaceAll(secret, "[REDACTED]") : value;
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function assertWithinLimit(actual: number, limit: number, label: string): void {
  if (actual > limit) throw new Error(`GLM API ${label} exceeded the ${limit}-character/byte safety limit`);
}
