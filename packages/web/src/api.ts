import type {
  AcquireQueuedTurnEditLeaseBody,
  CreateNavigationSectionBody,
  CreateProjectBody,
  CreateThreadBody,
  CreateThreadResponse,
  DeleteQueuedTurnBody,
  DeleteNavigationSectionBody,
  EditMessageBody,
  Environment,
  EnvironmentFilePreviewResponse,
  ForkThreadBody,
  ForkThreadResponse,
  NavigationStateResponse,
  PermissionDecision,
  PickDirectoryResponse,
  PickFilesResponse,
  QueueSnapshotResponse,
  Project,
  ProjectDetailResponse,
  ProjectListResponse,
  ProviderInfo,
  ProviderConnectionsResponse,
  QueuedTurn,
  QueuedTurnEditLeaseResponse,
  ReleaseQueuedTurnEditLeaseBody,
  RevealPathResponse,
  SendMessageBody,
  SendMessageResponse,
  StatusResponse,
  SaveProviderConnectionBody,
  SaveProviderConnectionResponse,
  Thread,
  ThreadDetail,
  ThreadDiffResponse,
  ThreadDiffScope,
  ThreadListResponse,
  ThreadSearchResponse,
  ThreadHistorySearchResponse,
  ThreadTeamContextResponse,
  UpdateQueuedTurnBody,
  UpdateNavigationLayoutBody,
  UpdateNavigationSectionBody,
  UpdateProjectBody,
  UpdateThreadBody,
} from "@ff/shared";
import { API_LIMITS } from "@ff/shared";

export type ProjectDetail = ProjectDetailResponse;

export interface ListPageQuery {
  cursor?: string;
  limit?: number;
}

function pageQuery(page?: ListPageQuery, initial?: Record<string, string>): string {
  const query = new URLSearchParams(initial);
  if (page?.cursor) query.set("cursor", page.cursor);
  if (page?.limit !== undefined) query.set("limit", String(page.limit));
  const serialized = query.toString();
  return serialized ? `?${serialized}` : "";
}

export class ApiError extends Error {
  override readonly name = "ApiError";

  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly body?: unknown,
    readonly path?: string,
  ) {
    super(message);
  }
}

// An HTTP response from the development proxy is not evidence that ff itself
// is reachable. Keep these failures distinct from a confirmed API rejection:
// callers must not treat a proxy 4xx as a deterministic rejection of a write.
export class ApiTransportError extends Error {
  override readonly name = "ApiTransportError";
  readonly code = "invalid_api_response";

  constructor(readonly status: number, readonly path: string) {
    super("Локальный сервис ff недоступен или вернул некорректный ответ. Повторите попытку после восстановления подключения.");
  }
}

export const API_RESPONSE_BYTE_LIMIT = API_LIMITS.responseBodyBytes;

function oversizedResponseError(path: string): ApiError {
  return new ApiError(
    "Ответ локального API превышает безопасный лимит 8 МиБ",
    502,
    "response_too_large",
    { limitBytes: API_RESPONSE_BYTE_LIMIT },
    path,
  );
}

