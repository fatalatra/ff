#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createFfServer } from "@ff/core";
import {
  DEFAULT_PORT,
  type Message,
  type PermissionDecision,
  type SendMessageResponse,
  type ServerEvent,
  type ThreadDetail,
} from "@ff/shared";

const DEFAULT_SERVER_URL = `http://127.0.0.1:${DEFAULT_PORT}`;

const HELP = `ff — local agent IDE

Usage:
  ff serve
  ff status [--json]
  ff provider list [--json]
  ff project list [--limit <n>] [--cursor <opaque>] [--json]
  ff project add <path> [--name <name>] [--json]
  ff thread list [--project <id>] [--limit <n>] [--cursor <opaque>] [--json]
  ff thread new --project <id> [--chief | --parent <id>] [--provider <id>] [--model <id>] [--effort default|none|low|medium|high|xhigh] [--permission ask|accept_edits|auto|read_only] [--worktree] [--request-id <id>] [--timeout <sec>] [prompt]
  ff thread show <id> [--watch] [--limit <n>] [--before <sequence>] [--timeout <sec>] [--json]
  ff thread fork <id> [--title <title>] [--request-id <id>] [--json]
  ff thread rename <id> <title> [--json]
  ff thread archive <id> [--json]
  ff thread unarchive <id> [--json]
  ff thread send <id> [--request-id <id>] [--timeout <sec>] [--json] <prompt>
  ff thread cancel <id>
  ff thread diff <id>
  ff permission <thread-id> <request-id> <allow_once|allow_always|deny_once|deny_always>

Global:
  --server <url>   daemon URL (default: $FF_SERVER_URL or ${DEFAULT_SERVER_URL})
  -h, --help       show help
  --               stop parsing flags (for prompts beginning with "-")
`;

export interface Parsed {
  words: string[];
  flags: Map<string, string | true>;
}

const BOOLEAN_FLAGS = new Set(["json", "watch", "worktree", "chief", "help"]);
const VALUE_FLAGS = new Set([
  "server",
  "timeout",
  "name",
  "project",
  "parent",
  "provider",
  "model",
  "effort",
  "permission",
  "title",
  "request-id",
  "limit",
  "cursor",
  "before",
]);

export function parse(argv: string[]): Parsed {
  const words: string[] = [];
  const flags = new Map<string, string | true>();
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    if (token === "--") {
      words.push(...argv.slice(index + 1));
      break;
    }
    if (token === "-" || !token.startsWith("-")) {
      words.push(token);
      continue;
    }

    let spelling: string;
    let inlineValue: string | undefined;
    if (token === "-h") {
      spelling = "help";
    } else if (token.startsWith("--")) {
      const separator = token.indexOf("=");
      spelling = token.slice(2, separator < 0 ? undefined : separator);
      if (separator >= 0) inlineValue = token.slice(separator + 1);
    } else {
      throw new Error(`Unknown flag ${token}`);
    }

    if (!spelling || (!BOOLEAN_FLAGS.has(spelling) && !VALUE_FLAGS.has(spelling))) {
      throw new Error(`Unknown flag ${token.split("=", 1)[0]}`);
    }
    if (flags.has(spelling)) throw new Error(`Flag --${spelling} may only be specified once`);

    if (BOOLEAN_FLAGS.has(spelling)) {
      if (inlineValue !== undefined) throw new Error(`Flag --${spelling} does not take a value`);
      flags.set(spelling, true);
      continue;
    }

    const value = inlineValue ?? argv[index + 1];
    if (!value || (inlineValue === undefined && value.startsWith("-"))) {
      throw new Error(`Flag --${spelling} needs a value`);
    }
    flags.set(spelling, value);
    if (inlineValue === undefined) index++;
  }
  return { words, flags };
}

function assertAllowedFlags(parsed: Parsed, command: string, commandFlags: readonly string[] = []): void {
  const allowed = new Set(["server", "json", "help", ...commandFlags]);
  for (const name of parsed.flags.keys()) {
    if (!allowed.has(name)) throw new Error(`Flag --${name} is not valid for ${command}`);
  }
}

