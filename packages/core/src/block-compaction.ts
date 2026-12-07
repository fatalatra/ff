import type { ContentBlock } from "@ff/shared";

export function jsonBytes(value: unknown): number {
  const serialized = JSON.stringify(value);
  return Buffer.byteLength(serialized ?? "null", "utf8");
}

export function jsonBytesOrInfinity(value: unknown): number {
  try {
    return jsonBytes(value);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function boundedJsonString(
  value: string,
  maxBytes: number,
  keep: "start" | "end" = "start",
): string {
  if (jsonBytes(value) <= maxBytes) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = keep === "end" ? value.slice(value.length - middle) : value.slice(0, middle);
    if (jsonBytes(candidate) <= maxBytes) low = middle;
    else high = middle - 1;
  }
  if (keep === "end") {
    let start = Math.max(0, value.length - low);
    if (start < value.length && /[\uDC00-\uDFFF]/u.test(value[start]!)) start += 1;
    return value.slice(start);
  }
  let end = low;
  if (end > 0 && /[\uD800-\uDBFF]/u.test(value[end - 1]!)) end -= 1;
  return value.slice(0, end);
}

function boundedJsonValue(value: unknown, maxBytes: number): unknown {
  try {
    if (jsonBytes(value) <= maxBytes) return value;
    const serialized = JSON.stringify(value);
    return `${boundedJsonString(serialized, Math.max(2, maxBytes - 32))}…[сокращено]`;
  } catch {
    return "[Невозможно сериализовать входные данные]";
  }
}

/**
 * Pure semantic compaction shared by persistence and wire boundaries. It keeps
 * newest answer text first, retains terminal tool identity/status, deprioritizes
 * reasoning, and measures the actual escaped UTF-8 JSON representation.
 */
export function compactContentBlocks(
  blocks: readonly ContentBlock[],
  maxBytes: number,
  diagnostic: string,
): ContentBlock[] {
  const toolIndexes = blocks.flatMap((block, index) => block.type === "tool_call" ? [index] : []).slice(-256);
  const textIndexes = blocks.flatMap((block, index) => block.type === "text" ? [index] : []).slice(-64);
  const thinkingIndexes = blocks.flatMap((block, index) => block.type === "thinking" ? [index] : []).slice(-16);
  const errorIndexes = blocks.flatMap((block, index) => block.type === "error" ? [index] : []).slice(-32);
  const selected = new Set([...toolIndexes, ...textIndexes, ...thinkingIndexes, ...errorIndexes]);
  const selectedBlocks = blocks.filter((_block, index) => selected.has(index));
  const result = blocks.flatMap((block, index): ContentBlock[] => {
    if (!selected.has(index)) return [];
    if (block.type === "text" || block.type === "thinking") return [{ type: block.type, text: "" }];
    if (block.type === "error") {
      return [{ type: "error", message: boundedJsonString(block.message, 4_098) }];
    }
    return [{
      type: "tool_call",
      id: block.id,
      name: boundedJsonString(block.name, 514),
      title: block.title === undefined ? undefined : boundedJsonString(block.title, 514),
      input: boundedJsonValue(block.input, 1_026),
      status: block.status,
      output: block.output === undefined ? undefined : boundedJsonString(block.output, 2_050, "end"),
      locations: block.locations?.slice(0, 4).map((location) => boundedJsonString(location, 514)),
    }];
  });
  result.push({
    type: "error",
    message: selected.size < blocks.length ? `${diagnostic} Часть старых блоков также скрыта.` : diagnostic,
  });

  if (jsonBytesOrInfinity(result) > maxBytes) {
    for (const block of result) {
      if (block.type !== "tool_call") continue;
      block.title = undefined;
      block.input = "[сокращено]";
      block.output = undefined;
      block.locations = undefined;
      block.name = boundedJsonString(block.name, 130);
    }
  }

  let remaining = Math.max(0, maxBytes - jsonBytesOrInfinity(result) - 512);
  const thinkingReserve = Math.min(64 * 1024, Math.floor(remaining / 8));
  let textRemaining = remaining - thinkingReserve;
  for (let index = result.length - 1; index >= 0 && textRemaining > 2; index--) {
    const target = result[index]!;
    if (target.type !== "text") continue;
    const source = selectedBlocks[index];
    if (!source || source.type !== "text") continue;
    const before = jsonBytes(result);
    target.text = boundedJsonString(source.text, textRemaining + 2, "end");
    const consumed = Math.max(0, jsonBytes(result) - before);
    textRemaining = Math.max(0, textRemaining - consumed);
    remaining = Math.max(0, remaining - consumed);
  }
  let thinkingRemaining = Math.min(thinkingReserve + textRemaining, remaining);
  for (let index = result.length - 1; index >= 0 && thinkingRemaining > 2; index--) {
    const target = result[index]!;
    if (target.type !== "thinking") continue;
    const source = selectedBlocks[index];
    if (!source || source.type !== "thinking") continue;
    const before = jsonBytes(result);
    target.text = boundedJsonString(source.text, thinkingRemaining + 2, "end");
    const consumed = Math.max(0, jsonBytes(result) - before);
    thinkingRemaining = Math.max(0, thinkingRemaining - consumed);
  }

  if (jsonBytesOrInfinity(result) <= maxBytes) return result;
  return [{ type: "error", message: boundedJsonString(diagnostic, Math.max(2, maxBytes - 16)) }];
}
