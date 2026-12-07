import { execFile } from "node:child_process";
import { constants as fsConstants, realpathSync, statSync, type Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm, stat, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import {
  API_LIMITS,
  newId,
  nowIso,
  type Environment,
  type Project,
  type ThreadDiffAvailability,
  type ThreadDiffScope,
} from "@ff/shared";
import { Store } from "./store.js";

const execFileAsync = promisify(execFile);
const NO_FOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const DIRECTORY = fsConstants.O_DIRECTORY ?? 0;

export const MAX_INSTRUCTIONS_BYTES = 256 * 1024;
/** Leave room for the path and JSON envelope enforced by the HTTP server. */
export const GIT_DIFF_RESPONSE_TARGET_BYTES = API_LIMITS.responseBodyBytes - 64 * 1024;
export const GIT_DIFF_TRUNCATION_MARKER = "\n\n[ff: git diff truncated to fit the local API response limit]\n";

export interface GitDiffResult {
  diff: string;
  truncated: boolean;
}

export interface GitReviewDiffResult extends GitDiffResult {
  availability: ThreadDiffAvailability;
  /** Exact merge base used by a Branch comparison. */
  baseRevision?: string;
}

export interface GitReviewDiffOptions {
  scope: ThreadDiffScope;
  /** Provider-reported paths for the latest completed turn. Ignored by other scopes. */
  paths?: readonly string[];
  /** Durable worktree creation base. Checkout branches fall back to their local upstream. */
  branchBaseRevision?: string;
}

export class WorkspaceInputError extends Error {}

export type InstructionReadSecurityCheckpoint =
  | "read_instructions:resolved"
  | "read_instructions:opened"
  | "read_instructions:before_return";

type InstructionReadSecurityHook = (
  checkpoint: InstructionReadSecurityCheckpoint,
  context: { root: string; candidate: string; canonical: string; parent: string },
) => void | Promise<void>;

let instructionReadSecurityHook: InstructionReadSecurityHook | undefined;

/** Deterministic seam for filesystem race tests; production never installs it. */
export function setInstructionReadSecurityHookForTests(hook: InstructionReadSecurityHook): () => void {
  const previous = instructionReadSecurityHook;
  instructionReadSecurityHook = hook;
  return () => {
    if (instructionReadSecurityHook === hook) instructionReadSecurityHook = previous;
  };
}

export async function assertDirectory(path: string): Promise<string> {
  const absolute = resolve(path);
  const canonical = await realpath(absolute).catch(() => undefined);
  const info = canonical ? await stat(canonical).catch(() => undefined) : undefined;
  if (!canonical || !info?.isDirectory()) throw new Error(`Directory does not exist: ${absolute}`);
  return canonical;
}

/**
 * Stable physical identity used by the writer lock. Unlike a lexical absolute
 * path, this collapses symlinks and other filesystem aliases to one checkout.
 */
export function canonicalWorkspaceIdentity(path: string): string {
  const absolute = resolve(path);
  let canonical: string;
  try {
    canonical = realpathSync.native(absolute);
  } catch {
    throw new WorkspaceInputError(`Workspace directory is unavailable: ${absolute}`);
  }
  let info;
  try {
    info = statSync(canonical);
  } catch {
    throw new WorkspaceInputError(`Workspace directory is unavailable: ${absolute}`);
  }
  if (!info.isDirectory()) throw new WorkspaceInputError(`Workspace is not a directory: ${absolute}`);
  return canonical;
}

function inside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error
    && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

interface InstructionReadState {
  root: string;
  candidate: string;
  canonical: string;
  parent: string;
  fileIdentity: Stats;
  parentIdentity: Stats;
  fileHandle: FileHandle;
  parentHandle: FileHandle;
}

function sameFileIdentity(left: Stats, right: Stats): boolean {
  if (left.dev !== 0 || left.ino !== 0 || right.dev !== 0 || right.ino !== 0) {
    return left.dev === right.dev && left.ino === right.ino;
  }
  return left.birthtimeMs === right.birthtimeMs && left.mode === right.mode;
}

function sameFileVersion(left: Stats, right: Stats): boolean {
  return sameFileIdentity(left, right)
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs;
}

function instructionPathChanged(candidate: string, detail: string): WorkspaceInputError {
  return new WorkspaceInputError(`Instruction path changed during secure read (${detail}): ${candidate}`);
}

async function instructionCheckpoint(
  checkpoint: InstructionReadSecurityCheckpoint,
  state: Pick<InstructionReadState, "root" | "candidate" | "canonical" | "parent">,
): Promise<void> {
  await instructionReadSecurityHook?.(checkpoint, state);
}

async function revalidateInstructionRead(state: InstructionReadState): Promise<void> {
  let canonicalNow: string;
  let parentCanonicalNow: string;
  let pathInfo: Stats;
  let parentPathInfo: Stats;
  let descriptorInfo: Stats;
  let parentDescriptorInfo: Stats;
  try {
    [canonicalNow, parentCanonicalNow, pathInfo, parentPathInfo, descriptorInfo, parentDescriptorInfo] = await Promise.all([
      realpath(state.candidate),
      realpath(state.parent),
      lstat(state.canonical),
      lstat(state.parent),
      state.fileHandle.stat(),
      state.parentHandle.stat(),
    ]);
  } catch {
    throw instructionPathChanged(state.candidate, "path or descriptor became unavailable");
  }

  if (canonicalNow !== state.canonical || !inside(state.root, canonicalNow)) {
    throw instructionPathChanged(state.candidate, "canonical target changed");
  }
  if (parentCanonicalNow !== state.parent || !inside(state.root, parentCanonicalNow)) {
    throw instructionPathChanged(state.candidate, "canonical parent changed");
  }
  if (parentPathInfo.isSymbolicLink() || !parentPathInfo.isDirectory()) {
    throw instructionPathChanged(state.candidate, "parent is no longer a regular directory");
  }
  if (pathInfo.isSymbolicLink() || !pathInfo.isFile()) {
    throw instructionPathChanged(state.candidate, "target is no longer a regular file");
  }
  if (!sameFileVersion(state.parentIdentity, parentPathInfo)
    || !sameFileVersion(state.parentIdentity, parentDescriptorInfo)) {
    throw instructionPathChanged(state.candidate, "parent identity or version changed");
  }
  if (!sameFileVersion(state.fileIdentity, pathInfo)
    || !sameFileVersion(state.fileIdentity, descriptorInfo)) {
    throw instructionPathChanged(state.candidate, "file identity or version changed");
  }
}

/**
 * Reads a small trusted-instructions file without following a final symlink or
 * accepting an escape through an intermediate symlink. The physical parent
 * and file are held open and their path/descriptor device, inode and version
 * are revalidated immediately before reading and before returning. Reads are
 * explicitly bounded even if the file grows after fstat.
 *
 * Portable Node does not expose openat/openat2, so it cannot make traversal
 * descriptor-relative. A same-user attacker still has a sub-operation window
 * between pathname revalidation and open; every observable swap fails closed.
 */
export async function readContainedInstructions(
  rootPath: string,
  relativePath: string,
  maxBytes = MAX_INSTRUCTIONS_BYTES,
): Promise<string | undefined> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new WorkspaceInputError("Instruction file size limit must be a positive integer");
  }
  const root = await assertDirectory(rootPath);
  const candidate = resolve(root, relativePath);
  if (!inside(root, candidate)) {
    throw new WorkspaceInputError(`Instruction file escapes its root: ${relativePath}`);
  }

  let lexicalInfo;
  try {
    lexicalInfo = await lstat(candidate);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  if (lexicalInfo.isSymbolicLink()) {
    throw new WorkspaceInputError(`Instruction file must not be a symbolic link: ${candidate}`);
  }
  if (!lexicalInfo.isFile()) {
    throw new WorkspaceInputError(`Instruction path is not a regular file: ${candidate}`);
  }

  const canonical = await realpath(candidate);
  if (!inside(root, canonical)) {
    throw new WorkspaceInputError(`Instruction file resolves outside its root: ${candidate}`);
  }
  const parent = dirname(canonical);
  if (!inside(root, parent)) {
    throw new WorkspaceInputError(`Instruction file parent resolves outside its root: ${candidate}`);
  }
  const parentCanonical = await realpath(parent);
  if (parentCanonical !== parent || !inside(root, parentCanonical)) {
    throw new WorkspaceInputError(`Instruction file parent resolves outside its root: ${candidate}`);
  }
  const parentIdentity = await lstat(parent);
  if (parentIdentity.isSymbolicLink() || !parentIdentity.isDirectory()) {
    throw new WorkspaceInputError(`Instruction file parent is not a regular directory: ${candidate}`);
  }

  const checkpointState = { root, candidate, canonical, parent };
  await instructionCheckpoint("read_instructions:resolved", checkpointState);

  let parentHandle: FileHandle;
  try {
    parentHandle = await open(parent, fsConstants.O_RDONLY | DIRECTORY | NO_FOLLOW);
  } catch {
    throw instructionPathChanged(candidate, "parent changed before open");
  }
  let handle: FileHandle;
  try {
    handle = await open(canonical, fsConstants.O_RDONLY | NO_FOLLOW);
  } catch {
    await parentHandle.close();
    throw instructionPathChanged(candidate, "target changed before open");
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new WorkspaceInputError(`Instruction path is not a regular file: ${candidate}`);
    }
    if (info.size > maxBytes) {
      throw new WorkspaceInputError(`Instruction file exceeds ${maxBytes} bytes: ${candidate}`);
    }

    const state: InstructionReadState = {
      ...checkpointState,
      fileIdentity: lexicalInfo,
      parentIdentity,
      fileHandle: handle,
      parentHandle,
    };
    await instructionCheckpoint("read_instructions:opened", state);
    await revalidateInstructionRead(state);

    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - total));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
      if (bytesRead === 0) break;
      chunks.push(buffer.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > maxBytes) {
      throw new WorkspaceInputError(`Instruction file exceeds ${maxBytes} bytes: ${candidate}`);
    }
    await instructionCheckpoint("read_instructions:before_return", state);
    await revalidateInstructionRead(state);
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    await handle.close();
    await parentHandle.close();
  }
}

