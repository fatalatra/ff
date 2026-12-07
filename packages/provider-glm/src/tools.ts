import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import {
  access,
  lstat,
  opendir,
  realpath,
} from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";

import {
  API_LIMITS,
  observeProcessInventory,
  posixProcessGroupPolicy,
  windowsEscalatedTreeCleanupVerified,
  windowsTreeSignalPolicy,
} from "@ff/shared";
import { securePatchUtf8, secureReadUtf8, secureWriteUtf8 } from "./secure-files.js";

export type ToolPermissionClass = "read" | "edit" | "shell" | "delegate";

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolExecutionResult {
  ok: boolean;
  output: string;
  locations?: string[];
}

const MAX_TOOL_OUTPUT = 64_000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_WRITE_BYTES = 5 * 1024 * 1024;
const SHELL_OWNER_TOKEN_ENV = "FF_GLM_SHELL_OWNER_TOKEN";
const PROCESS_SCAN_TIMEOUT_MS = 2_000;
const PROCESS_TERMINATION_GRACE_MS = 1_000;
const execFileAsync = promisify(execFile);
const AMBIENT_SECRET_NAME =
  /(?:^|_)(?:API_?KEY|ACCESS_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_?KEY|CLIENT_?SECRET|PAT|JWT|COOKIE)(?:$|_)/iu;

export type ReadToolSecurityCheckpoint =
  | "list_files:resolved"
  | "list_files:directory_entry"
  | "list_files:before_return"
  | "search_text:resolved"
  | "search_text:before_return";

export interface ReadToolSecurityCheckpointContext {
  targetPath: string;
}

type ReadToolSecurityHook = (
  checkpoint: ReadToolSecurityCheckpoint,
  context: ReadToolSecurityCheckpointContext,
) => void | Promise<void>;

let readToolSecurityHook: ReadToolSecurityHook | undefined;

/** Deterministic race/scan seam used only by adversarial tests. */
export function setReadToolSecurityHookForTests(hook: ReadToolSecurityHook): () => void {
  const previous = readToolSecurityHook;
  readToolSecurityHook = hook;
  return () => {
    if (readToolSecurityHook === hook) readToolSecurityHook = previous;
  };
}

/**
 * The shell process tree could not be proven closed. Callers must treat this
 * as an ownership failure rather than an ordinary tool error: continuing to
 * mutate the checkout could race a command that is still alive.
 */
export class ShellProcessOwnershipError extends Error {
  readonly code = "GLM_SHELL_PROCESS_OWNERSHIP_LOST";

  constructor(detail: string) {
    super(
      `[GLM_SHELL_PROCESS_OWNERSHIP_LOST] GLM shell process cleanup could not be verified: ${detail}. ` +
      "This workspace is blocked for GLM tools until ff restarts.",
    );
    this.name = "ShellProcessOwnershipError";
  }
}

/**
 * Portable containment boundary for `run_shell`:
 *
 * - every member that remains in the launcher's original POSIX process group
 *   is found without relying on its environment marker;
 * - a descendant that starts a new group/session remains attributable while it
 *   keeps FF_GLM_SHELL_OWNER_TOKEN.
 *
 * A deliberately hostile descendant can defeat both portable signals by
 * calling setsid(2), deleting the marker, and outliving/reparenting away from
 * its launcher. Node exposes no cross-platform descendant handle that remains
 * valid across that transition. Strict containment of such code requires a
 * native supervisor (for example a delegated Linux cgroup/pidfd strategy or a
 * macOS process-management helper). Inventory denial or an ambiguous reused
 * group leader does fail closed with ShellProcessOwnershipError. A group signal
 * is allowed only while the root remains alive across read-only inventory;
 * after root exit markerless members fail closed instead of risking reuse.
 * Windows keeps trusted normal command exit working, but cancellation/timeout
 * requires successful taskkill /T (or /T /F escalation); strict post-exit
 * descendant proof needs a native Job Object supervisor.
 */

const workspaceOwnershipFailures = new Map<string, ShellProcessOwnershipError>();

function toolEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!AMBIENT_SECRET_NAME.test(name)) environment[name] = value;
  }
  return environment;
}

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a UTF-8 text file in the workspace. Returns numbered lines. Use start_line and line_count for large files.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative or in-workspace absolute file path." },
          start_line: { type: "integer", minimum: 1, description: "First line to return (1-based)." },
          line_count: { type: "integer", minimum: 1, maximum: 2000, description: "Maximum lines to return." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files and directories below a workspace path without following symlinks.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace path; defaults to '.'." },
          depth: { type: "integer", minimum: 1, maximum: 8, description: "Recursion depth; defaults to 2." },
          limit: { type: "integer", minimum: 1, maximum: 2000, description: "Maximum entries; defaults to 500." },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_text",
      description: "Search workspace file contents with ripgrep. Returns file, line number, and matching text.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Regular expression understood by ripgrep." },
          path: { type: "string", description: "Workspace path to search; defaults to '.'." },
          glob: { type: "string", description: "Optional ripgrep glob, for example '*.ts'." },
          max_results: { type: "integer", minimum: 1, maximum: 1000, description: "Maximum matching lines; defaults to 200." },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or completely replace a UTF-8 file in the workspace. Parent directories are created.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative or in-workspace absolute file path." },
          content: { type: "string", description: "Complete new file contents." },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "apply_patch",
      description:
        "Apply a precise edit to one text file by replacing old_text with new_text. By default old_text must occur exactly once; set replace_all only when every occurrence should change.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative or in-workspace absolute file path." },
          old_text: { type: "string", description: "Exact existing text to replace; must not be empty." },
          new_text: { type: "string", description: "Replacement text." },
          replace_all: { type: "boolean", description: "Replace every occurrence instead of requiring one." },
        },
        required: ["path", "old_text", "new_text"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_shell",
      description:
        "Run a shell command in the workspace. Use for builds, tests, git inspection, and operations not covered by file tools.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to execute." },
          timeout_ms: { type: "integer", minimum: 100, maximum: 300000, description: "Timeout; defaults to 120000 ms." },
        },
        required: ["command"],
        additionalProperties: false,
      },
    },
  },
];

/**
 * Tools backed by core's child-agent host. They are deliberately kept out of
 * TOOL_DEFINITIONS so child sessions (and roots without a host) cannot see or
 * invoke orchestration capabilities.
 */
export const CHILD_AGENT_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "spawn_child_agent",
      description:
        "Create and start a real child-agent thread for one bounded, independently verifiable subtask. By default the child shares this workspace, is read-only, and inherits this provider and model. Set isolate=true only when a separate git worktree is needed; use elevated permission modes only for trusted tasks.",
      parameters: {
        type: "object",
        properties: {
          task: {
            type: "string",
            maxLength: 32_000,
            description: "Complete, self-contained assignment for the child agent.",
          },
          title: { type: "string", maxLength: API_LIMITS.threadTitleChars, description: "Short title shown for the child thread." },
          provider_id: {
            type: "string",
            maxLength: 128,
            description: "Optional provider override; use acp-grok for Grok Build, or omit to inherit the parent provider.",
          },
          model: {
            type: "string",
            maxLength: 256,
            description: "Optional model override. Prefer omitting it to use the selected provider's default model.",
          },
          permission_mode: {
            type: "string",
            enum: ["read_only", "ask", "accept_edits", "auto"],
            description: "Child permissions; defaults to read_only. auto pre-approves edits and shell commands and is only appropriate for an explicitly trusted assignment.",
          },
          isolate: {
            type: "boolean",
            description: "Create a separate git worktree. Defaults to false, so the child shares the parent workspace.",
          },
        },
        required: ["task"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_child_agents",
      description: "List this thread's real direct child agents, including lifecycle status and any available result.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "wait_for_child_agents",
      description:
        "Wait for the selected direct children's currently active turns, then report readiness. Queued or failed follow-ups are not completed results and are returned explicitly without an older answer; resolve them before synthesizing success. Omit thread_ids to inspect all direct children.",
      parameters: {
        type: "object",
        properties: {
          thread_ids: {
            type: "array",
            items: { type: "string", maxLength: 128 },
            maxItems: 12,
            description: "Optional child thread IDs to wait for; omit to wait for all direct children.",
          },
        },
        additionalProperties: false,
      },
    },
  },
];

export function toolDefinitions(includeChildAgents: boolean): ToolDefinition[] {
  return includeChildAgents ? [...TOOL_DEFINITIONS, ...CHILD_AGENT_TOOL_DEFINITIONS] : TOOL_DEFINITIONS;
}

const TOOL_CLASSES: Record<string, ToolPermissionClass> = {
  read_file: "read",
  list_files: "read",
  search_text: "read",
  write_file: "edit",
  apply_patch: "edit",
  run_shell: "shell",
  spawn_child_agent: "delegate",
  list_child_agents: "read",
  wait_for_child_agents: "read",
};

export function toolPermissionClass(name: string): ToolPermissionClass | undefined {
  return TOOL_CLASSES[name];
}

export function toolTitle(name: string, input: unknown): string {
  const args = asRecord(input);
  switch (name) {
    case "read_file":
      return `Read ${displayArg(args.path)}`;
    case "list_files":
      return `List ${displayArg(args.path ?? ".")}`;
    case "search_text":
      return `Search for ${displayArg(args.query)}`;
    case "write_file":
      return `Write ${displayArg(args.path)}`;
    case "apply_patch":
      return `Patch ${displayArg(args.path)}`;
    case "run_shell":
      return `Run ${displayArg(args.command, 100)}`;
    case "spawn_child_agent":
      return `Spawn child: ${displayArg(args.title ?? args.task, 100)}`;
    case "list_child_agents":
      return "List child agents";
    case "wait_for_child_agents":
      return "Wait for child agents";
    default:
      return `Use ${name}`;
  }
}

