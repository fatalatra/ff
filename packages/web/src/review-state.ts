import type { ThreadDiffScope } from "@ff/shared";

export const REVIEW_COMMENT_LIMIT = 20;

export interface ReviewComment {
  scope: ThreadDiffScope;
  path: string;
  anchor: string;
  oldLine?: number;
  newLine?: number;
  source: string;
  text: string;
}

export type ReviewCommentTarget = Omit<ReviewComment, "text">;

export interface ReviewThreadState {
  comments: ReviewComment[];
  commentTarget?: ReviewCommentTarget;
  commentDraft: string;
}

export function emptyReviewState(): ReviewThreadState {
  return { comments: [], commentDraft: "" };
}

export type ReviewRefreshStatus = "current" | "stale" | "unverified";

export function sameReviewTarget(
  comment: Pick<ReviewComment, "scope" | "path" | "anchor">,
  target: Pick<ReviewComment, "scope" | "path" | "anchor">,
): boolean {
  return comment.scope === target.scope
    && comment.path === target.path
    && comment.anchor === target.anchor;
}

/** Updates in place by stable Git anchor, and rejects a new 21st comment. */
export function upsertReviewComment(
  comments: readonly ReviewComment[],
  target: ReviewCommentTarget,
  text: string,
  limit = REVIEW_COMMENT_LIMIT,
): { comments: ReviewComment[]; accepted: boolean } {
  const existing = comments.find((comment) => sameReviewTarget(comment, target));
  if (!existing && comments.length >= limit) return { comments: [...comments], accepted: false };
  return {
    comments: [
      ...comments.filter((comment) => !sameReviewTarget(comment, target)),
      { ...target, text },
    ],
    accepted: true,
  };
}

export function reviewRefreshStatus(
  comment: ReviewComment,
  loadedScope: ThreadDiffScope,
  currentAnchors: ReadonlySet<string>,
  snapshotComplete = true,
): ReviewRefreshStatus {
  if (comment.scope !== loadedScope) return "unverified";
  if (currentAnchors.has(`${comment.path}\u0000${comment.anchor}`)) return "current";
  // Absence from a bounded preview does not prove that the source changed.
  return snapshotComplete ? "stale" : "unverified";
}