function declaredContentLength(response: Response): number | undefined {
  const raw = response.headers.get("content-length")?.trim();
  if (!raw || !/^\d+$/u.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

async function readBoundedResponseText(response: Response, path: string): Promise<string> {
  const declaredBytes = declaredContentLength(response);
  if (declaredBytes !== undefined && declaredBytes > API_RESPONSE_BYTE_LIMIT) {
    const error = oversizedResponseError(path);
    if (response.body) void response.body.cancel(error).catch(() => undefined);
    throw error;
  }
  const reader = response.body?.getReader();
  if (!reader) return "";

  const decoder = new TextDecoder();
  const parts: string[] = [];
  let receivedBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      receivedBytes += value.byteLength;
      if (receivedBytes > API_RESPONSE_BYTE_LIMIT) {
        const error = oversizedResponseError(path);
        void reader.cancel(error).catch(() => undefined);
        throw error;
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join("");
  } finally {
    reader.releaseLock();
  }
}

export type ApiConnectionEvent = "online" | "offline";
const connectionListeners = new Set<(state: ApiConnectionEvent) => void>();
let latestRequestGeneration = 0;

export function subscribeApiConnection(listener: (state: ApiConnectionEvent) => void): () => void {
  connectionListeners.add(listener);
  return () => connectionListeners.delete(listener);
}

function reportApiConnection(state: ApiConnectionEvent): void {
  for (const listener of connectionListeners) listener(state);
}

export function isApiTimeout(cause: unknown): boolean {
  return cause instanceof DOMException && (cause.name === "TimeoutError" || cause.name === "AbortError");
}

export async function request<T>(method: string, path: string, input?: unknown, timeoutMs = 30_000): Promise<T> {
  const generation = ++latestRequestGeneration;
  const reportCurrentConnection = (state: ApiConnectionEvent): void => {
    if (generation === latestRequestGeneration) reportApiConnection(state);
  };
  try {
    const response = await fetch(path, {
      method,
      headers: input === undefined ? undefined : { "content-type": "application/json" },
      body: input === undefined ? undefined : JSON.stringify(input),
      signal: AbortSignal.timeout(timeoutMs),
    });

    // A successful 204 intentionally has no representation to decode. Delete
    // methods below use `void`, so callers receive a real `undefined` at runtime.
    if (response.status === 204 && response.ok) {
      reportCurrentConnection("online");
      return undefined as T;
    }

    const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (mediaType !== "application/json") {
      const error = new ApiTransportError(response.status, path);
      if (response.body) void response.body.cancel(error).catch(() => undefined);
      throw error;
    }

    const rawBody = await readBoundedResponseText(response, path);
    let result: unknown;
    try {
      result = JSON.parse(rawBody) as unknown;
    } catch {
      throw new ApiTransportError(response.status, path);
    }

    // All represented ff routes return an object/array; errors use { error,
    // code }. Reject HTML, empty bodies, JSON scalars, and proxy error shapes
    // instead of passing them to the UI as typed application data.
    if (result === null || typeof result !== "object") throw new ApiTransportError(response.status, path);
    const record = result as Record<string, unknown>;
    if (!response.ok && (Array.isArray(result) || typeof record.error !== "string")) {
      throw new ApiTransportError(response.status, path);
    }
    reportCurrentConnection("online");
    if (!response.ok) {
      const code = typeof record.code === "string" ? record.code : undefined;
      throw new ApiError(record.error as string, response.status, code, result, path);
    }

    return result as T;
  } catch (cause) {
    // A slow operation/picker or bounded-response rejection is not an outage.
    // The dedicated status read is a health probe, so its timeout does count;
    // like every other result, it cannot overwrite a newer request's state.
    const healthProbe = method === "GET" && path === "/api/status";
    if (!(cause instanceof ApiError) && (!isApiTimeout(cause) || healthProbe)) reportCurrentConnection("offline");
    throw cause;
  }
}

export const api = {
  status: () => request<StatusResponse>("GET", "/api/status"),
  providers: () => request<ProviderInfo[]>("GET", "/api/providers"),
  providerConnections: () => request<ProviderConnectionsResponse>("GET", "/api/provider-connections"),
  saveProviderConnection: (input: SaveProviderConnectionBody) => request<SaveProviderConnectionResponse>("POST", "/api/provider-connections", input, 45_000),
  pickDirectory: () => request<PickDirectoryResponse>("POST", "/api/system/pick-directory", undefined, 125_000),
  pickFiles: (environmentId: string) => request<PickFilesResponse>("POST", "/api/system/pick-files", { environmentId }, 125_000),
  revealPath: (path: string, environmentId?: string) => request<RevealPathResponse>("POST", "/api/system/reveal-path", { path, environmentId }),
  navigation: () => request<NavigationStateResponse>("GET", "/api/navigation"),
  createNavigationSection: (input: CreateNavigationSectionBody) => request<NavigationStateResponse>("POST", "/api/navigation/sections", input),
  updateNavigationSection: (id: string, input: UpdateNavigationSectionBody) => request<NavigationStateResponse>("PATCH", `/api/navigation/sections/${encodeURIComponent(id)}`, input),
  deleteNavigationSection: (id: string, input: DeleteNavigationSectionBody) => request<NavigationStateResponse>("DELETE", `/api/navigation/sections/${encodeURIComponent(id)}`, input),
  updateNavigationLayout: (input: UpdateNavigationLayoutBody) => request<NavigationStateResponse>("PUT", "/api/navigation/layout", input),
  projects: (page?: ListPageQuery) => request<ProjectListResponse>("GET", `/api/projects${pageQuery(page)}`),
  project: (id: string, page?: ListPageQuery) => request<ProjectDetail>("GET", `/api/projects/${encodeURIComponent(id)}${pageQuery(page)}`),
  createProject: (input: CreateProjectBody) => request<{ project: Project }>("POST", "/api/projects", input),
  updateProject: (id: string, input: UpdateProjectBody) =>
    request<Project>("PATCH", `/api/projects/${encodeURIComponent(id)}`, input),
  deleteProject: (id: string) => request<void>("DELETE", `/api/projects/${encodeURIComponent(id)}`),
  environments: (projectId: string) =>
    request<Environment[]>("GET", `/api/environments?projectId=${encodeURIComponent(projectId)}`),
  deleteEnvironment: (id: string) => request<void>("DELETE", `/api/environments/${encodeURIComponent(id)}`),
  previewEnvironmentFile: (environmentId: string, path: string) => request<EnvironmentFilePreviewResponse>(
    "GET",
    `/api/environments/${encodeURIComponent(environmentId)}/file?path=${encodeURIComponent(path)}`,
  ),
  threads: (projectId: string, page?: ListPageQuery) => request<ThreadListResponse>(
    "GET",
    `/api/threads${pageQuery(page, { projectId })}`,
  ),
  searchThreads: (projectId: string, q: string, limit?: number) => request<ThreadSearchResponse>(
    "GET",
    `/api/threads${pageQuery({ limit }, { projectId, q })}`,
  ),
  searchThreadHistory: (projectId: string, q: string, page?: { limit?: number; cursor?: string }) => {
    const query = new URLSearchParams({ projectId, q });
    if (page?.limit !== undefined) query.set("limit", String(page.limit));
    if (page?.cursor) query.set("cursor", page.cursor);
    return request<ThreadHistorySearchResponse>("GET", `/api/thread-history-search?${query.toString()}`);
  },
  thread: (id: string, page?: { before?: number; limit?: number }) => {
    const query = new URLSearchParams();
    if (page?.before !== undefined) query.set("before", String(page.before));
    if (page?.limit !== undefined) query.set("limit", String(page.limit));
    const serialized = query.toString();
    const suffix = serialized ? `?${serialized}` : "";
    return request<ThreadDetail>("GET", `/api/threads/${encodeURIComponent(id)}${suffix}`);
  },
  teamContext: (id: string, limit?: number) => request<ThreadTeamContextResponse>(
    "GET",
    `/api/threads/${encodeURIComponent(id)}/team-context${limit === undefined ? "" : `?limit=${encodeURIComponent(String(limit))}`}`,
  ),
  createThread: (input: CreateThreadBody) => request<CreateThreadResponse>("POST", "/api/threads", input),
  updateThread: (id: string, input: UpdateThreadBody) =>
    request<Thread>("PATCH", `/api/threads/${encodeURIComponent(id)}`, input),
  deleteThread: (id: string) => request<void>("DELETE", `/api/threads/${encodeURIComponent(id)}`),
  forkThread: (id: string, input: ForkThreadBody = {}) =>
    request<ForkThreadResponse>("POST", `/api/threads/${encodeURIComponent(id)}/fork`, input),
  send: (id: string, text: string, files?: string[], clientMessageId?: string) => {
    const input: SendMessageBody = { text, files, clientMessageId };
    return request<SendMessageResponse>("POST", `/api/threads/${encodeURIComponent(id)}/messages`, input, 12_000);
  },
  sendNow: (id: string, text: string, files: string[] | undefined, clientMessageId: string) => {
    const input: SendMessageBody = { text, files, clientMessageId };
    return request<SendMessageResponse>("POST", `/api/threads/${encodeURIComponent(id)}/messages/now`, input, 20_000);
  },
  editMessage: (threadId: string, messageId: string, input: EditMessageBody) => request<SendMessageResponse>(
    "POST",
    `/api/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/edit`,
    input,
    20_000,
  ),
  enqueue: (id: string, text: string, files?: string[], clientMessageId?: string) => {
    const input: SendMessageBody = { text, files, clientMessageId };
    return request<QueuedTurn>("POST", `/api/threads/${encodeURIComponent(id)}/queue`, input, 12_000);
  },
  queuedTurns: (id: string) => request<QueueSnapshotResponse>("GET", `/api/threads/${encodeURIComponent(id)}/queue`),
  updateQueuedTurn: (threadId: string, id: string, input: UpdateQueuedTurnBody) =>
    request<QueuedTurn>("PATCH", `/api/threads/${encodeURIComponent(threadId)}/queue/${encodeURIComponent(id)}`, input),
  acquireQueuedTurnEditLease: (threadId: string, id: string, input: AcquireQueuedTurnEditLeaseBody) =>
    request<QueuedTurnEditLeaseResponse>("POST", `/api/threads/${encodeURIComponent(threadId)}/queue/${encodeURIComponent(id)}/edit-lease`, input, 5_000),
  releaseQueuedTurnEditLease: (threadId: string, id: string, input: ReleaseQueuedTurnEditLeaseBody) =>
    request<QueuedTurn>("DELETE", `/api/threads/${encodeURIComponent(threadId)}/queue/${encodeURIComponent(id)}/edit-lease`, input, 5_000),
  deleteQueuedTurn: (threadId: string, id: string, input: DeleteQueuedTurnBody) =>
    request<QueueSnapshotResponse>("DELETE", `/api/threads/${encodeURIComponent(threadId)}/queue/${encodeURIComponent(id)}`, input),
  cancel: (id: string) => request<{ ok: boolean }>("POST", `/api/threads/${encodeURIComponent(id)}/cancel`),
  permission: (id: string, requestId: string, decision: PermissionDecision) =>
    request<{ ok: boolean }>("POST", `/api/threads/${encodeURIComponent(id)}/permission`, { requestId, decision }),
  diff: (id: string, scope?: ThreadDiffScope) => request<ThreadDiffResponse>(
    "GET",
    `/api/threads/${encodeURIComponent(id)}/diff${scope ? `?scope=${encodeURIComponent(scope)}` : ""}`,
  ),
};