export function toolLocations(name: string, input: unknown, cwd: string): string[] | undefined {
  if (!["read_file", "list_files", "search_text", "write_file", "apply_patch"].includes(name)) {
    return undefined;
  }
  const value = asRecord(input).path;
  if (typeof value !== "string" || value.length === 0) return name === "list_files" || name === "search_text" ? [cwd] : undefined;
  return [path.resolve(cwd, value)];
}

export async function executeTool(
  name: string,
  input: unknown,
  cwd: string,
  signal: AbortSignal,
): Promise<ToolExecutionResult> {
  if (signal.aborted) throw abortError();
  const workspaceKey = await ownershipWorkspaceKey(cwd);
  const ownershipFailure = workspaceOwnershipFailures.get(workspaceKey);
  if (ownershipFailure) throw ownershipFailure;
  const args = asRecord(input);
  try {
    switch (name) {
      case "read_file":
        return await readFileTool(args, cwd);
      case "list_files":
        return await listFilesTool(args, cwd, signal);
      case "search_text":
        return await searchTextTool(args, cwd, signal);
      case "write_file":
        return await writeFileTool(args, cwd);
      case "apply_patch":
        return await applyPatchTool(args, cwd);
      case "run_shell":
        return await runShellTool(args, cwd, signal);
      default:
        return { ok: false, output: `Unknown tool: ${name}` };
    }
  } catch (error) {
    if (isAbortError(error) || error instanceof ShellProcessOwnershipError) throw error;
    return { ok: false, output: formatError(error) };
  }
}

async function readFileTool(args: Record<string, unknown>, cwd: string): Promise<ToolExecutionResult> {
  const inputPath = requiredString(args, "path");
  const startLine = integerArg(args, "start_line", 1, 1, Number.MAX_SAFE_INTEGER);
  const lineCount = integerArg(args, "line_count", 400, 1, 2000);
  const { filePath, text } = await secureReadUtf8(cwd, inputPath, MAX_FILE_BYTES);
  const lines = text.split(/\r?\n/u);
  const selected = lines.slice(startLine - 1, startLine - 1 + lineCount);
  const width = String(Math.min(lines.length, startLine + selected.length)).length;
  const numbered = selected.map((line, index) => `${String(startLine + index).padStart(width)} | ${line}`).join("\n");
  const suffix = startLine - 1 + selected.length < lines.length ? `\n… ${lines.length - (startLine - 1 + selected.length)} more lines` : "";
  return { ok: true, output: truncate(numbered + suffix), locations: [filePath] };
}

async function listFilesTool(
  args: Record<string, unknown>,
  cwd: string,
  signal: AbortSignal,
): Promise<ToolExecutionResult> {
  const inputPath = optionalString(args, "path") ?? ".";
  const root = await resolveWorkspacePath(cwd, inputPath, false);
  const depth = integerArg(args, "depth", 2, 1, 8);
  const limit = integerArg(args, "limit", 500, 1, 2000);
  const rootSnapshot = await captureStableReadPath(cwd, root, "directory", inputPath);
  await readToolCheckpoint("list_files:resolved", root);
  await validateStableReadPath(rootSnapshot);

  const entries: string[] = [];
  const scannedDirectories: StableReadPath[] = [];
  let limited = false;
  const walk = async function* (
    directory: string,
    remainingDepth: number,
    knownSnapshot?: StableReadPath,
  ): AsyncGenerator<string> {
    if (signal.aborted) throw abortError();
    const directorySnapshot = knownSnapshot
      ?? await captureStableReadPathWithin(rootSnapshot.workspace, directory, "directory", directory);
    scannedDirectories.push(directorySnapshot);
    await validateStableReadPath(directorySnapshot);
    const handle = await opendir(directory);
    try {
      while (true) {
        if (signal.aborted) throw abortError();
        const child = await handle.read();
        if (!child) break;
        const absolute = path.join(directory, child.name);
        await readToolCheckpoint("list_files:directory_entry", absolute);
        if (child.name === ".git") continue;
        const relative = path.relative(root, absolute) || ".";
        if (child.isSymbolicLink()) {
          yield `${relative}@`;
        } else if (child.isDirectory()) {
          yield `${relative}/`;
          if (remainingDepth > 1) yield* walk(absolute, remainingDepth - 1);
        } else {
          yield relative;
        }
      }
    } finally {
      await handle.close().catch((error: unknown) => {
        if (!errorHasCode(error, "ERR_DIR_CLOSED")) throw error;
      });
    }
    await validateStableReadPath(directorySnapshot);
  };

  for await (const entry of walk(root, depth, rootSnapshot)) {
    if (entries.length >= limit) {
      limited = true;
      break;
    }
    entries.push(entry);
  }
  await readToolCheckpoint("list_files:before_return", root);
  for (const directory of scannedDirectories) await validateStableReadPath(directory);
  return {
    ok: true,
    output: truncate(entries.join("\n") + (limited ? `\n… stopped after ${limit} entries` : "")),
    locations: [root],
  };
}