export function checkoutEnvironment(store: Store, project: Project): Environment {
  const existing = store.listEnvironments(project.id).find((environment) => environment.kind === "checkout");
  if (existing) return existing;
  const environment: Environment = {
    id: newId.environment(),
    projectId: project.id,
    kind: "checkout",
    path: project.path,
    createdAt: nowIso(),
  };
  return store.createEnvironment(environment);
}

export interface PlannedWorktreeIdentity {
  id: string;
  branch: string;
  path: string;
  createdAt: string;
}

/** Durable, replayable identity written before any Git mutation. */
export interface PlannedWorktree {
  environment: Environment;
  /** Full object id of the commit from which the disposable branch is created. */
  expectedHead: string;
}

export type WorktreeMaterializationCheckpoint =
  | "before_git"
  | "after_git"
  | "before_persist"
  | "after_persist";

export interface WorktreeMaterializationContext {
  plan: PlannedWorktree;
  /** True when this invocation recovered a worktree created by an earlier attempt. */
  resumedGitWorktree: boolean;
  /** True when the exact environment row already existed. */
  environmentAlreadyPersisted: boolean;
}

export interface WorktreeMaterializationOptions {
  /** Deterministic fault-injection seam; production callers normally omit it. */
  checkpoint?: (
    checkpoint: WorktreeMaterializationCheckpoint,
    context: WorktreeMaterializationContext,
  ) => void | Promise<void>;
}

interface GitWorktreeRecord {
  path: string;
  head: string;
  branch?: string;
}

const GIT_OUTPUT_LIMIT = 1024 * 1024;
const FULL_GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const MANAGED_ENVIRONMENT_ID = /^env_[a-z0-9]+$/u;