interface FetchLike {
  (input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

export interface ClientOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

async function boundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("Daemon response is too large");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error("Daemon response is too large");
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(body);
}

export class Client {
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;

  constructor(readonly baseUrl: string, options: ClientOptions = {}) {
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxResponseBytes = options.maxResponseBytes ?? 16 * 1024 * 1024;
  }

  async request<T>(method: string, path: string, input?: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${this.timeoutMs}ms`)), this.timeoutMs);
    timer.unref?.();
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: input === undefined ? undefined : { "content-type": "application/json" },
        body: input === undefined ? undefined : JSON.stringify(input),
        signal: controller.signal,
      });
      const raw = response.status === 204 ? "" : await boundedResponseText(response, this.maxResponseBytes);
      let payload: unknown;
      if (raw) {
        try {
          payload = JSON.parse(raw) as unknown;
        } catch {
          throw new Error(`Daemon returned invalid JSON (${response.status})`);
        }
      }
      if (!response.ok) {
        const message = payload && typeof payload === "object" && "error" in payload ? String(payload.error) : `${response.status} ${response.statusText}`;
        throw new Error(message);
      }
      if (response.status !== 204 && !raw) throw new Error(`Daemon returned an empty response (${response.status})`);
      return payload as T;
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`Request timed out after ${this.timeoutMs}ms`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

function flagText(parsed: Parsed, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function watchTimeoutMs(parsed: Parsed): number {
  const raw = flagText(parsed, "timeout");
  if (raw === undefined) return 6 * 60 * 60 * 1_000;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 86_400) {
    throw new Error("--timeout must be a number of seconds between 0 and 86400");
  }
  return Math.round(seconds * 1_000);
}

function listPageQuery(parsed: Parsed, initial?: Record<string, string>): string {
  const query = new URLSearchParams(initial);
  const rawLimit = flagText(parsed, "limit");
  if (rawLimit !== undefined) {
    const limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new Error("--limit must be an integer between 1 and 200");
    }
    query.set("limit", String(limit));
  }
  const cursor = flagText(parsed, "cursor");
  if (cursor) query.set("cursor", cursor);
  return query.size ? `?${query}` : "";
}

function output(value: unknown, asJson: boolean): void {
  if (asJson) console.log(JSON.stringify(value, null, 2));
  else if (typeof value === "string") console.log(value);
  else console.log(JSON.stringify(value, null, 2));
}

function messageText(detail: ThreadDetail): string {
  const lines = [`${detail.thread.title}  ${detail.thread.status}  ${detail.thread.providerId}/${detail.thread.model}`];
  if (detail.messagePage?.hasMore) {
    lines.push(`[showing latest ${detail.messages.length} messages; older cursor: ${detail.messagePage.nextBeforeSequence}]`);
  }
  for (const message of detail.messages) {
    lines.push(`\n${message.role}>`);
    for (const block of message.blocks) {
      if (block.type === "text") lines.push(block.text);
      if (block.type === "thinking") lines.push(`[thinking] ${block.text}`);
      if (block.type === "tool_call") lines.push(`[tool:${block.status}] ${block.title || block.name}`);
      if (block.type === "error") lines.push(`[error] ${block.message}`);
    }
  }
  if (detail.pendingPermission) lines.push(`\n[permission] ${detail.pendingPermission.requestId} ${detail.pendingPermission.toolCall.title || detail.pendingPermission.toolCall.name}`);
  return lines.join("\n");
}

interface SocketMessageEvent { data: unknown }

interface SocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "error" | "close", listener: () => void): void;
  addEventListener(type: "message", listener: (event: SocketMessageEvent) => void): void;
}

export interface WatchOptions {
  timeoutMs?: number;
  createSocket?: (url: string) => SocketLike;
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
}

export interface AcceptedTurnWatchOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
}

function acceptedTurnDetailPath(threadId: string, message: Message): string {
  const sequence = message.sequence;
  if (!Number.isSafeInteger(sequence) || sequence === undefined || sequence <= 0) {
    throw new Error("Daemon did not return a durable sequence for the accepted message");
  }
  // A terminal assistant message is committed immediately after its accepted
  // user message. Bound the snapshot above that pair so a later turn can never
  // be mistaken for the retried operation. Near MAX_SAFE_INTEGER no later turn
  // can fit, so the newest bounded page is equivalently unambiguous.
  const query = sequence <= Number.MAX_SAFE_INTEGER - 2
    ? `?limit=2&before=${sequence + 2}`
    : "?limit=2";
  return `/api/threads/${encodeURIComponent(threadId)}${query}`;
}

function acceptedTurnAssistant(detail: ThreadDetail, message: Message): Message | undefined {
  const sequence = message.sequence;
  if (!Number.isSafeInteger(sequence) || sequence === undefined || sequence <= 0) {
    throw new Error("Daemon did not return a durable sequence for the accepted message");
  }
  const terminal = detail.messages.find((candidate) => candidate.sequence === sequence + 1);
  if (!terminal) return undefined;
  if (terminal.role !== "assistant") {
    throw new Error(`Accepted message ${message.id} is not followed by an assistant result`);
  }
  return terminal;
}

function writeAcceptedTurnResult(
  message: Message,
  stdout: Pick<NodeJS.WriteStream, "write">,
  stderr: Pick<NodeJS.WriteStream, "write">,
): void {
  const text = message.blocks
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
  if (text) stdout.write(text);
  stdout.write("\n");
  const failures = message.blocks
    .filter((block) => block.type === "error")
    .map((block) => block.message);
  for (const failure of failures) stderr.write(`\n[error] ${failure}\n`);
  if (failures[0]) throw new Error(failures[0]);
}

/**
 * Wait for the terminal assistant message paired with one accepted user
 * message. Unlike the live thread watcher, this deliberately reads a bounded
 * sequence window and therefore cannot attach a replay to a newer turn.
 */
export async function watchAcceptedTurn(
  client: Client,
  threadId: string,
  message: Message,
  options: AcceptedTurnWatchOptions = {},
): Promise<void> {
  if (message.threadId !== threadId || message.role !== "user") {
    throw new Error("Daemon returned an invalid accepted message");
  }
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const timeoutMs = options.timeoutMs ?? 6 * 60 * 60 * 1_000;
  const pollIntervalMs = Math.max(0, options.pollIntervalMs ?? 250);
  const deadline = Date.now() + timeoutMs;
  const path = acceptedTurnDetailPath(threadId, message);

  while (true) {
    const detail = await client.request<ThreadDetail>("GET", path);
    const terminal = acceptedTurnAssistant(detail, message);
    if (terminal) {
      writeAcceptedTurnResult(terminal, stdout, stderr);
      return;
    }
    if (detail.thread.status !== "running" && detail.thread.status !== "waiting_permission") {
      throw new Error(`Accepted message ${message.id} has no terminal assistant result`);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Timed out waiting for the accepted agent turn");
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, Math.min(pollIntervalMs, remaining)));
  }
}

function turnFailure(detail: ThreadDetail): string | undefined {
  if (detail.thread.lastError) return detail.thread.lastError;
  const last = detail.messages.at(-1);
  return last?.blocks.find((block) => block.type === "error")?.message;
}

export async function watchThread(client: Client, id: string, options: WatchOptions = {}): Promise<void> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const completed = (detail: ThreadDetail): boolean => !["running", "waiting_permission"].includes(detail.thread.status);
  const emittedErrors = new Set<string>();
  const reportError = (message: string): void => {
    if (emittedErrors.has(message)) return;
    emittedErrors.add(message);
    stderr.write(`\n[error] ${message}\n`);
  };
  const printCompleted = (detail: ThreadDetail, emittedText = ""): void => {
    const last = detail.messages.at(-1);
    if (last?.role !== "assistant") return;
    const persistedText = last.blocks
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
    let sharedPrefix = 0;
    while (
      sharedPrefix < emittedText.length
      && sharedPrefix < persistedText.length
      && emittedText[sharedPrefix] === persistedText[sharedPrefix]
    ) sharedPrefix++;
    const consumed = persistedText.startsWith(emittedText) ? emittedText.length : sharedPrefix;
    if (consumed < persistedText.length) stdout.write(persistedText.slice(consumed));
    for (const block of last.blocks) {
      if (block.type === "error") reportError(block.message);
    }
    stdout.write("\n");
  };
  const finishCompleted = (detail: ThreadDetail, emittedText = "", fallbackFailure?: string): void => {
    printCompleted(detail, emittedText);
    const failure = turnFailure(detail);
    if (detail.thread.status === "error" || failure || fallbackFailure) {
      throw new Error(failure || fallbackFailure || "Agent turn failed");
    }
  };
  const initial = await client.request<ThreadDetail>("GET", `/api/threads/${encodeURIComponent(id)}`);
  if (completed(initial)) {
    finishCompleted(initial);
    return;
  }
  const wsUrl = client.baseUrl.replace(/^http/, "ws");
  await new Promise<void>((resolvePromise, reject) => {
    let settled = false;
    let gapReconciliationInFlight = false;
    let subscriptionAcknowledged = false;
    let terminalReconciliationInFlight = false;
    let streamedText = "";
    let streamedError: string | undefined;
    let bufferedTextEvents: Array<{ text: string; revision?: number }> = [];
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.close();
      if (error) reject(error);
      else resolvePromise();
    };
    const finishFromDetail = (current: ThreadDetail, fallbackFailure?: string): void => {
      if (settled) return;
      try {
        finishCompleted(current, streamedText, fallbackFailure);
        finish();
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const reconcileTerminalState = (fallbackFailure?: string): void => {
      if (settled || terminalReconciliationInFlight) return;
      terminalReconciliationInFlight = true;
      void client.request<ThreadDetail>("GET", `/api/threads/${encodeURIComponent(id)}`).then((current) => {
        if (settled) return;
        if (!completed(current)) {
          finish(fallbackFailure
            ? new Error(fallbackFailure)
            : new Error("Agent turn ended before its final state was persisted"));
          return;
        }
        finishFromDetail(current, fallbackFailure);
      }).catch((error) => {
        if (settled) return;
        finish(fallbackFailure
          ? new Error(fallbackFailure)
          : error instanceof Error ? error : new Error(String(error)));
      });
    };
    const emitTextDelta = (text: string): void => {
      if (!text) return;
      streamedText += text;
      stdout.write(text);
    };
    const reconcileLiveSnapshot = (current: ThreadDetail): void => {
      const snapshotText = (current.liveBlocks ?? [])
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
      if (snapshotText.startsWith(streamedText)) emitTextDelta(snapshotText.slice(streamedText.length));
      for (const block of current.liveBlocks ?? []) {
        if (block.type === "error") reportError(block.message);
      }

      let legacyCovered = 0;
      if (current.snapshotRevision === undefined && snapshotText) {
        const bufferedText = bufferedTextEvents.map((event) => event.text).join("");
        for (let size = Math.min(snapshotText.length, bufferedText.length); size > 0; size--) {
          if (snapshotText.endsWith(bufferedText.slice(0, size))) {
            legacyCovered = size;
            break;
          }
        }
      }
      for (const event of bufferedTextEvents) {
        if (
          current.snapshotRevision !== undefined
          && event.revision !== undefined
          && event.revision <= current.snapshotRevision
        ) continue;
        const consumed = Math.min(legacyCovered, event.text.length);
        legacyCovered -= consumed;
        emitTextDelta(event.text.slice(consumed));
      }
      bufferedTextEvents = [];
    };
    const socket = options.createSocket
      ? options.createSocket(`${wsUrl}/ws`)
      : new WebSocket(`${wsUrl}/ws`) as unknown as SocketLike;
    const timeout = setTimeout(
      () => finish(new Error("Timed out waiting for the agent turn")),
      options.timeoutMs ?? 6 * 60 * 60 * 1000,
    );
    timeout.unref?.();
    const reconcileSubscriptionGap = (): void => {
      if (settled || terminalReconciliationInFlight) return;
      void client.request<ThreadDetail>("GET", `/api/threads/${encodeURIComponent(id)}`).then((current) => {
        if (settled || terminalReconciliationInFlight) return;
        gapReconciliationInFlight = false;
        if (completed(current)) {
          finishFromDetail(current, streamedError);
          return;
        }
        reconcileLiveSnapshot(current);
      }).catch((error) => {
        if (settled || terminalReconciliationInFlight) return;
        gapReconciliationInFlight = false;
        finish(error instanceof Error ? error : new Error(String(error)));
      });
    };
    socket.addEventListener("open", () => {
      gapReconciliationInFlight = true;
      socket.send(JSON.stringify({ type: "subscribe", threadIds: [id] }));
    });
    socket.addEventListener("error", () => {
      if (settled || terminalReconciliationInFlight) return;
      finish(new Error("WebSocket connection failed"));
    });
    socket.addEventListener("close", () => {
      if (settled || terminalReconciliationInFlight) return;
      terminalReconciliationInFlight = true;
      void client.request<ThreadDetail>("GET", `/api/threads/${encodeURIComponent(id)}`).then((current) => {
        if (settled) return;
        if (!completed(current)) {
          finish(new Error("Live connection closed while the agent was running"));
          return;
        }
        finishFromDetail(current, streamedError);
      }).catch((error) => {
        if (settled) return;
        finish(error instanceof Error ? error : new Error(String(error)));
      });
    });
    socket.addEventListener("message", (raw) => {
      try {
        if (settled) return;
        const parsed: unknown = JSON.parse(String(raw.data));
        if (!parsed || typeof parsed !== "object" || !("type" in parsed)) throw new Error("Malformed live event");
        const event = parsed as ServerEvent;
        if (event.type === "subscribed") {
          if (event.threadIds.length === 1 && event.threadIds[0] === id) {
            if (subscriptionAcknowledged) return;
            subscriptionAcknowledged = true;
            // The snapshot starts after the subscription boundary, so no
            // detailed frame can be lost between the initial GET and watch.
            reconcileSubscriptionGap();
          } else {
            socket.send(JSON.stringify({ type: "subscribe", threadIds: [id] }));
          }
        }
        if (event.type === "thread.event" && event.threadId === id) {
          if (event.event.type === "text_delta") {
            if (gapReconciliationInFlight && !terminalReconciliationInFlight) {
              bufferedTextEvents.push({ text: event.event.text, revision: event.revision });
            } else if (!terminalReconciliationInFlight) {
              emitTextDelta(event.event.text);
            }
          }
          if (event.event.type === "thinking_delta") stderr.write(event.event.text);
          if (event.event.type === "tool_call") stderr.write(`\n→ ${event.event.title || event.event.name}\n`);
          if (event.event.type === "tool_call_update") stderr.write(`← ${event.event.status}\n`);
          if (event.event.type === "permission_request") stderr.write(`\nPermission required: ${event.event.request.requestId}\n`);
          if (event.event.type === "error") {
            streamedError = event.event.message;
            reportError(event.event.message);
          }
        }
        if (event.type === "thread.turn_ended" && event.threadId === id) {
          if (event.error) reportError(event.error);
          reconcileTerminalState(event.error || streamedError);
        }
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const parsed = parse(argv);
  if (parsed.flags.has("help") || parsed.words.length === 0) {
    console.log(HELP);
    return;
  }
  if (parsed.words[0] === "serve") {
    assertAllowedFlags(parsed, "serve", []);
    if (parsed.words.length !== 1) throw new Error("serve does not accept positional arguments");
    const server = createFfServer();
    const address = await server.listen();
    console.log(`ff is running at http://${address.host === "0.0.0.0" ? "127.0.0.1" : address.host}:${address.port}`);
    const shutdown = async (): Promise<void> => {
      await server.close();
      process.exit(0);
    };
    const requestShutdown = (): void => {
      void shutdown().catch((error) => {
        console.error(`ff: shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", requestShutdown);
    process.once("SIGTERM", requestShutdown);
    return;
  }

  const baseUrl = flagText(parsed, "server") || process.env.FF_SERVER_URL || DEFAULT_SERVER_URL;
  const client = new Client(baseUrl.replace(/\/$/, ""));
  const asJson = parsed.flags.has("json");
  const [group, action, ...rest] = parsed.words;

  if (group === "status") {
    assertAllowedFlags(parsed, "status");
    if (action !== undefined) throw new Error("status does not accept positional arguments");
    const status = await client.request<Record<string, unknown>>("GET", "/api/status");
    output(status, asJson);
    return;
  }
  if (group === "provider" && action === "list") {
    assertAllowedFlags(parsed, "provider list");
    if (rest.length) throw new Error("provider list does not accept positional arguments");
    output(await client.request("GET", "/api/providers"), asJson);
    return;
  }
  if (group === "project" && action === "list") {
    assertAllowedFlags(parsed, "project list", ["limit", "cursor"]);
    if (rest.length) throw new Error("project list does not accept positional arguments");
    output(await client.request("GET", `/api/projects${listPageQuery(parsed)}`), asJson);
    return;
  }
  if (group === "project" && action === "add") {
    assertAllowedFlags(parsed, "project add", ["name"]);
    const path = rest[0];
    if (!path || rest.length !== 1) throw new Error("project add requires exactly one path");
    output(await client.request("POST", "/api/projects", { path, name: flagText(parsed, "name") }), asJson);
    return;
  }
  if (group === "thread" && action === "list") {
    assertAllowedFlags(parsed, "thread list", ["project", "limit", "cursor"]);
    if (rest.length) throw new Error("thread list does not accept positional arguments");
    const projectId = flagText(parsed, "project");
    output(await client.request("GET", `/api/threads${listPageQuery(parsed, projectId ? { projectId } : undefined)}`), asJson);
    return;
  }
  if (group === "thread" && action === "new") {
    assertAllowedFlags(parsed, "thread new", [
      "project", "chief", "parent", "provider", "model", "effort", "permission", "worktree", "request-id", "timeout",
    ]);
    const projectId = flagText(parsed, "project");
    if (!projectId) throw new Error("thread new requires --project <id>");
    const parentId = flagText(parsed, "parent");
    if (parentId && parsed.flags.has("chief")) {
      throw new Error("thread new accepts either --chief or --parent, not both");
    }
    const value = await client.request<{ thread: { id: string } }>("POST", "/api/threads", {
      projectId,
      parentId,
      mode: parentId ? "child" : parsed.flags.has("chief") ? "chief" : undefined,
      providerId: flagText(parsed, "provider"),
      model: flagText(parsed, "model"),
      isolate: parsed.flags.has("worktree"),
      permissionMode: flagText(parsed, "permission"),
      reasoningEffort: flagText(parsed, "effort"),
      prompt: rest.join(" ") || undefined,
      clientRequestId: flagText(parsed, "request-id") ?? randomUUID(),
    });
    output(value, asJson);
    if (!asJson && rest.length) await watchThread(client, value.thread.id, { timeoutMs: watchTimeoutMs(parsed) });
    return;
  }
  if (group === "thread" && action === "show") {
    assertAllowedFlags(parsed, "thread show", ["watch", "limit", "before", "timeout"]);
    const id = rest[0];
    if (!id || rest.length !== 1) throw new Error("thread show requires exactly one id");
    const query = new URLSearchParams();
    const limit = flagText(parsed, "limit");
    const before = flagText(parsed, "before");
    if (limit) query.set("limit", limit);
    if (before) query.set("before", before);
    const detail = await client.request<ThreadDetail>(
      "GET",
      `/api/threads/${encodeURIComponent(id)}${query.size ? `?${query}` : ""}`,
    );
    output(asJson ? detail : messageText(detail), asJson);
    if (parsed.flags.has("watch") && ["running", "waiting_permission"].includes(detail.thread.status)) {
      await watchThread(client, id, { timeoutMs: watchTimeoutMs(parsed) });
    }
    return;
  }
  if (group === "thread" && action === "fork") {
    assertAllowedFlags(parsed, "thread fork", ["title", "request-id"]);
    const id = rest[0];
    if (!id || rest.length !== 1) throw new Error("thread fork requires exactly one id");
    output(await client.request("POST", `/api/threads/${encodeURIComponent(id)}/fork`, {
      title: flagText(parsed, "title"),
      clientRequestId: flagText(parsed, "request-id") ?? randomUUID(),
    }), asJson);
    return;
  }
  if (group === "thread" && action === "rename") {
    assertAllowedFlags(parsed, "thread rename");
    const id = rest.shift();
    const title = rest.join(" ").trim();
    if (!id || !title) throw new Error("thread rename requires <id> <title>");
    output(await client.request("PATCH", `/api/threads/${encodeURIComponent(id)}`, { title }), asJson);
    return;
  }
  if (group === "thread" && (action === "archive" || action === "unarchive")) {
    assertAllowedFlags(parsed, `thread ${action}`);
    const id = rest[0];
    if (!id || rest.length !== 1) throw new Error(`thread ${action} requires exactly one id`);
    output(await client.request(
      "PATCH",
      `/api/threads/${encodeURIComponent(id)}`,
      { archived: action === "archive" },
    ), asJson);
    return;
  }
  if (group === "thread" && action === "send") {
    assertAllowedFlags(parsed, "thread send", ["request-id", "timeout"]);
    const id = rest.shift();
    if (!id || rest.length === 0) throw new Error("thread send requires <id> <prompt>");
    const result = await client.request<SendMessageResponse>(
      "POST",
      `/api/threads/${encodeURIComponent(id)}/messages`,
      { text: rest.join(" "), clientMessageId: flagText(parsed, "request-id") ?? randomUUID() },
    );
    output(result, asJson);
    if (!asJson) {
      const timeoutMs = watchTimeoutMs(parsed);
      if (result.started) await watchThread(client, id, { timeoutMs });
      else await watchAcceptedTurn(client, id, result.message, { timeoutMs });
    }
    return;
  }
  if (group === "thread" && action === "cancel") {
    assertAllowedFlags(parsed, "thread cancel");
    const id = rest[0];
    if (!id || rest.length !== 1) throw new Error("thread cancel requires exactly one id");
    output(await client.request("POST", `/api/threads/${encodeURIComponent(id)}/cancel`), asJson);
    return;
  }
  if (group === "thread" && action === "diff") {
    assertAllowedFlags(parsed, "thread diff");
    const id = rest[0];
    if (!id || rest.length !== 1) throw new Error("thread diff requires exactly one id");
    const value = await client.request<{ diff: string }>("GET", `/api/threads/${encodeURIComponent(id)}/diff`);
    output(asJson ? value : value.diff, asJson);
    return;
  }
  if (group === "permission") {
    assertAllowedFlags(parsed, "permission");
    const [threadId, requestId, decision] = [action, ...rest];
    const allowed: PermissionDecision[] = ["allow_once", "allow_always", "deny_once", "deny_always"];
    if (rest.length !== 2 || !threadId || !requestId || !allowed.includes(decision as PermissionDecision)) {
      throw new Error("permission requires <thread-id> <request-id> <allow_once|allow_always|deny_once|deny_always>");
    }
    output(await client.request("POST", `/api/threads/${encodeURIComponent(threadId)}/permission`, { requestId, decision }), asJson);
    return;
  }

  throw new Error(`Unknown command.\n\n${HELP}`);
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
export async function runCli(
  argv: string[] = process.argv.slice(2),
  reportError: (message: string) => void = (message) => console.error(message),
): Promise<number> {
  try {
    await main(argv);
    return 0;
  } catch (error) {
    reportError(`ff: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (import.meta.url === entry) {
  void runCli().then((exitCode) => { process.exitCode = exitCode; });
}