async function searchTextTool(
  args: Record<string, unknown>,
  cwd: string,
  signal: AbortSignal,
): Promise<ToolExecutionResult> {
  const query = requiredString(args, "query", 20_000);
  const inputPath = optionalString(args, "path") ?? ".";
  const searchPath = await resolveWorkspacePath(cwd, inputPath, false);
  const searchSnapshot = await captureStableReadPath(cwd, searchPath, "file_or_directory", inputPath);
  await readToolCheckpoint("search_text:resolved", searchPath);
  await validateStableReadPath(searchSnapshot);
  const maxResults = integerArg(args, "max_results", 200, 1, 1000);
  const glob = optionalString(args, "glob", 2000);
  const commandArgs = ["--line-number", "--color", "never", "--hidden", "--glob", "!.git/**"];
  if (glob) commandArgs.push("--glob", glob);
  commandArgs.push("--", query, searchPath);
  const result = await spawnProcess("rg", commandArgs, cwd, signal, 120_000, false, maxResults);
  await readToolCheckpoint("search_text:before_return", searchPath);
  await validateStableReadPath(searchSnapshot);
  if (result.code === 1 && result.output.length === 0) {
    return { ok: true, output: "No matches found.", locations: [searchPath] };
  }
  if (result.code !== 0) {
    return { ok: false, output: truncate(result.output || `ripgrep exited with code ${result.code}`), locations: [searchPath] };
  }
  const matchingLines = result.output.split(/\r?\n/u).filter(Boolean).slice(0, maxResults);
  return { ok: true, output: truncate(matchingLines.join("\n")), locations: [searchPath] };
}

async function writeFileTool(args: Record<string, unknown>, cwd: string): Promise<ToolExecutionResult> {
  const inputPath = requiredString(args, "path");
  const content = requiredString(args, "content", MAX_WRITE_BYTES, true);
  if (Buffer.byteLength(content) > MAX_WRITE_BYTES) throw new Error(`Content exceeds ${MAX_WRITE_BYTES} bytes`);
  const filePath = await secureWriteUtf8(cwd, inputPath, content);
  return { ok: true, output: `Wrote ${Buffer.byteLength(content)} bytes to ${path.relative(cwd, filePath)}`, locations: [filePath] };
}

async function applyPatchTool(args: Record<string, unknown>, cwd: string): Promise<ToolExecutionResult> {
  const inputPath = requiredString(args, "path");
  const oldText = requiredString(args, "old_text", MAX_WRITE_BYTES);
  const newText = requiredString(args, "new_text", MAX_WRITE_BYTES, true);
  const replaceAll = booleanArg(args, "replace_all", false);
  if (oldText.length === 0) throw new Error("old_text must not be empty");
  let count = 0;
  const { filePath } = await securePatchUtf8(cwd, inputPath, MAX_WRITE_BYTES, (original) => {
    count = countOccurrences(original, oldText);
    if (count === 0) throw new Error("old_text was not found; read the file again and use an exact match");
    if (!replaceAll && count !== 1) {
      throw new Error(`old_text occurs ${count} times; provide more context or set replace_all=true`);
    }
    return replaceAll ? original.split(oldText).join(newText) : original.replace(oldText, newText);
  });
  return {
    ok: true,
    output: `Replaced ${replaceAll ? count : 1} occurrence${replaceAll ? (count === 1 ? "" : "s") : ""} in ${path.relative(cwd, filePath)}`,
    locations: [filePath],
  };
}

async function runShellTool(
  args: Record<string, unknown>,
  cwd: string,
  signal: AbortSignal,
): Promise<ToolExecutionResult> {
  const command = requiredString(args, "command", 50_000);
  const timeout = integerArg(args, "timeout_ms", 120_000, 100, 300_000);
  let result: ProcessResult;
  try {
    result = await spawnProcess(command, [], cwd, signal, timeout, true);
  } catch (error) {
    if (error instanceof ShellProcessOwnershipError) {
      workspaceOwnershipFailures.set(await ownershipWorkspaceKey(cwd), error);
    }
    throw error;
  }
  const output = result.output || `(command produced no output)`;
  return {
    ok: result.code === 0,
    output: truncate(result.code === 0 || result.code === null ? output : `${output}\nCommand exited with code ${result.code}`),
  };
}

