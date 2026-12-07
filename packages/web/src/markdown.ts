export interface MarkdownListItem {
  text: string;
  children: MarkdownListBlock[];
}

export interface MarkdownListBlock {
  type: "list";
  ordered: boolean;
  start?: number;
  items: MarkdownListItem[];
}

export type MarkdownBlock =
  | { type: "code"; language?: string; code: string }
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: "paragraph"; lines: string[] }
  | MarkdownListBlock
  | { type: "blockquote"; blocks: MarkdownBlock[] }
  | { type: "table"; headers: string[]; rows: string[][] };

export type MarkdownInlineToken =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "strong"; text: string }
  | { type: "link"; text: string; href?: string };

interface ListLine {
  indent: number;
  ordered: boolean;
  start?: number;
  text: string;
}

const MAX_MARKDOWN_NESTING = 24;

function listLine(line: string): ListLine | undefined {
  const match = /^(\s*)([-+*]|\d+[.)])\s+(.+)$/.exec(line);
  if (!match) return undefined;
  const marker = match[2]!;
  const ordered = /^\d/.test(marker);
  return {
    indent: match[1]!.replace(/\t/g, "    ").length,
    ordered,
    start: ordered ? Number.parseInt(marker, 10) : undefined,
    text: match[3]!,
  };
}

function parseList(lines: string[], startIndex: number, baseIndent: number, depth = 0): { block: MarkdownListBlock; nextIndex: number } {
  const first = listLine(lines[startIndex] ?? "")!;
  const block: MarkdownListBlock = {
    type: "list",
    ordered: first.ordered,
    start: first.ordered ? first.start : undefined,
    items: [],
  };
  let index = startIndex;
  while (index < lines.length) {
    const current = listLine(lines[index]!);
    if (!current || current.indent < baseIndent) break;
    if (current.indent > baseIndent) {
      const parent = block.items.at(-1);
      if (!parent) break;
      if (depth >= MAX_MARKDOWN_NESTING) {
        const lastChild = parent.children.at(-1);
        if (lastChild && lastChild.ordered === current.ordered) lastChild.items.push({ text: current.text, children: [] });
        else parent.children.push({ type: "list", ordered: current.ordered, start: current.start, items: [{ text: current.text, children: [] }] });
        index += 1;
      } else {
        const nested = parseList(lines, index, current.indent, depth + 1);
        parent.children.push(nested.block);
        index = nested.nextIndex;
      }
      continue;
    }
    if (current.ordered !== block.ordered) break;
    block.items.push({ text: current.text, children: [] });
    index += 1;
  }
  return { block, nextIndex: index };
}

function splitTableRow(line: string): string[] {
  let value = line.trim();
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|")) value = value.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  let escaped = false;
  for (const character of value) {
    if (escaped) {
      cell += character;
      escaped = false;
    } else if (character === "\\") {
      escaped = true;
    } else if (character === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += character;
    }
  }
  if (escaped) cell += "\\";
  cells.push(cell.trim());
  return cells;
}

