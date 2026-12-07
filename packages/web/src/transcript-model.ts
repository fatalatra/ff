import type { ContentBlock, ThinkingBlock, ToolCallBlock } from "@ff/shared";

export type ActivityBlock = ToolCallBlock | ThinkingBlock;

export interface ActivitySummary {
  tools: number;
  failed: number;
  denied: number;
  running: number;
  pending: number;
  thinking: number;
}

export type TranscriptSegment =
  | { type: "content"; key: string; block: Exclude<ContentBlock, ActivityBlock> }
  | { type: "activity"; key: string; blocks: readonly ActivityBlock[]; summary: ActivitySummary };

/** Present adjacent work as a run without changing the underlying transcript. */
export function projectTranscript(blocks: readonly ContentBlock[]): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  let run: { type: "activity"; key: string; blocks: ActivityBlock[]; summary: ActivitySummary } | undefined;

  blocks.forEach((block, index) => {
    if (block.type !== "tool_call" && block.type !== "thinking") {
      run = undefined;
      segments.push({ type: "content", key: `content:${index}:${block.type}`, block });
      return;
    }

    if (!run) {
      run = {
        type: "activity",
        // Only the first block determines identity; streaming appends keep disclosure state.
        key: `activity:${index}:${block.type === "tool_call" ? block.id : "thinking"}`,
        blocks: [],
        summary: { tools: 0, failed: 0, denied: 0, running: 0, pending: 0, thinking: 0 },
      };
      segments.push(run);
    }
    run.blocks.push(block);
    if (block.type === "thinking") {
      run.summary.thinking += 1;
    } else {
      run.summary.tools += 1;
      if (block.status !== "completed") run.summary[block.status] += 1;
    }
  });

  return segments;
}

/** Copy the public answer, never diagnostic output or private reasoning. */
export function assistantCopyText(blocks: readonly ContentBlock[]): string {
  return blocks.filter((block) => block.type === "text").map((block) => block.text).join("\n\n");
}