async function ownershipWorkspaceKey(cwd: string): Promise<string> {
  try {
    return await realpath(cwd);
  } catch {
    return path.resolve(cwd);
  }
}

async function resolveWorkspacePath(cwd: string, candidate: string, allowMissing: boolean): Promise<string> {
  if (candidate.includes("\0")) throw new Error("Path contains a NUL byte");
  const workspace = await realpath(cwd);
  const resolved = path.resolve(workspace, candidate);
  ensureWithin(workspace, resolved);

  try {
    const actual = await realpath(resolved);
    ensureWithin(workspace, actual);
    return actual;
  } catch (error) {
    if (!allowMissing || !isMissing(error)) throw error;
  }

  let ancestor = path.dirname(resolved);
  while (true) {
    try {
      await access(ancestor, fsConstants.F_OK);
      const actualAncestor = await realpath(ancestor);
      ensureWithin(workspace, actualAncestor);
      return path.join(actualAncestor, path.relative(ancestor, resolved));
    } catch (error) {
      if (!isMissing(error)) throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw new Error(`Cannot resolve parent of ${candidate}`);
      ancestor = parent;
    }
  }
}

type StableReadPathKind = "directory" | "file_or_directory";

// Node does not expose opendirat/openat handles for path-relative traversal.
// These snapshots therefore bracket read-only pathname operations and keep all
// output private until canonical path, type, version, and identity are checked
// again. Observable swaps fail closed; removing the final syscall-sized race
// against a hostile same-user process still requires a native helper/sandbox.
interface StableReadPath {
  workspace: string;
  targetPath: string;
  identity: Stats;
  kind: "directory" | "file";
}

async function captureStableReadPath(
  cwd: string,
  targetPath: string,
  expectedKind: StableReadPathKind,
  displayPath: string,
): Promise<StableReadPath> {
  const workspace = await realpath(cwd);
  return captureStableReadPathWithin(workspace, targetPath, expectedKind, displayPath);
}

async function captureStableReadPathWithin(
  workspace: string,
  targetPath: string,
  expectedKind: StableReadPathKind,
  displayPath: string,
): Promise<StableReadPath> {
  ensureWithin(workspace, targetPath);
  const actualPath = await realpath(targetPath);
  ensureWithin(workspace, actualPath);
  if (!sameCanonicalReadPath(actualPath, targetPath)) {
    throw new Error(`Symbolic links are not allowed for read-tool roots: ${displayPath}`);
  }
  const identity = await lstat(targetPath);
  if (identity.isSymbolicLink()) {
    throw new Error(`Symbolic links are not allowed for read-tool roots: ${displayPath}`);
  }
  const kind = identity.isDirectory() ? "directory" : identity.isFile() ? "file" : undefined;
  if (!kind || (expectedKind === "directory" && kind !== "directory")) {
    throw new Error(expectedKind === "directory"
      ? `${displayPath} is not a directory`
      : `${displayPath} is not a regular file or directory`);
  }
  return { workspace, targetPath, identity, kind };
}

async function validateStableReadPath(snapshot: StableReadPath): Promise<void> {
  const actualPath = await realpath(snapshot.targetPath);
  ensureWithin(snapshot.workspace, actualPath);
  if (!sameCanonicalReadPath(actualPath, snapshot.targetPath)) {
    throw new Error("Read-tool path changed while the operation was in progress");
  }
  const current = await lstat(snapshot.targetPath);
  const currentKind = current.isDirectory() ? "directory" : current.isFile() ? "file" : undefined;
  if (current.isSymbolicLink() || currentKind !== snapshot.kind) {
    throw new Error("Read-tool path type changed while the operation was in progress");
  }
  if (!sameReadPathIdentity(snapshot.identity, current)) {
    throw new Error("Read-tool path identity changed while the operation was in progress");
  }
  if (
    snapshot.identity.size !== current.size
    || snapshot.identity.mtimeMs !== current.mtimeMs
    || snapshot.identity.ctimeMs !== current.ctimeMs
  ) {
    throw new Error("Read-tool path changed while the operation was in progress");
  }
}

function sameReadPathIdentity(left: Stats, right: Stats): boolean {
  if (left.dev !== 0 || left.ino !== 0 || right.dev !== 0 || right.ino !== 0) {
    return left.dev === right.dev && left.ino === right.ino;
  }
  return left.birthtimeMs === right.birthtimeMs && left.mode === right.mode;
}