function sameEnvironment(left: Environment, right: Environment): boolean {
  return left.id === right.id
    && left.projectId === right.projectId
    && left.kind === right.kind
    && left.path === right.path
    && left.branch === right.branch
    && left.createdAt === right.createdAt;
}

function plannedEnvironment(project: Project, managedDataDir: string, input: PlannedWorktreeIdentity): Environment {
  if (!MANAGED_ENVIRONMENT_ID.test(input.id) || input.id.length > API_LIMITS.idempotencyKeyChars) {
    throw new WorkspaceInputError("Planned worktree environment id is invalid");
  }
  if (!input.branch) throw new WorkspaceInputError("Planned worktree branch is required");
  if (!input.createdAt || input.createdAt.length > 128 || !Number.isFinite(Date.parse(input.createdAt))) {
    throw new WorkspaceInputError("Planned worktree creation time is invalid");
  }
  const expectedPath = resolve(managedDataDir, "worktrees", project.id, input.id);
  if (!isAbsolute(input.path) || resolve(input.path) !== expectedPath) {
    throw new WorkspaceInputError(`Planned worktree path must be the managed path: ${expectedPath}`);
  }
  if (input.path.length > API_LIMITS.pathChars) {
    throw new WorkspaceInputError(`Planned worktree path exceeds ${API_LIMITS.pathChars} characters`);
  }
  return {
    id: input.id,
    projectId: project.id,
    kind: "worktree",
    path: expectedPath,
    branch: input.branch,
    createdAt: input.createdAt,
  };
}

async function gitRepositoryRoot(project: Project): Promise<string> {
  const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
    cwd: project.path,
    maxBuffer: GIT_OUTPUT_LIMIT,
  });
  const [projectPath, topLevelPath] = await Promise.all([
    realpath(project.path),
    realpath(stdout.trim()),
  ]);
  if (projectPath !== topLevelPath) {
    throw new WorkspaceInputError(
      `Isolated worktrees require the project path to be the Git repository root: ${topLevelPath}`,
    );
  }
  return projectPath;
}

async function resolveCommit(projectPath: string, revision: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--verify", `${revision}^{commit}`], {
      cwd: projectPath,
      maxBuffer: GIT_OUTPUT_LIMIT,
    });
    const commit = stdout.trim();
    if (!FULL_GIT_OBJECT_ID.test(commit)) throw new Error("Git returned an invalid object id");
    return commit;
  } catch {
    throw new WorkspaceInputError(
      revision === "HEAD"
        ? "Isolated worktrees require the Git repository to have an initial commit"
        : `Planned worktree commit is unavailable: ${revision}`,
    );
  }
}

function parseGitWorktrees(raw: string): GitWorktreeRecord[] {
  const records: GitWorktreeRecord[] = [];
  let current: Partial<GitWorktreeRecord> | undefined;
  const finish = (): void => {
    if (!current) return;
    if (!current.path || !current.head || !FULL_GIT_OBJECT_ID.test(current.head)) {
      throw new WorkspaceInputError("Git returned malformed worktree metadata");
    }
    records.push({ path: current.path, head: current.head, branch: current.branch });
    current = undefined;
  };
  for (const field of raw.split("\0")) {
    if (!field) {
      finish();
      continue;
    }
    if (field.startsWith("worktree ")) {
      finish();
      current = { path: field.slice("worktree ".length) };
      continue;
    }
    if (!current) throw new WorkspaceInputError("Git returned malformed worktree metadata");
    if (field.startsWith("HEAD ")) current.head = field.slice("HEAD ".length);
    else if (field.startsWith("branch ")) current.branch = field.slice("branch ".length);
  }
  finish();
  return records;
}

async function listGitWorktrees(projectPath: string): Promise<GitWorktreeRecord[]> {
  const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain", "-z"], {
    cwd: projectPath,
    maxBuffer: GIT_OUTPUT_LIMIT,
  });
  return parseGitWorktrees(stdout);
}

async function branchExists(projectPath: string, branch: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
      cwd: projectPath,
      maxBuffer: GIT_OUTPUT_LIMIT,
    });
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 1) return false;
    throw error;
  }
}

async function exactGitWorktree(
  projectPath: string,
  plan: PlannedWorktree,
): Promise<GitWorktreeRecord | undefined> {
  const expectedPath = plan.environment.path;
  const expectedBranch = `refs/heads/${plan.environment.branch!}`;
  const records = await listGitWorktrees(projectPath);
  const pathMatches = records.filter((record) => resolve(record.path) === expectedPath);
  if (pathMatches.length > 1) throw new WorkspaceInputError(`Git reports duplicate worktrees for ${expectedPath}`);
  const branchMatches = records.filter((record) => record.branch === expectedBranch);
  if (branchMatches.some((record) => resolve(record.path) !== expectedPath)) {
    throw new WorkspaceInputError(
      `Planned branch ${plan.environment.branch} is attached to a different worktree`,
    );
  }
  const record = pathMatches[0];
  if (!record) {
    const pathInfo = await lstat(expectedPath).catch((error) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (pathInfo) throw new WorkspaceInputError(`Planned worktree path exists but is not registered by Git: ${expectedPath}`);
    if (await branchExists(projectPath, plan.environment.branch!)) {
      throw new WorkspaceInputError(`Planned worktree branch already exists without its exact worktree: ${plan.environment.branch}`);
    }
    return undefined;
  }
  if (record.branch !== expectedBranch) {
    throw new WorkspaceInputError(`Git worktree at ${expectedPath} uses a different branch`);
  }
  if (record.head !== plan.expectedHead) {
    throw new WorkspaceInputError(`Git worktree at ${expectedPath} is at a different commit`);
  }
  return record;
}

async function assertExactPristineWorktree(
  projectPath: string,
  plan: PlannedWorktree,
  record: GitWorktreeRecord,
): Promise<void> {
  const path = plan.environment.path;
  const info = await lstat(path).catch(() => undefined);
  if (!info?.isDirectory() || info.isSymbolicLink()) {
    throw new WorkspaceInputError(`Planned Git worktree is not a regular directory: ${path}`);
  }
  const [canonicalPath, topLevel, head, branch, status] = await Promise.all([
    realpath(path),
    execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd: path, maxBuffer: GIT_OUTPUT_LIMIT }),
    execFileAsync("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: path, maxBuffer: GIT_OUTPUT_LIMIT }),
    execFileAsync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: path, maxBuffer: GIT_OUTPUT_LIMIT }),
    execFileAsync(
      "git",
      ["status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"],
      { cwd: path, maxBuffer: GIT_OUTPUT_LIMIT },
    ),
  ]);
  const canonicalTopLevel = await realpath(topLevel.stdout.trim());
  const canonicalParent = await realpath(dirname(path));
  if (canonicalPath !== path
    || canonicalParent !== dirname(path)
    || canonicalPath !== canonicalTopLevel
    || resolve(record.path) !== path) {
    throw new WorkspaceInputError(`Git worktree path identity changed: ${path}`);
  }
  if (head.stdout.trim() !== plan.expectedHead || record.head !== plan.expectedHead) {
    throw new WorkspaceInputError(`Git worktree HEAD identity changed: ${path}`);
  }
  if (branch.stdout.trim() !== `refs/heads/${plan.environment.branch!}`
    || record.branch !== `refs/heads/${plan.environment.branch!}`) {
    throw new WorkspaceInputError(`Git worktree branch identity changed: ${path}`);
  }
  if (status.stdout.length > 0) {
    throw new WorkspaceInputError(`Planned worktree contains user changes and was preserved: ${path}`);
  }
  const resolvedProject = await realpath(projectPath);
  if (resolvedProject !== projectPath) {
    throw new WorkspaceInputError(`Project path identity changed while materializing worktree: ${projectPath}`);
  }
}

