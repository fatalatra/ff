import { constants as fsConstants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

export type WorkspaceFilePreviewErrorCode =
  | "invalid_preview_path"
  | "environment_unavailable"
  | "file_unavailable"
  | "file_outside_environment"
  | "file_not_regular"
  | "file_changed"
  | "file_too_large"
  | "file_binary";

export class WorkspaceFilePreviewError extends Error {
  constructor(readonly code: WorkspaceFilePreviewErrorCode, message: string) {
    super(message);
  }
}

export interface WorkspaceFilePreview {
  path: string;
  content: string;
  byteLength: number;
}

function isInside(root: string, candidate: string): boolean {
  const suffix = relative(root, candidate);
  return suffix === "" || (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
}

/**
 * A diff path is only display data. Accept a deliberately narrow portable
 * relative-path subset before resolving it under an environment root.
 */
export function previewRelativePath(value: string): string {
  if (!value
    || value.length > 4_096
    || value.includes("\0")
    || value.includes("\\")
    || value.startsWith("/")
    || isAbsolute(value)) {
    throw new WorkspaceFilePreviewError("invalid_preview_path", "File path must be a contained relative path");
  }
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new WorkspaceFilePreviewError("invalid_preview_path", "File path must not contain traversal segments");
  }
  return value;
}

function unavailable(message: string): WorkspaceFilePreviewError {
  return new WorkspaceFilePreviewError("file_unavailable", message);
}

/**
 * Reads a small source snapshot without following a replacement symlink or
 * blocking on a FIFO. The descriptor is checked again after open, so a path
 * replacement between realpath/stat/open fails closed instead of leaking a
 * different object from the environment.
 */
export async function previewWorkspaceFile(
  environmentPath: string,
  requestedPath: string,
  maxBytes: number,
): Promise<WorkspaceFilePreview> {
  const path = previewRelativePath(requestedPath);
  const root = await realpath(environmentPath).catch(() => undefined);
  if (!root) throw new WorkspaceFilePreviewError("environment_unavailable", "The environment is no longer available");

  const lexical = resolve(root, ...path.split("/"));
  if (!isInside(root, lexical)) {
    throw new WorkspaceFilePreviewError("invalid_preview_path", "File path escapes the environment");
  }
  const canonical = await realpath(lexical).catch(() => undefined);
  if (!canonical) throw unavailable("The selected file is no longer available");
  if (!isInside(root, canonical)) {
    throw new WorkspaceFilePreviewError("file_outside_environment", "The selected file resolves outside the environment");
  }
  const before = await stat(canonical).catch(() => undefined);
  if (!before) throw unavailable("The selected file is no longer available");
  if (!before.isFile()) {
    throw new WorkspaceFilePreviewError("file_not_regular", "Only regular files can be previewed");
  }
  if (before.size > maxBytes) {
    throw new WorkspaceFilePreviewError("file_too_large", `Files larger than ${maxBytes} bytes are not previewed`);
  }

  let handle;
  try {
    // O_NONBLOCK prevents a replacement FIFO from making the HTTP handler
    // hang. O_NOFOLLOW makes a replacement final-component symlink fail.
    handle = await open(canonical, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW);
  } catch {
    throw unavailable("The selected file changed before it could be opened");
  }
  try {
    const opened = await handle.stat().catch(() => undefined);
    if (!opened) throw unavailable("The selected file changed before it could be read");
    if (!opened.isFile()) {
      throw new WorkspaceFilePreviewError("file_not_regular", "Only regular files can be previewed");
    }
    if (opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new WorkspaceFilePreviewError("file_changed", "The selected file changed before it could be read");
    }
    if (opened.size > maxBytes) {
      throw new WorkspaceFilePreviewError("file_too_large", `Files larger than ${maxBytes} bytes are not previewed`);
    }

    const buffer = Buffer.allocUnsafe(opened.size);
    let bytesRead = 0;
    // A descriptor read is allowed to be short even for a regular file. Fill
    // the bounded buffer explicitly, then reject a concurrently resized file
    // rather than presenting a partial snapshot as the complete source.
    while (bytesRead < buffer.length) {
      const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }
    const after = await handle.stat().catch(() => undefined);
    if (!after
      || !after.isFile()
      || after.dev !== opened.dev
      || after.ino !== opened.ino
      || after.size !== opened.size
      || after.mtimeMs !== opened.mtimeMs
      || after.ctimeMs !== opened.ctimeMs
      || bytesRead !== opened.size) {
      throw new WorkspaceFilePreviewError("file_changed", "The selected file changed while it was being read");
    }
    const snapshot = buffer;
    if (snapshot.includes(0)) {
      throw new WorkspaceFilePreviewError("file_binary", "Binary files are not previewed");
    }
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(snapshot);
    } catch {
      throw new WorkspaceFilePreviewError("file_binary", "Only UTF-8 text files can be previewed");
    }
    return { path, content, byteLength: snapshot.byteLength };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