function sameCanonicalReadPath(left: string, right: string): boolean {
  const normalizedLeft = path.normalize(left);
  const normalizedRight = path.normalize(right);
  if (process.platform === "win32" || process.platform === "darwin") {
    return normalizedLeft.toLocaleLowerCase("en-US") === normalizedRight.toLocaleLowerCase("en-US");
  }
  return normalizedLeft === normalizedRight;
}

async function readToolCheckpoint(
  checkpoint: ReadToolSecurityCheckpoint,
  targetPath: string,
): Promise<void> {
  if (!readToolSecurityHook) return;
  await readToolSecurityHook(checkpoint, { targetPath });
}

function ensureWithin(workspace: string, candidate: string): void {
  const relative = path.relative(workspace, candidate);
  if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) return;
  throw new Error(`Path escapes the workspace: ${candidate}`);
}

interface ProcessResult {
  code: number | null;
  output: string;
}

function spawnProcess(
  command: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
  timeoutMs: number,
  shell = false,
  stopAfterOutputLines?: number,
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    // Only arbitrary shell commands need process-group containment. `rg` is a
    // fixed, trusted, read-only executable and is supervised as a direct child;
    // requiring `/bin/ps` for it would make search unavailable in sandboxes.
    const detached = shell && process.platform !== "win32";
    const ownedProcessToken = randomUUID();
    const child = spawn(command, args, {
      cwd,
      env: shell
        ? { ...toolEnvironment(), [SHELL_OWNER_TOKEN_ENV]: ownedProcessToken }
        : toolEnvironment(),
      detached,
      shell,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    let outputTruncated = false;
    let settled = false;
    let exited = false;
    let closedCode: number | null = null;
    let settleClosed!: () => void;
    const closedPromise = new Promise<void>((resolveClosed) => {
      settleClosed = resolveClosed;
    });
    let completedOutputLines = 0;
    const append = (text: string, countTowardLineLimit: boolean): void => {
      if (termination === "line_limit") return;
      if (output.length >= MAX_TOOL_OUTPUT * 2) {
        outputTruncated = true;
        return;
      }
      if (stopAfterOutputLines !== undefined && countTowardLineLimit) {
        const remainingLines = stopAfterOutputLines - completedOutputLines;
        let newline = -1;
        for (let index = 0; index < remainingLines; index++) {
          newline = text.indexOf("\n", newline + 1);
          if (newline === -1) break;
        }
        if (newline !== -1) {
          text = text.slice(0, newline + 1);
          completedOutputLines = stopAfterOutputLines;
          output += text;
          termination = "line_limit";
          complete();
          return;
        }
        completedOutputLines += (text.match(/\n/gu) ?? []).length;
      }
      output += text;
    };
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    child.stdout.on("data", (chunk: Buffer | string) => {
      append(typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk), true);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      append(typeof chunk === "string" ? chunk : stderrDecoder.write(chunk), false);
    });
    child.stdout.on("end", () => append(stdoutDecoder.end(), true));
    child.stderr.on("end", () => append(stderrDecoder.end(), false));
    let termination: "abort" | "timeout" | "line_limit" | undefined;
    let spawnError: Error | undefined;
    let cleanupPromise: Promise<void> | undefined;
    let timer: NodeJS.Timeout | undefined;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      fn();
    };
    const cleanup = (): Promise<void> => {
      cleanupPromise ??= shell
        ? terminateOwnedProcessTree(
            child,
            ownedProcessToken,
            () => exited,
            closedPromise,
            PROCESS_TERMINATION_GRACE_MS,
          )
        : terminateTrustedDirectProcess(
            child,
            () => exited,
            closedPromise,
            PROCESS_TERMINATION_GRACE_MS,
          );
      return cleanupPromise;
    };
    const complete = (): void => {
      void (async () => {
        await cleanup();
        if (spawnError) {
          finish(() => reject(spawnError!));
          return;
        }
        if (termination === "abort") {
          finish(() => reject(abortError()));
          return;
        }
        if (termination === "line_limit") {
          finish(() => resolve({ code: 0, output }));
          return;
        }
        const truncationSuffix = outputTruncated ? "\n… output truncated" : "";
        if (termination === "timeout") {
          finish(() => resolve({
            code: null,
            output: `${output}${truncationSuffix}\nCommand timed out after ${timeoutMs} ms`,
          }));
          return;
        }
        finish(() => resolve({ code: closedCode, output: output + truncationSuffix }));
      })().catch((error: unknown) => finish(() => reject(error)));
    };
    const onAbort = (): void => {
      if (termination) return;
      termination = "abort";
      if (timer) clearTimeout(timer);
      complete();
    };
    timer = setTimeout(() => {
      if (termination) return;
      termination = "timeout";
      complete();
    }, timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    child.once("error", (error) => {
      spawnError = error;
      // A failed spawn has no process group to reap and may not emit close on
      // every supported Node/platform combination.
      if (!child.pid) finish(() => reject(error));
      else complete();
    });
    child.once("exit", () => {
      exited = true;
    });
    child.once("close", (code) => {
      exited = true;
      closedCode = code;
      settleClosed();
      complete();
    });
    // AbortSignal does not replay an abort that happened between the initial
    // check and listener registration.
    if (signal.aborted) onAbort();
  });
}