async function assertPlan(
  project: Project,
  dataDir: string,
  plan: PlannedWorktree,
  requireExpectedHead = true,
): Promise<{ projectPath: string; plan: PlannedWorktree }> {
  const managedDataDir = await assertDirectory(dataDir);
  const environment = plannedEnvironment(project, managedDataDir, {
    id: plan.environment.id,
    branch: plan.environment.branch ?? "",
    path: plan.environment.path,
    createdAt: plan.environment.createdAt,
  });
  if (!sameEnvironment(environment, plan.environment)) {
    throw new WorkspaceInputError("Planned worktree environment identity changed");
  }
  if (!FULL_GIT_OBJECT_ID.test(plan.expectedHead)) {
    throw new WorkspaceInputError("Planned worktree expected HEAD is invalid");
  }
  await execFileAsync("git", ["check-ref-format", "--branch", environment.branch!], {
    cwd: project.path,
    maxBuffer: GIT_OUTPUT_LIMIT,
  });
  const projectPath = await gitRepositoryRoot(project);
  if (requireExpectedHead) {
    const resolvedExpectedHead = await resolveCommit(projectPath, plan.expectedHead);
    if (resolvedExpectedHead !== plan.expectedHead) {
      throw new WorkspaceInputError("Planned worktree expected HEAD identity changed");
    }
  }
  return { projectPath, plan: { environment, expectedHead: plan.expectedHead } };
}

/**
 * Build a deterministic worktree plan without mutating Git or SQLite. Persist
 * the returned plan before calling materializePlannedWorktree.
 */
export async function plannedWorktree(
  project: Project,
  dataDir: string,
  input: PlannedWorktreeIdentity,
): Promise<PlannedWorktree> {
  const managedDataDir = await assertDirectory(dataDir);
  const environment = plannedEnvironment(project, managedDataDir, input);
  await execFileAsync("git", ["check-ref-format", "--branch", environment.branch!], {
    cwd: project.path,
    maxBuffer: GIT_OUTPUT_LIMIT,
  });
  const projectPath = await gitRepositoryRoot(project);
  const expectedHead = await resolveCommit(projectPath, "HEAD");
  const provisional = { environment, expectedHead };
  const existing = await exactGitWorktree(projectPath, provisional);
  if (existing) {
    throw new WorkspaceInputError(`Planned worktree already exists: ${environment.path}`);
  }
  return provisional;
}

async function checkpoint(
  options: WorktreeMaterializationOptions,
  name: WorktreeMaterializationCheckpoint,
  plan: PlannedWorktree,
  resumedGitWorktree: boolean,
  environmentAlreadyPersisted: boolean,
): Promise<void> {
  await options.checkpoint?.(name, { plan, resumedGitWorktree, environmentAlreadyPersisted });
}

function exactPersistedEnvironment(store: Store, candidate: Environment): Environment | undefined {
  const byId = store.getEnvironment(candidate.id);
  if (byId && !sameEnvironment(byId, candidate)) {
    throw new WorkspaceInputError(`Environment ${candidate.id} exists with a different identity`);
  }
  const byPath = store.listEnvironments().find((environment) => environment.path === candidate.path);
  if (byPath && byPath.id !== candidate.id) {
    throw new WorkspaceInputError(`Worktree path is already owned by environment ${byPath.id}`);
  }
  return byId;
}

async function compensateExactPristineWorktree(
  projectPath: string,
  plan: PlannedWorktree,
): Promise<void> {
  const record = await exactGitWorktree(projectPath, plan);
  if (!record) return;
  await assertExactPristineWorktree(projectPath, plan, record);
  await removeWorktree(projectPath, plan.environment.path);
  const branchHead = await resolveCommit(projectPath, `refs/heads/${plan.environment.branch!}`);
  if (branchHead !== plan.expectedHead) {
    throw new WorkspaceInputError(
      `Planned branch changed during compensation and was preserved: ${plan.environment.branch}`,
    );
  }
  await execFileAsync("git", ["branch", "-D", "--", plan.environment.branch!], {
    cwd: projectPath,
    maxBuffer: GIT_OUTPUT_LIMIT,
  });
}

interface CompensableGitState {
  worktree?: GitWorktreeRecord;
  branchPresent: boolean;
}

/**
 * Unlike materialization, compensation accepts the branch-only state left by
 * an interruption after `git worktree remove`. Every other partial identity
 * remains a hard conflict and is preserved for operator inspection.
 */