function isTableStart(lines: string[], index: number): boolean {
  if (!lines[index]?.includes("|") || !lines[index + 1]?.includes("|")) return false;
  const separators = splitTableRow(lines[index + 1]!);
  return separators.length > 0 && separators.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index] ?? "";
  return /^ {0,3}(`{3,}|~{3,})/.test(line)
    || /^ {0,3}#{1,6}\s+/.test(line)
    || /^\s*>/.test(line)
    || Boolean(listLine(line))
    || isTableStart(lines, index);
}

/** A deliberately small GFM subset. Raw HTML is never interpreted; renderers
 * receive plain strings, which React escapes before inserting them into DOM. */
function parseMarkdownBlocksAtDepth(markdown: string, depth: number): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const fence = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)?.*$/.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const code: string[] = [];
      index += 1;
      const closing = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
      while (index < lines.length && !closing.test(lines[index]!)) {
        code.push(lines[index]!);
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ type: "code", language: fence[2] || undefined, code: code.join("\n") });
      continue;
    }

    const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      // GFM closing hashes count as syntax only when separated by whitespace;
      // language names such as C# and ordinary tag# suffixes stay intact.
      const text = heading[2]!.replace(/\s+#+\s*$/, "");
      blocks.push({ type: "heading", level: heading[1]!.length as 1 | 2 | 3 | 4 | 5 | 6, text });
      index += 1;
      continue;
    }

    const firstListLine = listLine(line);
    if (firstListLine) {
      const parsed = parseList(lines, index, firstListLine.indent);
      blocks.push(parsed.block);
      index = parsed.nextIndex;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const quoteLines: string[] = [];
      while (index < lines.length) {
        const quote = /^\s*> ?(.*)$/.exec(lines[index]!);
        if (!quote) break;
        quoteLines.push(quote[1]!);
        index += 1;
      }
      blocks.push({
        type: "blockquote",
        blocks: depth >= MAX_MARKDOWN_NESTING
          ? [{ type: "paragraph", lines: quoteLines }]
          : parseMarkdownBlocksAtDepth(quoteLines.join("\n"), depth + 1),
      });
      continue;
    }

    if (isTableStart(lines, index)) {
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && lines[index]!.includes("|") && lines[index]!.trim()) {
        const cells = splitTableRow(lines[index]!);
        rows.push(headers.map((_, cellIndex) => cells[cellIndex] ?? ""));
        index += 1;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length && lines[index]!.trim() && !isBlockStart(lines, index)) {
      paragraph.push(lines[index]!);
      index += 1;
    }
    // Defensive progress for an unsupported construct accidentally classified
    // as a block start. It remains visible as escaped text.
    if (!paragraph.length) {
      paragraph.push(line);
      index += 1;
    }
    blocks.push({ type: "paragraph", lines: paragraph });
  }
  return blocks;
}

export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  return parseMarkdownBlocksAtDepth(markdown, 0);
}

export function safeMarkdownHref(rawHref: string): string | undefined {
  const href = rawHref.trim();
  if (!href || /[\u0000-\u001f\u007f]/.test(href)) return undefined;
  if (href.startsWith("#")) return href;
  if (/^\/(?!\/)/.test(href) || /^\.\.?\//.test(href)) return href;
  if (/^mailto:[^\s@]+@[^\s@]+$/i.test(href)) return href;
  if (/^https?:\/\//i.test(href)) {
    try {
      const url = new URL(href);
      return url.protocol === "http:" || url.protocol === "https:" ? href : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export interface LocalMarkdownTarget {
  path: string;
  line?: number;
  column?: number;
}

/** Separate common editor line suffixes from a local filesystem pathname. */
export function localMarkdownTarget(href: string): LocalMarkdownTarget | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(href);
  } catch {
    return undefined;
  }
  if (!(decoded.startsWith("/") || decoded.startsWith("./") || decoded.startsWith("../"))) return undefined;

  let path = decoded;
  let line: number | undefined;
  let column: number | undefined;
  const hashLocation = path.match(/#L(\d+)(?:C(\d+))?$/u);
  const colonLocation = hashLocation ? undefined : path.match(/:(\d+)(?::(\d+))?$/u);
  const location = hashLocation ?? colonLocation;
  if (location) {
    path = path.slice(0, -location[0].length);
    line = Number(location[1]);
    column = location[2] === undefined ? undefined : Number(location[2]);
  }
  if (!path || /[\u0000-\u001f\u007f]/u.test(path)) return undefined;
  return { path, line, column };
}

export function parseMarkdownInline(text: string): MarkdownInlineToken[] {
  const tokens: MarkdownInlineToken[] = [];
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[([^\]\n]+)\]\(([^)\s]+)\))/g;
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > cursor) tokens.push({ type: "text", text: text.slice(cursor, index) });
    const value = match[0];
    if (value.startsWith("`")) tokens.push({ type: "code", text: value.slice(1, -1) });
    else if (value.startsWith("**")) tokens.push({ type: "strong", text: value.slice(2, -2) });
    else tokens.push({ type: "link", text: match[2]!, href: safeMarkdownHref(match[3]!) });
    cursor = index + value.length;
  }
  if (cursor < text.length) tokens.push({ type: "text", text: text.slice(cursor) });
  return tokens;
}