async function terminateTrustedDirectProcess(
  child: ChildProcess,
  isExited: () => boolean,
  closed: Promise<void>,
  graceMs: number,
): Promise<void> {
  if (isExited() && await settlesWithin(closed, graceMs)) return;
  child.kill("SIGTERM");
  if (await settlesWithin(closed, graceMs)) return;
  child.kill("SIGKILL");
  if (await settlesWithin(closed, graceMs)) return;
  throw new Error(`Trusted tool process did not close within ${graceMs}ms after SIGKILL`);
}

async function terminateOwnedProcessTree(
  child: ChildProcess,
  ownedProcessToken: string,
  isExited: () => boolean,
  closed: Promise<void>,
  graceMs: number,
): Promise<void> {
  const termInventoryVerified = await signalOwnedProcessTree(
    child,
    ownedProcessToken,
    isExited,
    "SIGTERM",
    true,
  );
  const [closedAfterTerm, descendantsGoneAfterTerm] = await Promise.all([
    settlesWithin(closed, graceMs),
    waitForOwnedProcessesToExit(child.pid, ownedProcessToken, graceMs),
  ]);
  if (closedAfterTerm && descendantsGoneAfterTerm && termInventoryVerified) return;

  const killInventoryVerified = await signalOwnedProcessTree(
    child,
    ownedProcessToken,
    isExited,
    "SIGKILL",
    termInventoryVerified,
  );
  const [closedAfterKill, descendantsGoneAfterKill] = await Promise.all([
    settlesWithin(closed, graceMs),
    waitForOwnedProcessesToExit(child.pid, ownedProcessToken, graceMs),
  ]);
  const finalInventoryVerified = process.platform === "win32"
    ? windowsEscalatedTreeCleanupVerified(termInventoryVerified, killInventoryVerified)
    : killInventoryVerified;
  if (closedAfterKill && descendantsGoneAfterKill && finalInventoryVerified) return;

  const reasons = [
    !closedAfterKill ? "the shell transport did not close" : undefined,
    !descendantsGoneAfterKill ? "owned process-group members or marked descendants remained alive" : undefined,
    !finalInventoryVerified
      ? process.platform === "win32"
        ? "taskkill /t did not verify the complete Windows process tree"
        : "owned-process inventory could not be verified"
      : undefined,
  ].filter((reason): reason is string => Boolean(reason));
  throw new ShellProcessOwnershipError(
    `the command tree did not close within ${graceMs}ms after SIGKILL (${reasons.join(", ")})`,
  );
}

async function signalOwnedProcessTree(
  child: ChildProcess,
  ownedProcessToken: string,
  isExited: () => boolean,
  signal: NodeJS.Signals,
  trustAlreadyExitedRoot: boolean,
): Promise<boolean> {
  if (process.platform === "win32") {
    if (!child.pid) {
      return windowsTreeSignalPolicy("root_unavailable").treeVerified;
    }
    if (isExited()) {
      return windowsTreeSignalPolicy(
        trustAlreadyExitedRoot ? "normal_exit" : "root_unavailable",
      ).treeVerified;
    }
    try {
      await execFileAsync(
        "taskkill",
        ["/pid", String(child.pid), "/t", ...(signal === "SIGKILL" ? ["/f"] : [])],
        { timeout: PROCESS_SCAN_TIMEOUT_MS, windowsHide: true },
      );
      return windowsTreeSignalPolicy("taskkill_succeeded").treeVerified;
    } catch {
      // A direct signal is only a cleanup attempt. It cannot prove that a
      // detached Windows descendant was included after taskkill /t failed.
      const policy = windowsTreeSignalPolicy("taskkill_failed");
      if (policy.signalRootFallback) child.kill(signal);
      return policy.treeVerified;
    }
  }

  const {
    inventory,
    rootExitedBeforeInventory,
    rootExitedAfterInventory,
  } = await observeProcessInventory(
    isExited,
    () => ownedProcessInventory(child.pid, ownedProcessToken),
  );
  if (!rootExitedBeforeInventory && !rootExitedAfterInventory) child.kill(signal);
  if (
    !inventory
    && !rootExitedBeforeInventory
    && !rootExitedAfterInventory
    && validProcessGroupId(child.pid)
  ) {
    try {
      // The direct child was observed alive before inventory, so its PID cannot
      // yet have been reused. Best-effort group cleanup is safe even when ps is
      // denied, while the false return below still poisons the workspace.
      process.kill(-child.pid, signal);
    } catch {
      // Direct signalling above and the final ownership error remain in force.
    }
  }
  if (inventory) {
    const groupPolicy = posixProcessGroupPolicy(
      child.pid,
      inventory.groupPids,
      inventory.markedPids,
      rootExitedBeforeInventory,
      rootExitedAfterInventory,
    );
    if (groupPolicy.signalGroup && child.pid !== undefined && inventory.groupPids.length > 0) {
      try {
        // Both root-liveness samples pin the numeric PGID to this launcher.
        // Empty or post-root groups are never signalled by numeric id.
        process.kill(-child.pid, signal);
      } catch {
        // ESRCH is success. The post-signal inventory is authoritative.
      }
    }
    for (const pid of inventory.markedPids) {
      if (pid === process.pid) continue;
      try {
        process.kill(pid, signal);
      } catch {
        // ESRCH is success. EPERM and PID reuse are caught by the next marker
        // inventory, which fails closed while the marked process remains.
      }
    }
    return groupPolicy.treeVerified;
  }
  return false;
}