async function inspectCompensableGitState(
  projectPath: string,
  plan: PlannedWorktree,
): Promise<CompensableGitState> {
  const expectedPath = plan.environment.path;
  const expectedBranch = `refs/heads/${plan.environment.branch!}`;
  const records = await listGitWorktrees(projectPath);
  const pathMatches = records.filter((record) => resolve(record.path) === expectedPath);
  if (pathMatches.length > 1) {
    throw new WorkspaceInputError(`Git reports duplicate worktrees for ${expectedPath}`);
  }
  const branchMatches = records.filter((record) => record.branch === expectedBranch);
  if (branchMatches.some((record) => resolve(record.path) !== expectedPath)) {
    throw new WorkspaceInputError(
      `Planned branch ${plan.environment.branch} is attached to a different worktree and was preserved`,
    );
  }

  const record = pathMatches[0];
  if (record) {
    if (record.branch !== expectedBranch) {
      throw new WorkspaceInputError(`Git worktree at ${expectedPath} uses a different branch and was preserved`);
    }
    if (record.head !== plan.expectedHead) {
      throw new WorkspaceInputError(`Git worktree at ${expectedPath} is at a different commit and was preserved`);
    }
    await assertExactPristineWorktree(projectPath, plan, record);
    return { worktree: record, branchPresent: true };
  }

  const pathInfo = await lstat(expectedPath).catch((error) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (pathInfo) {
    throw new WorkspaceInputError(
      `Planned worktree path exists but is not registered by Git and was preserved: ${expectedPath}`,
    );
  }
  if (!await branchExists(projectPath, plan.environment.branch!)) {
    return { branchPresent: false };
  }
  const branchHead = await resolveCommit(projectPath, expectedBranch);
  if (branchHead !== plan.expectedHead) {
    throw new WorkspaceInputError(
      `Planned branch changed during compensation and was preserved: ${plan.environment.branch}`,
    );
  }
  return { branchPresent: true };
}

function exactCompensableEnvironment(store: Store, plan: PlannedWorktree): Environment | undefined {
  const persisted = exactPersistedEnvironment(store, plan.environment);
  const branchOwner = store.listEnvironments(plan.environment.projectId).find((environment) =>
    environment.id !== plan.environment.id
    && environment.kind === "worktree"
    && environment.branch === plan.environment.branch
  );
  if (branchOwner) {
    throw new WorkspaceInputError(
      `Planned branch ${plan.environment.branch} is owned by environment ${branchOwner.id} and was preserved`,
    );
  }
  return persisted;
}

function assertCompensationIsUnclaimed(store: Store, plan: PlannedWorktree): void {
  const thread = store.findThreadByEnvironmentId(plan.environment.id);
  if (thread) {
    throw new WorkspaceInputError(
      `Planned worktree environment ${plan.environment.id} is owned by thread ${thread.id} and was preserved`,
    );
  }
  const intent = store.getWorktreeCreationIntentByEnvironment(plan.environment.id);
  if (!intent) return;
  if (!sameEnvironment(intent.environment, plan.environment) || intent.expectedHead !== plan.expectedHead) {
    throw new WorkspaceInputError(
      `Planned worktree intent ${plan.environment.id} has a different identity and was preserved`,
    );
  }
  if (intent.state === "claimed" || intent.state === "blocked") {
    throw new WorkspaceInputError(
      `Planned worktree intent ${plan.environment.id} is ${intent.state} and was preserved`,
    );
  }
}

export interface WorktreeCompensationResult {
  worktreeRemoved: boolean;
  branchRemoved: boolean;
  environmentDeleted: boolean;
}

/**
 * Remove only the exact, pristine artifacts belonging to a durable worktree
 * plan. Git is removed before SQLite so an interrupted cleanup retains a
 * durable recovery marker. Exact branch-only/environment-only states are
 * accepted on retry; dirty, claimed, or identity-conflicting state fails
 * closed without an initial mutation.
 */
export async function compensatePlannedWorktree(
  store: Store,
  project: Project,
  dataDir: string,
  rawPlan: PlannedWorktree,
): Promise<WorktreeCompensationResult> {
  // A fully compensated plan remains a successful no-op even after its old
  // base commit has become unreachable and Git has collected the object.
  const { projectPath, plan } = await assertPlan(project, dataDir, rawPlan, false);
  const persisted = exactCompensableEnvironment(store, plan);
  let gitState = await inspectCompensableGitState(projectPath, plan);
  if (!persisted && !gitState.worktree && !gitState.branchPresent) {
    return { worktreeRemoved: false, branchRemoved: false, environmentDeleted: false };
  }
  assertCompensationIsUnclaimed(store, plan);
  const creationIntent = store.getWorktreeCreationIntentByEnvironment(plan.environment.id);
  if (creationIntent) {
    store.beginWorktreeCompensation({
      scope: creationIntent.scope,
      scopeId: creationIntent.scopeId,
      requestKey: creationIntent.requestKey,
      requestFingerprint: creationIntent.requestFingerprint,
    });
  }

  let worktreeRemoved = false;
  if (gitState.worktree) {
    try {
      await removeWorktree(projectPath, plan.environment.path);
    } catch (error) {
      // A subprocess can report failure after Git has already removed the
      // registration. Continue only when the remaining state is still the
      // exact branch-only recovery state; otherwise preserve the original
      // failure and all remaining artifacts.
      const recovered = await inspectCompensableGitState(projectPath, plan);
      if (recovered.worktree) throw error;
    }
    gitState = await inspectCompensableGitState(projectPath, plan);
    if (gitState.worktree) {
      throw new WorkspaceInputError(`Git did not remove the planned worktree: ${plan.environment.path}`);
    }
    worktreeRemoved = true;
  }

  let branchRemoved = false;
  if (gitState.branchPresent) {
    const branchHead = await resolveCommit(projectPath, `refs/heads/${plan.environment.branch!}`);
    if (branchHead !== plan.expectedHead) {
      throw new WorkspaceInputError(
        `Planned branch changed during compensation and was preserved: ${plan.environment.branch}`,
      );
    }
    try {
      await execFileAsync("git", ["branch", "-D", "--", plan.environment.branch!], {
        cwd: projectPath,
        maxBuffer: GIT_OUTPUT_LIMIT,
      });
    } catch (error) {
      if (await branchExists(projectPath, plan.environment.branch!)) throw error;
    }
    branchRemoved = true;
  }

  const finalGitState = await inspectCompensableGitState(projectPath, plan);
  if (finalGitState.worktree || finalGitState.branchPresent) {
    throw new WorkspaceInputError(`Git did not fully remove planned worktree ${plan.environment.id}`);
  }

  // Revalidate synchronously immediately before deletion. Store owns a
  // process-wide lease, and the FK prevents deletion once a thread has claimed
  // the environment.
  const currentEnvironment = exactCompensableEnvironment(store, plan);
  assertCompensationIsUnclaimed(store, plan);
  const environmentDeleted = currentEnvironment
    ? store.deleteEnvironment(plan.environment.id)
    : false;
  if (currentEnvironment && !environmentDeleted) {
    throw new WorkspaceInputError(`Exact environment ${plan.environment.id} was not deleted`);
  }
  return { worktreeRemoved, branchRemoved, environmentDeleted };
}

/**
 * Idempotently finish one pre-persisted worktree plan. Exact pristine Git state
 * from an interrupted attempt is reused; any path, branch, commit, or content
 * mismatch fails closed and is never removed.
 */
export async function materializePlannedWorktree(
  store: Store,
  project: Project,
  dataDir: string,
  rawPlan: PlannedWorktree,
  options: WorktreeMaterializationOptions = {},
): Promise<Environment> {
  const validated = await assertPlan(project, dataDir, rawPlan);
  const { projectPath, plan } = validated;
  let persisted = exactPersistedEnvironment(store, plan.environment);
  let record = await exactGitWorktree(projectPath, plan);
  const resumedGitWorktree = Boolean(record);
  await checkpoint(options, "before_git", plan, resumedGitWorktree, Boolean(persisted));

  if (!record) {
    await mkdir(dirname(plan.environment.path), { recursive: true });
    const canonicalParent = await realpath(dirname(plan.environment.path));
    if (canonicalParent !== dirname(plan.environment.path)) {
      throw new WorkspaceInputError(`Managed worktree parent path changed: ${dirname(plan.environment.path)}`);
    }
    try {
      await execFileAsync(
        "git",
        ["worktree", "add", "-b", plan.environment.branch!, plan.environment.path, plan.expectedHead],
        { cwd: projectPath, maxBuffer: GIT_OUTPUT_LIMIT },
      );
    } catch (error) {
      // Git can report failure after doing enough work to leave the exact
      // candidate behind. Accept only a complete, pristine planned identity.
      record = await exactGitWorktree(projectPath, plan);
      if (!record) throw error;
    }
    record = await exactGitWorktree(projectPath, plan);
    if (!record) throw new WorkspaceInputError("Git did not register the planned worktree");
  }
  await assertExactPristineWorktree(projectPath, plan, record);
  await checkpoint(options, "after_git", plan, resumedGitWorktree, Boolean(persisted));
  await checkpoint(options, "before_persist", plan, resumedGitWorktree, Boolean(persisted));

  if (!persisted) {
    try {
      persisted = store.createEnvironment(plan.environment);
    } catch (error) {
      const replay = exactPersistedEnvironment(store, plan.environment);
      if (replay) persisted = replay;
      else {
        try {
          await compensateExactPristineWorktree(projectPath, plan);
        } catch (cleanupError) {
          throw new Error(
            `Worktree persistence failed and the exact pristine candidate could not be compensated: ${
              cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
            }`,
            { cause: error },
          );
        }
        throw error;
      }
    }
  }
  await checkpoint(options, "after_persist", plan, resumedGitWorktree, true);
  return persisted;
}

export async function createWorktree(
  store: Store,
  project: Project,
  dataDir: string,
  branchInput?: string,
): Promise<Environment> {
  const id = newId.environment();
  const branch = branchInput || `ff/${id.slice(-8)}`;
  const plan = await plannedWorktree(project, dataDir, {
    id,
    branch,
    path: resolve(await assertDirectory(dataDir), "worktrees", project.id, id),
    createdAt: nowIso(),
  });
  return materializePlannedWorktree(store, project, dataDir, plan);
}

export function projectName(path: string): string {
  return basename(path) || "Project";
}

function jsonStringContentBytes(text: string, stopAfter = Number.POSITIVE_INFINITY): { bytes: number; end: number } {
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const code = text.charCodeAt(end);
    let width: number;
    let units = 1;
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09
      || code === 0x0a || code === 0x0c || code === 0x0d) {
      width = 2;
    } else if (code <= 0x1f || (code >= 0xd800 && code <= 0xdfff)) {
      if (code >= 0xd800 && code <= 0xdbff && end + 1 < text.length) {
        const low = text.charCodeAt(end + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          width = 4;
          units = 2;
        } else {
          width = 6;
        }
      } else {
        width = 6;
      }
    } else if (code <= 0x7f) {
      width = 1;
    } else if (code <= 0x7ff) {
      width = 2;
    } else {
      width = 3;
    }
    if (bytes + width > stopAfter) break;
    bytes += width;
    end += units;
  }
  return { bytes, end };
}

