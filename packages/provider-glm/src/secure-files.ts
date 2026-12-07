import { constants as fsConstants, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";

const READ_CHUNK_BYTES = 64 * 1024;
const NO_FOLLOW = fsConstants.O_NOFOLLOW ?? 0;

export type FileToolSecurityCheckpoint =
  | "read_file:resolved"
  | "read_file:opened"
  | "read_file:before_return"
  | "write_file:resolved"
  | "write_file:before_temp_open"
  | "write_file:before_commit"
  | "apply_patch:resolved"
  | "apply_patch:opened"
  | "apply_patch:before_temp_open"
  | "apply_patch:before_commit";

export interface FileToolSecurityCheckpointContext {
  targetPath: string;
  tempPath?: string;
}

type FileToolSecurityHook = (
  checkpoint: FileToolSecurityCheckpoint,
  context: FileToolSecurityCheckpointContext,
) => void | Promise<void>;

let fileToolSecurityHook: FileToolSecurityHook | undefined;

/**
 * A deterministic race seam for adversarial tests. Production code never
 * installs a hook. The returned disposer restores the previous hook and is
 * identity-guarded so an older test cannot clear a newer hook.
 */
export function setFileToolSecurityHookForTests(hook: FileToolSecurityHook): () => void {
  const previous = fileToolSecurityHook;
  fileToolSecurityHook = hook;
  return () => {
    if (fileToolSecurityHook === hook) fileToolSecurityHook = previous;
  };
}

interface ResolvedFilePath {
  workspace: string;
  parent: string;
  parentIdentity: Stats;
  target: string;
}

interface ExistingTarget {
  kind: "existing";
  handle: FileHandle;
  identity: Stats;
  handleClosed: boolean;
}

interface MissingTarget {
  kind: "missing";
}

type TargetState = ExistingTarget | MissingTarget;

/**
 * Portable Node cannot bind path operations to an already-open directory file
 * descriptor (`openat(2)`/`renameat2(2)` are not exposed). These helpers close
 * the exploitable final-component gap with O_NOFOLLOW and hold existing files
 * open while validating device/inode identity. Every pathname mutation is
 * bracketed by canonical-parent and inode checks, and writes use a private,
 * fsynced temporary file plus atomic rename.
 *
 * A hostile same-user process can still swap an ancestor in the final syscall
 * window between revalidation and open/rename. Eliminating that residual race
 * requires a native openat/openat2 helper (or an OS sandbox). On any observable
 * swap these helpers fail closed and never return file contents.
 */

export async function secureReadUtf8(
  cwd: string,
  candidate: string,
  maxBytes: number,
): Promise<{ filePath: string; text: string }> {
  const resolved = await resolveFilePath(cwd, candidate, false);
  await checkpoint("read_file:resolved", resolved.target);
  const existing = await openExistingTarget(resolved, candidate, maxBytes);
  try {
    await checkpoint("read_file:opened", resolved.target);
    await validateExistingTarget(resolved, existing, true);
    const contents = await readHandleBounded(existing.handle, maxBytes);
    await checkpoint("read_file:before_return", resolved.target);
    await validateExistingTarget(resolved, existing, true);
    return { filePath: resolved.target, text: contents.toString("utf8") };
  } finally {
    await closeExistingTarget(existing);
  }
}

/**
 * Descriptor-backed bounded byte read for attachments. Unlike read_file, a
 * larger regular file is allowed and reported as truncated by the caller.
 */
export async function secureReadBytes(
  cwd: string,
  candidate: string,
  maxBytes: number,
): Promise<{ filePath: string; contents: Buffer; size: number }> {
  const resolved = await resolveFilePath(cwd, candidate, false);
  await checkpoint("read_file:resolved", resolved.target);
  const existing = await openExistingTarget(resolved, candidate, maxBytes, true);
  try {
    await checkpoint("read_file:opened", resolved.target);
    await validateExistingTarget(resolved, existing, true);
    const contents = await readHandleBounded(existing.handle, maxBytes, true);
    await checkpoint("read_file:before_return", resolved.target);
    await validateExistingTarget(resolved, existing, true);
    return { filePath: resolved.target, contents, size: existing.identity.size };
  } finally {
    await closeExistingTarget(existing);
  }
}

export async function secureWriteUtf8(
  cwd: string,
  candidate: string,
  content: string,
): Promise<string> {
  const resolved = await resolveFilePath(cwd, candidate, true);
  await checkpoint("write_file:resolved", resolved.target);
  const target = await captureTargetState(resolved, candidate);
  try {
    await replaceTargetAtomically(resolved, target, Buffer.from(content, "utf8"), "write_file");
    return resolved.target;
  } finally {
    if (target.kind === "existing") await closeExistingTarget(target);
  }
}

export async function securePatchUtf8(
  cwd: string,
  candidate: string,
  maxBytes: number,
  transform: (original: string) => string,
): Promise<{ filePath: string; original: string; updated: string }> {
  const resolved = await resolveFilePath(cwd, candidate, false);
  await checkpoint("apply_patch:resolved", resolved.target);
  const target = await openExistingTarget(resolved, candidate, maxBytes);
  try {
    await checkpoint("apply_patch:opened", resolved.target);
    await validateExistingTarget(resolved, target, true);
    const original = (await readHandleBounded(target.handle, maxBytes)).toString("utf8");
    await validateExistingTarget(resolved, target, true);
    const updated = transform(original);
    const updatedContents = Buffer.from(updated, "utf8");
    if (updatedContents.byteLength > maxBytes) {
      throw new Error(`Updated file exceeds ${maxBytes} bytes`);
    }
    await replaceTargetAtomically(resolved, target, updatedContents, "apply_patch");
    return { filePath: resolved.target, original, updated };
  } finally {
    await closeExistingTarget(target);
  }
}

async function resolveFilePath(
  cwd: string,
  candidate: string,
  createParent: boolean,
): Promise<ResolvedFilePath> {
  if (candidate.includes("\0")) throw new Error("Path contains a NUL byte");
  const workspace = await realpath(cwd);
  const suppliedWorkspace = path.resolve(cwd);
  const suppliedTarget = path.resolve(suppliedWorkspace, candidate);
  const suppliedRelative = path.relative(suppliedWorkspace, suppliedTarget);
  // macOS exposes canonical aliases such as /var -> /private/var. Preserve an
  // absolute path that is lexically inside the caller's cwd by rebuilding it
  // below the canonical workspace before enforcing containment.
  const lexicalTarget = path.isAbsolute(candidate) && isRelativeInside(suppliedRelative)
    ? path.resolve(workspace, suppliedRelative)
    : path.resolve(workspace, candidate);
  ensureWithin(workspace, lexicalTarget);
  if (lexicalTarget === workspace) throw new Error("The workspace root is not a file");

  const lexicalParent = path.dirname(lexicalTarget);
  if (createParent) await ensureParentDirectories(workspace, lexicalParent);
  const parent = await realpath(lexicalParent);
  ensureWithin(workspace, parent);
  const target = path.join(parent, path.basename(lexicalTarget));
  ensureWithin(workspace, target);
  const parentIdentity = await lstat(parent);
  if (parentIdentity.isSymbolicLink() || !parentIdentity.isDirectory()) {
    throw new Error(`Parent of ${candidate} is not a stable directory`);
  }
  return { workspace, parent, parentIdentity, target };
}

async function openExistingTarget(
  resolved: ResolvedFilePath,
  displayPath: string,
  maxBytes: number,
  allowTruncation = false,
): Promise<ExistingTarget> {
  const beforeOpen = await lstat(resolved.target);
  assertRegularNonSymlink(beforeOpen, displayPath);

  let handle: FileHandle;
  try {
    handle = await open(resolved.target, fsConstants.O_RDONLY | NO_FOLLOW);
  } catch (error) {
    if (isSymlinkOpenError(error)) throw new Error(`Symbolic links are not allowed: ${displayPath}`);
    throw error;
  }

  try {
    const identity = await handle.stat();
    assertRegularNonSymlink(identity, displayPath);
    if (!allowTruncation && identity.size > maxBytes) {
      throw new Error(`File is too large to read (${identity.size} bytes; limit ${maxBytes})`);
    }
    const existing: ExistingTarget = { kind: "existing", handle, identity, handleClosed: false };
    await validateExistingTarget(resolved, existing, true);
    return existing;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function captureTargetState(
  resolved: ResolvedFilePath,
  displayPath: string,
): Promise<TargetState> {
  try {
    const target = await lstat(resolved.target);
    assertRegularNonSymlink(target, displayPath);
  } catch (error) {
    if (isMissing(error)) {
      await validateParent(resolved);
      return { kind: "missing" };
    }
    throw error;
  }

  let handle: FileHandle;
  try {
    handle = await open(resolved.target, fsConstants.O_RDONLY | NO_FOLLOW);
  } catch (error) {
    if (isSymlinkOpenError(error)) throw new Error(`Symbolic links are not allowed: ${displayPath}`);
    throw error;
  }
  try {
    const identity = await handle.stat();
    assertRegularNonSymlink(identity, displayPath);
    const existing: ExistingTarget = { kind: "existing", handle, identity, handleClosed: false };
    await validateExistingTarget(resolved, existing, true);
    return existing;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function replaceTargetAtomically(
  resolved: ResolvedFilePath,
  expectedTarget: TargetState,
  contents: Buffer,
  operation: "write_file" | "apply_patch",
): Promise<void> {
  await checkpoint(`${operation}:before_temp_open`, resolved.target);
  await validateParent(resolved);
  await validateTargetState(resolved, expectedTarget);

  const tempPath = path.join(
    resolved.parent,
    `.ff-${path.basename(resolved.target)}-${process.pid}-${randomUUID()}.tmp`,
  );
  let tempHandle: FileHandle | undefined;
  let tempIdentity: Stats | undefined;
  let renamed = false;
  try {
    tempHandle = await open(
      tempPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NO_FOLLOW,
      expectedTarget.kind === "existing" ? expectedTarget.identity.mode & 0o777 : 0o666,
    );
    if (expectedTarget.kind === "existing") {
      await tempHandle.chmod(expectedTarget.identity.mode & 0o777);
    }
    tempIdentity = await tempHandle.stat();
    await validateOpenPath(resolved, tempPath, tempHandle, tempIdentity, true);
    await tempHandle.writeFile(contents);
    await tempHandle.sync();
    tempIdentity = await tempHandle.stat();
    if (!tempIdentity.isFile() || tempIdentity.size !== contents.byteLength) {
      throw new Error("Atomic write temporary file did not retain the expected contents");
    }
    await validateOpenPath(resolved, tempPath, tempHandle, tempIdentity, true);

    await checkpoint(`${operation}:before_commit`, resolved.target, tempPath);
    await validateParent(resolved);
    await validateTargetState(resolved, expectedTarget);
    await validateOpenPath(resolved, tempPath, tempHandle, tempIdentity, true);

    // Windows does not allow replacing a destination while either file has an
    // open handle. POSIX keeps both handles live across rename for stronger
    // identity guarantees.
    if (process.platform === "win32") {
      await tempHandle.close();
      tempHandle = undefined;
      if (expectedTarget.kind === "existing") await closeExistingTarget(expectedTarget);
      await validateClosedPath(resolved, tempPath, tempIdentity, true);
      await validateClosedTargetState(resolved, expectedTarget);
    }

    await rename(tempPath, resolved.target);
    renamed = true;
    await validateParent(resolved);
    await validateClosedPath(resolved, resolved.target, tempIdentity, false);
    await syncDirectoryBestEffort(resolved);
  } finally {
    if (tempHandle) await tempHandle.close().catch(() => undefined);
    if (!renamed && tempIdentity) await unlinkIfStillOwned(resolved, tempPath, tempIdentity);
  }
}

async function ensureParentDirectories(workspace: string, lexicalParent: string): Promise<void> {
  const relativeParent = path.relative(workspace, lexicalParent);
  ensureWithin(workspace, lexicalParent);
  let current = workspace;
  for (const component of relativeParent.split(path.sep).filter(Boolean)) {
    await validateDirectoryPath(workspace, current);
    const next = path.join(current, component);
    try {
      const existing = await lstat(next);
      if (existing.isSymbolicLink()) {
        throw new Error(`Symbolic-link parent directories are not allowed for writes: ${next}`);
      }
      if (!existing.isDirectory()) throw new Error(`Parent path is not a directory: ${next}`);
    } catch (error) {
      if (!isMissing(error)) throw error;
      // Revalidate immediately before and after the pathname mutation. Node has
      // no mkdirat binding, so a native helper is required to remove the tiny
      // remaining syscall window against a hostile same-user process.
      await validateDirectoryPath(workspace, current);
      await mkdir(next);
      await validateDirectoryPath(workspace, next);
    }
    current = next;
  }
}

async function validateDirectoryPath(workspace: string, directory: string): Promise<void> {
  const actual = await realpath(directory);
  ensureWithin(workspace, actual);
  if (path.normalize(actual) !== path.normalize(directory)) {
    throw new Error(`Symbolic-link parent directories are not allowed for writes: ${directory}`);
  }
  const identity = await lstat(directory);
  if (identity.isSymbolicLink() || !identity.isDirectory()) {
    throw new Error(`Parent path is not a stable directory: ${directory}`);
  }
}

async function readHandleBounded(
  handle: FileHandle,
  maxBytes: number,
  allowTruncation = false,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let position = 0;
  const readLimit = maxBytes + (allowTruncation ? 0 : 1);
  while (position < readLimit) {
    const remaining = readLimit - position;
    const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, remaining));
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, position);
    if (bytesRead === 0) break;
    chunks.push(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  if (position > maxBytes) {
    throw new Error(`File is too large to read (more than ${maxBytes} bytes; limit ${maxBytes})`);
  }
  return Buffer.concat(chunks, position);
}

function isRelativeInside(relativePath: string): boolean {
  return relativePath === ""
    || (!relativePath.startsWith(`..${path.sep}`) && relativePath !== ".." && !path.isAbsolute(relativePath));
}

async function validateTargetState(resolved: ResolvedFilePath, target: TargetState): Promise<void> {
  if (target.kind === "existing") {
    if (target.handleClosed) {
      await validateClosedTargetState(resolved, target);
      return;
    }
    await validateExistingTarget(resolved, target, true);
    return;
  }
  try {
    await lstat(resolved.target);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  throw new Error("Target changed while the file operation was in progress");
}

async function validateClosedTargetState(
  resolved: ResolvedFilePath,
  target: TargetState,
): Promise<void> {
  if (target.kind === "missing") {
    await validateTargetState(resolved, target);
    return;
  }
  await validateClosedPath(resolved, resolved.target, target.identity, true);
}

async function validateExistingTarget(
  resolved: ResolvedFilePath,
  target: ExistingTarget,
  requireStableVersion: boolean,
): Promise<void> {
  if (target.handleClosed) throw new Error("File handle closed before validation");
  await validateParent(resolved);
  const currentHandleIdentity = await target.handle.stat();
  if (!sameFileIdentity(target.identity, currentHandleIdentity)) {
    throw new Error("Open file identity changed while the file operation was in progress");
  }
  if (requireStableVersion && !sameFileVersion(target.identity, currentHandleIdentity)) {
    throw new Error("File changed while the file operation was in progress");
  }
  await validateOpenPath(resolved, resolved.target, target.handle, currentHandleIdentity, requireStableVersion);
}

async function closeExistingTarget(target: ExistingTarget): Promise<void> {
  if (target.handleClosed) return;
  target.handleClosed = true;
  await target.handle.close();
}

async function validateOpenPath(
  resolved: ResolvedFilePath,
  filePath: string,
  handle: FileHandle,
  expected: Stats,
  requireStableVersion: boolean,
): Promise<void> {
  const handleIdentity = await handle.stat();
  if (!sameFileIdentity(expected, handleIdentity)) {
    throw new Error("Open file no longer has the expected identity");
  }
  if (requireStableVersion && !sameFileVersion(expected, handleIdentity)) {
    throw new Error("Open file changed while the file operation was in progress");
  }
  await validateClosedPath(resolved, filePath, handleIdentity, requireStableVersion);
}

async function validateClosedPath(
  resolved: ResolvedFilePath,
  filePath: string,
  expected: Stats,
  requireStableVersion: boolean,
): Promise<void> {
  const actualPath = await realpath(filePath);
  ensureWithin(resolved.workspace, actualPath);
  if (!sameCanonicalPath(actualPath, filePath)) {
    throw new Error("Path changed while the file operation was in progress");
  }
  const current = await lstat(filePath);
  assertRegularNonSymlink(current, filePath);
  if (!sameFileIdentity(expected, current)) {
    throw new Error("Path now refers to a different file");
  }
  if (requireStableVersion && !sameFileVersion(expected, current)) {
    throw new Error("File changed while the file operation was in progress");
  }
}

async function validateParent(resolved: ResolvedFilePath): Promise<void> {
  const actualParent = await realpath(resolved.parent);
  ensureWithin(resolved.workspace, actualParent);
  if (!sameCanonicalPath(actualParent, resolved.parent)) {
    throw new Error("Parent directory changed while the file operation was in progress");
  }
  const current = await lstat(resolved.parent);
  if (!current.isDirectory() || current.isSymbolicLink() || !sameFileIdentity(resolved.parentIdentity, current)) {
    throw new Error("Parent directory identity changed while the file operation was in progress");
  }
}

async function unlinkIfStillOwned(
  resolved: ResolvedFilePath,
  tempPath: string,
  expected: Stats,
): Promise<void> {
  try {
    await validateParent(resolved);
    await validateClosedPath(resolved, tempPath, expected, false);
    await unlink(tempPath);
  } catch {
    // If ownership cannot be proven, leaking our randomized temp file is safer
    // than unlinking a path an attacker may have replaced.
  }
}

async function syncDirectoryBestEffort(resolved: ResolvedFilePath): Promise<void> {
  if (process.platform === "win32") return;
  const directory = await open(
    resolved.parent,
    fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | NO_FOLLOW,
  );
  try {
    const identity = await directory.stat();
    if (!sameFileIdentity(resolved.parentIdentity, identity)) {
      throw new Error("Parent directory identity changed before durability sync");
    }
    try {
      await directory.sync();
    } catch (error) {
      if (!hasCode(error, "EINVAL") && !hasCode(error, "ENOTSUP") && !hasCode(error, "EOPNOTSUPP")) throw error;
    }
  } finally {
    await directory.close();
  }
}

function assertRegularNonSymlink(file: Stats, displayPath: string): void {
  if (file.isSymbolicLink()) throw new Error(`Symbolic links are not allowed: ${displayPath}`);
  if (!file.isFile()) throw new Error(`${displayPath} is not a regular file`);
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

function sameCanonicalPath(left: string, right: string): boolean {
  const normalizedLeft = path.normalize(left);
  const normalizedRight = path.normalize(right);
  if (process.platform === "win32" || process.platform === "darwin") {
    return normalizedLeft.toLocaleLowerCase("en-US") === normalizedRight.toLocaleLowerCase("en-US");
  }
  return normalizedLeft === normalizedRight;
}

function ensureWithin(workspace: string, candidate: string): void {
  const relative = path.relative(workspace, candidate);
  if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) return;
  throw new Error(`Path escapes the workspace: ${candidate}`);
}

async function checkpoint(
  name: FileToolSecurityCheckpoint,
  targetPath: string,
  tempPath?: string,
): Promise<void> {
  if (!fileToolSecurityHook) return;
  await fileToolSecurityHook(name, { targetPath, tempPath });
}

function isMissing(error: unknown): boolean {
  return hasCode(error, "ENOENT");
}

function isSymlinkOpenError(error: unknown): boolean {
  return hasCode(error, "ELOOP") || hasCode(error, "EMLINK");
}

function hasCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}