interface OwnedProcessInventory {
  markedPids: number[];
  groupPids: number[];
}

function validProcessGroupId(pid: number | undefined): pid is number {
  return pid !== undefined && Number.isSafeInteger(pid) && pid > 0;
}

async function ownedProcessInventory(
  processGroupId: number | undefined,
  ownedProcessToken: string,
): Promise<OwnedProcessInventory | undefined> {
  if (process.platform === "win32") return { markedPids: [], groupPids: [] };
  try {
    const { stdout } = await execFileAsync(
      "/bin/ps",
      process.platform === "darwin"
        ? ["-Eww", "-A", "-o", "pid=,ppid=,pgid=,command="]
        : ["eww", "-A", "-o", "pid=,ppid=,pgid=,command="],
      {
        encoding: "utf8",
        timeout: PROCESS_SCAN_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    const marker = `${SHELL_OWNER_TOKEN_ENV}=${ownedProcessToken}`;
    const markedPids: number[] = [];
    const groupPids: number[] = [];
    for (const line of String(stdout).split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s/u.exec(line);
      const pid = Number(match?.[1]);
      const pgid = Number(match?.[3]);
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      if (line.includes(marker)) markedPids.push(pid);
      if (validProcessGroupId(processGroupId) && pgid === processGroupId) {
        groupPids.push(pid);
      }
    }
    return {
      markedPids: [...new Set(markedPids)],
      groupPids: [...new Set(groupPids)],
    };
  } catch {
    return undefined;
  }
}

async function waitForOwnedProcessesToExit(
  processGroupId: number | undefined,
  ownedProcessToken: string,
  timeoutMs: number,
): Promise<boolean> {
  if (process.platform === "win32") return true;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const inventory = await ownedProcessInventory(processGroupId, ownedProcessToken);
    if (inventory === undefined) return false;
    if (inventory.markedPids.length === 0 && inventory.groupPids.length === 0) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, Math.min(25, remaining));
    });
  }
}

async function settlesWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const settled = promise.then(
    () => true,
    () => true,
  );
  const expired = new Promise<false>((resolveExpired) => {
    timer = setTimeout(() => resolveExpired(false), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([settled, expired]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function requiredString(
  args: Record<string, unknown>,
  key: string,
  maxLength = 100_000,
  allowEmpty = false,
): string {
  const value = args[key];
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) throw new Error(`${key} must be a non-empty string`);
  if (value.length > maxLength) throw new Error(`${key} exceeds ${maxLength} characters`);
  return value;
}

function optionalString(args: Record<string, unknown>, key: string, maxLength = 100_000): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  if (value.length > maxLength) throw new Error(`${key} exceeds ${maxLength} characters`);
  return value;
}

function integerArg(
  args: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function booleanArg(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new Error(`${key} must be a boolean`);
  return value;
}

function displayArg(value: unknown, max = 160): string {
  if (typeof value !== "string") return "(invalid input)";
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function countOccurrences(text: string, search: string): number {
  let count = 0;
  let offset = 0;
  while (true) {
    const index = text.indexOf(search, offset);
    if (index === -1) return count;
    count += 1;
    offset = index + search.length;
  }
}

function truncate(value: string): string {
  if (value.length <= MAX_TOOL_OUTPUT) return value;
  return `${value.slice(0, MAX_TOOL_OUTPUT)}\n… output truncated`;
}

function isMissing(error: unknown): boolean {
  return errorHasCode(error, "ENOENT");
}

function errorHasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (typeof error === "object" && error !== null && "name" in error && (error as { name?: unknown }).name === "AbortError")
  );
}

function abortError(): DOMException {
  return new DOMException("The operation was aborted", "AbortError");
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