function diffResultBytes(diff: string, truncated: boolean): number {
  const envelope = Buffer.byteLength(JSON.stringify({ diff: "", truncated }), "utf8");
  return envelope + jsonStringContentBytes(diff).bytes;
}

/**
 * Bounds the exact JSON representation, not only the source UTF-8 bytes:
 * newlines, quotes and control characters expand when JSON encoded.
 */
export function boundGitDiff(
  diff: string,
  truncated = false,
  maxJsonBytes = GIT_DIFF_RESPONSE_TARGET_BYTES,
): GitDiffResult {
  if (!Number.isSafeInteger(maxJsonBytes) || maxJsonBytes < diffResultBytes(GIT_DIFF_TRUNCATION_MARKER, true)) {
    throw new WorkspaceInputError("Git diff response budget is too small for the truncation marker");
  }
  if (!truncated && diffResultBytes(diff, false) <= maxJsonBytes) return { diff, truncated: false };
  const emptyEnvelopeBytes = diffResultBytes("", true);
  const markerBytes = jsonStringContentBytes(GIT_DIFF_TRUNCATION_MARKER).bytes;
  const contentBudget = maxJsonBytes - emptyEnvelopeBytes - markerBytes;
  const best = jsonStringContentBytes(diff, contentBudget).end;
  return {
    diff: `${diff.slice(0, best)}${GIT_DIFF_TRUNCATION_MARKER}`,
    truncated: true,
  };
}

