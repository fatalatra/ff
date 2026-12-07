export type DiffLineKind = "meta" | "hunk" | "addition" | "deletion" | "context";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  /** Stable inside one exact patch; consumers must treat a missing anchor after refresh as stale. */
  anchor: string;
  oldLine?: number;
  newLine?: number;
}

export interface DiffFile {
  path: string;
  previousPath?: string;
  additions: number;
  deletions: number;
  untracked: boolean;
  lines: DiffLine[];
}

function lineKind(line: string): DiffLineKind {
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+") && !line.startsWith("+++")) return "addition";
  if (line.startsWith("-") && !line.startsWith("---")) return "deletion";
  if (
    line.startsWith("diff --git") ||
    line.startsWith("index ") ||
    line.startsWith("--- ") ||
    line.startsWith("+++ ") ||
    line.startsWith("new file mode") ||
    line.startsWith("deleted file mode") ||
    line.startsWith("similarity index") ||
    line.startsWith("rename from") ||
    line.startsWith("rename to") ||
    line === "\\ No newline at end of file"
  ) return "meta";
  return "context";
}

function contentHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function lineAnchor(kind: DiffLineKind, text: string, hunk: string, oldLine?: number, newLine?: number): string {
  return [kind, oldLine ?? "-", newLine ?? "-", contentHash(hunk), contentHash(text)].join(":");
}

export function parseUnifiedDiff(source: string): DiffFile[] {
  const files: DiffFile[] = [];
  let current: DiffFile | undefined;
  let untracked = false;
  let currentHunk = "header";
  let oldLine: number | undefined;
  let newLine: number | undefined;

  for (const line of source.split(/\r?\n/u)) {
    if (line === "Untracked files:") {
      untracked = true;
      current = undefined;
      continue;
    }

    if (untracked) {
      const path = line.trim();
      if (path) files.push({ path, additions: 0, deletions: 0, untracked: true, lines: [] });
      continue;
    }

    const header = /^diff --git a\/(.+) b\/(.+)$/u.exec(line);
    if (header?.[2]) {
      currentHunk = "header";
      oldLine = undefined;
      newLine = undefined;
      current = {
        path: header[2],
        ...(header[1] !== header[2] ? { previousPath: header[1] } : {}),
        additions: 0,
        deletions: 0,
        untracked: false,
        lines: [{ kind: "meta", text: line, anchor: lineAnchor("meta", line, currentHunk) }],
      };
      files.push(current);
      continue;
    }

    if (!current) continue;
    const kind = lineKind(line);
    if (line.startsWith("new file mode")) current.untracked = true;
    if (kind === "addition") current.additions++;
    if (kind === "deletion") current.deletions++;
    if (kind === "hunk") {
      currentHunk = line;
      const coordinates = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line);
      oldLine = coordinates?.[1] ? Number.parseInt(coordinates[1], 10) : undefined;
      newLine = coordinates?.[2] ? Number.parseInt(coordinates[2], 10) : undefined;
      current.lines.push({ kind, text: line, anchor: lineAnchor(kind, line, currentHunk) });
      continue;
    }

    const lineOld = kind === "addition" || kind === "meta" ? undefined : oldLine;
    const lineNew = kind === "deletion" || kind === "meta" ? undefined : newLine;
    current.lines.push({
      kind,
      text: line,
      anchor: lineAnchor(kind, line, currentHunk, lineOld, lineNew),
      ...(lineOld !== undefined ? { oldLine: lineOld } : {}),
      ...(lineNew !== undefined ? { newLine: lineNew } : {}),
    });
    if (kind === "deletion" || kind === "context") {
      if (oldLine !== undefined) oldLine++;
    }
    if (kind === "addition" || kind === "context") {
      if (newLine !== undefined) newLine++;
    }
  }

  return files;
}

export function diffTotals(files: readonly DiffFile[]): { additions: number; deletions: number } {
  return files.reduce(
    (total, file) => ({
      additions: total.additions + file.additions,
      deletions: total.deletions + file.deletions,
    }),
    { additions: 0, deletions: 0 },
  );
}