interface GitOutput {
  text: string;
  truncated: boolean;
}

interface BoundedGitOutputOptions {
  env?: NodeJS.ProcessEnv;
}

function stdoutExceededMaxBuffer(error: unknown): boolean {
  return error instanceof Error
    && "code" in error
    && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
    && /stdout maxBuffer/u.test(error.message);
}

function decodeGitOutput(buffer: Buffer, truncated: boolean): string {
  if (!truncated) return buffer.toString("utf8");
  // A maxBuffer boundary can split a multibyte code point. StringDecoder
  // deliberately withholds an incomplete trailing sequence.
  return new StringDecoder("utf8").write(buffer);
}

function boundedGitOutput(
  args: string[],
  cwd: string,
  maxBytes: number,
  options: BoundedGitOutputOptions = {},
): Promise<GitOutput> {
  const limit = Math.max(0, Math.floor(maxBytes));
  return new Promise((resolvePromise, reject) => {
    execFile("git", args, {
      cwd,
      encoding: "buffer",
      env: options.env,
      maxBuffer: Math.max(1, limit),
    }, (error, stdout) => {
      const output = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
      const exceeded = stdoutExceededMaxBuffer(error) || output.byteLength > limit;
      if (error && !stdoutExceededMaxBuffer(error)) {
        reject(error);
        return;
      }
      const bounded = output.subarray(0, limit);
      resolvePromise({ text: decodeGitOutput(bounded, exceeded), truncated: exceeded });
    });
  });
}

function gitWithInput(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  input: Buffer,
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = execFile("git", args, { cwd, env, maxBuffer: 1024 * 1024 }, (error) => {
      if (error) reject(error);
      else resolvePromise();
    });
    // A fast Git failure can close stdin before Node finishes writing. The
    // exec callback above carries the useful process error in that case.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
}

function completeNulRecords(output: GitOutput): { records: string[]; truncated: boolean } {
  const records = output.text.split("\0");
  const incompleteTail = records.pop() ?? "";
  return {
    records,
    truncated: output.truncated || incompleteTail !== "",
  };
}

/**
 * Build a real Git patch for untracked files without touching the repository
 * index. An empty temporary index plus intent-to-add entries makes `git diff`
 * render new-file hunks, file modes, symlinks and binary markers exactly as it
 * would after `git add -N` in the user's checkout.
 */
async function untrackedGitDiff(
  cwd: string,
  maxBytes: number,
  pathspecs: readonly string[] = [],
): Promise<GitOutput> {
  const listing = completeNulRecords(await boundedGitOutput(
    [
      "-c",
      "core.quotePath=false",
      "--literal-pathspecs",
      "ls-files",
      "-z",
      "--others",
      "--exclude-standard",
      ...(pathspecs.length > 0 ? ["--", ...pathspecs] : []),
    ],
    cwd,
    maxBytes,
  ));
  // Git reports an embedded untracked repository as a directory ending in
  // `/`. It cannot be represented as a new-file patch without a commit, so do
  // not let it prevent ordinary files from being reviewed; the truncation
  // marker explicitly reports that the result is incomplete.
  const paths = listing.records.filter((entry) => !entry.endsWith("/"));
  const omittedDirectory = paths.length !== listing.records.length;
  if (paths.length === 0) {
    return { text: "", truncated: listing.truncated || omittedDirectory };
  }

  const temporaryDirectory = await mkdtemp(resolve(tmpdir(), "ff-git-diff-index-"));
  try {
    const indexPath = resolve(temporaryDirectory, "index");
    const env = { ...process.env, GIT_INDEX_FILE: indexPath };
    await execFileAsync("git", ["read-tree", "--empty"], {
      cwd,
      env,
      maxBuffer: 1024 * 1024,
    });
    await gitWithInput(
      [
        "--literal-pathspecs",
        "add",
        "--intent-to-add",
        "--sparse",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
      ],
      cwd,
      env,
      Buffer.from(`${paths.join("\0")}\0`, "utf8"),
    );
    const patch = await boundedGitOutput(
      [
        "-c",
        "core.quotePath=false",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--no-renames",
        "--",
      ],
      cwd,
      maxBytes,
      { env },
    );
    return {
      text: patch.text,
      truncated: patch.truncated || listing.truncated || omittedDirectory,
    };
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

function remainingCaptureBytes(text: string, maxBytes: number): number {
  return Math.max(0, maxBytes - Buffer.byteLength(text, "utf8"));
}

const GIT_DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color"] as const;

function gitDiffArgs(
  prefix: readonly string[],
  pathspecs: readonly string[] = [],
): string[] {
  return [
    "-c",
    "core.quotePath=false",
    "--literal-pathspecs",
    "diff",
    ...prefix,
    ...GIT_DIFF_FLAGS,
    "--",
    ...pathspecs,
  ];
}

function containedReviewPathspecs(cwd: string, paths: readonly string[]): string[] {
  const root = realpathSync.native(resolve(cwd));
  const unique = new Set<string>();
  for (const raw of paths) {
    if (!raw || raw.includes("\0")) continue;
    const lexical = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
    // Providers may report a lexical macOS /var path while the registered
    // environment is its /private/var physical identity. Resolve the nearest
    // existing parent (not the final entry, which may be a symlink or deleted)
    // before applying the containment check.
    let ancestor = dirname(lexical);
    const suffix = [basename(lexical)];
    let candidate = lexical;
    while (true) {
      try {
        candidate = resolve(realpathSync.native(ancestor), ...suffix);
        break;
      } catch {
        const parent = dirname(ancestor);
        if (parent === ancestor) break;
        suffix.unshift(basename(ancestor));
        ancestor = parent;
      }
    }
    if (!inside(root, candidate)) continue;
    unique.add(relative(root, candidate) || ".");
  }
  return [...unique].sort();
}

async function appendUntrackedDiff(
  path: string,
  stdout: string,
  truncated: boolean,
  maxJsonBytes: number,
  pathspecs: readonly string[],
): Promise<GitDiffResult> {
  let combined = stdout;
  let incomplete = truncated;
  if (!incomplete) {
    const separator = combined && !combined.endsWith("\n") ? "\n" : "";
    const suffixBudget = Math.max(
      0,
      remainingCaptureBytes(combined, maxJsonBytes) - Buffer.byteLength(separator, "utf8"),
    );
    const untracked = await untrackedGitDiff(path, suffixBudget, pathspecs);
    if (untracked.text) combined += `${separator}${untracked.text}`;
    incomplete = untracked.truncated;
  }
  return boundGitDiff(combined, incomplete, maxJsonBytes);
}

/** HEAD-to-working-tree patch, including staged, unstaged and untracked files. */
async function workingTreeGitDiff(
  path: string,
  maxJsonBytes: number,
  pathspecs: readonly string[] = [],
): Promise<GitDiffResult> {
  let stdout: string;
  let truncated = false;
  try {
    const combined = await boundedGitOutput(
      gitDiffArgs(["HEAD"], pathspecs),
      path,
      maxJsonBytes,
    );
    stdout = combined.text;
    truncated = combined.truncated;
  } catch {
    // Unborn repositories have no HEAD. Preserve the legacy fallback that
    // combines index and worktree changes without mutating either one.
    const staged = await boundedGitOutput(
      gitDiffArgs(["--cached"], pathspecs),
      path,
      maxJsonBytes,
    );
    stdout = staged.text;
    truncated = staged.truncated;
    if (!truncated) {
      const unstaged = await boundedGitOutput(
        gitDiffArgs([], pathspecs),
        path,
        remainingCaptureBytes(stdout, maxJsonBytes),
      );
      stdout += unstaged.text;
      truncated = unstaged.truncated;
    }
  }
  return appendUntrackedDiff(path, stdout, truncated, maxJsonBytes, pathspecs);
}

async function branchMergeBase(path: string, preferredRevision?: string): Promise<string> {
  if (preferredRevision && !FULL_GIT_OBJECT_ID.test(preferredRevision)) {
    throw new WorkspaceInputError("Recorded branch base revision is invalid");
  }
  const reference = preferredRevision ?? "@{upstream}";
  const output = await boundedGitOutput(["merge-base", "HEAD", reference], path, 256);
  const revision = output.text.trim();
  if (output.truncated || !FULL_GIT_OBJECT_ID.test(revision)) {
    throw new WorkspaceInputError("Git did not return a valid branch merge base");
  }
  return revision;
}

/**
 * Build one explicit, read-only review scope. Last turn is necessarily
 * best-effort until FF persists filesystem snapshots: it intersects the
 * current HEAD patch with paths reported by the latest completed tool calls.
 */
export async function gitReviewDiff(
  path: string,
  options: GitReviewDiffOptions,
  maxJsonBytes = GIT_DIFF_RESPONSE_TARGET_BYTES,
): Promise<GitReviewDiffResult> {
  try {
    if (options.scope === "last_turn") {
      const pathspecs = containedReviewPathspecs(path, options.paths ?? []);
      if (pathspecs.length === 0) {
        return { ...boundGitDiff("", false, maxJsonBytes), availability: "unavailable" };
      }
      return {
        ...await workingTreeGitDiff(path, maxJsonBytes, pathspecs),
        availability: "best_effort",
      };
    }

    if (options.scope === "unstaged") {
      const unstaged = await boundedGitOutput(gitDiffArgs([]), path, maxJsonBytes);
      return {
        ...await appendUntrackedDiff(path, unstaged.text, unstaged.truncated, maxJsonBytes, []),
        availability: "available",
      };
    }

    if (options.scope === "staged") {
      const staged = await boundedGitOutput(gitDiffArgs(["--cached"]), path, maxJsonBytes);
      return {
        ...boundGitDiff(staged.text, staged.truncated, maxJsonBytes),
        availability: "available",
      };
    }

    const baseRevision = await branchMergeBase(path, options.branchBaseRevision);
    const branch = await boundedGitOutput(
      gitDiffArgs([`${baseRevision}...HEAD`]),
      path,
      maxJsonBytes,
    );
    return {
      ...boundGitDiff(branch.text, branch.truncated, maxJsonBytes),
      availability: "available",
      baseRevision,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ...boundGitDiff(`Diff unavailable: ${detail}`, false, maxJsonBytes),
      availability: "unavailable",
    };
  }
}

/** Legacy unscoped API: preserve the combined working-tree contract verbatim. */
export async function gitDiff(path: string, maxJsonBytes = GIT_DIFF_RESPONSE_TARGET_BYTES): Promise<GitDiffResult> {
  try {
    return await workingTreeGitDiff(path, maxJsonBytes);
  } catch (error) {
    return boundGitDiff(`Diff unavailable: ${error instanceof Error ? error.message : String(error)}`, false, maxJsonBytes);
  }
}

export async function removeWorktree(projectPath: string, worktreePath: string): Promise<void> {
  const info = await stat(worktreePath).catch(() => undefined);
  if (info) {
    await execFileAsync("git", ["worktree", "remove", worktreePath], {
      cwd: projectPath,
      maxBuffer: 1024 * 1024,
    });
  }
  await execFileAsync("git", ["worktree", "prune"], { cwd: projectPath, maxBuffer: 1024 * 1024 }).catch(() => undefined);
}
