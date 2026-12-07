import assert from "node:assert/strict";
import test from "node:test";
import {
  REVIEW_COMMENT_LIMIT,
  reviewRefreshStatus,
  upsertReviewComment,
} from "./review-state.js";
import type { ReviewComment, ReviewCommentTarget } from "./review-state.js";

function target(index: number, scope: ReviewComment["scope"] = "unstaged"): ReviewCommentTarget {
  return {
    scope,
    path: `src/${index}.ts`,
    anchor: `anchor-${index}`,
    newLine: index + 1,
    source: `+line ${index}`,
  };
}

test("review comments reject a new item at the limit without evicting the first", () => {
  let comments: ReviewComment[] = [];
  for (let index = 0; index < REVIEW_COMMENT_LIMIT; index++) {
    const result = upsertReviewComment(comments, target(index), `comment ${index}`);
    assert.equal(result.accepted, true);
    comments = result.comments;
  }
  const overflow = upsertReviewComment(comments, target(REVIEW_COMMENT_LIMIT), "overflow");
  assert.equal(overflow.accepted, false);
  assert.deepEqual(overflow.comments, comments);
  assert.equal(overflow.comments[0]?.text, "comment 0");
});

test("review comments can update an existing stable anchor at the limit", () => {
  const comments = Array.from({ length: REVIEW_COMMENT_LIMIT }, (_, index) => ({
    ...target(index),
    text: `comment ${index}`,
  }));
  const update = upsertReviewComment(comments, target(0), "updated");
  assert.equal(update.accepted, true);
  assert.equal(update.comments.length, REVIEW_COMMENT_LIMIT);
  assert.equal(update.comments.find((comment) => comment.anchor === "anchor-0")?.text, "updated");
});

test("refresh status never treats another scope as current or silently relocates an anchor", () => {
  const comment: ReviewComment = { ...target(2, "staged"), text: "check" };
  const anchors = new Set([`${comment.path}\u0000${comment.anchor}`]);
  assert.equal(reviewRefreshStatus(comment, "unstaged", anchors), "unverified");
  assert.equal(reviewRefreshStatus(comment, "staged", anchors), "current");
  assert.equal(reviewRefreshStatus(comment, "staged", new Set()), "stale");
});

test("a missing anchor in a truncated diff is unverified, not stale", () => {
  const comment: ReviewComment = { ...target(2), text: "check" };
  assert.equal(reviewRefreshStatus(comment, "unstaged", new Set(), false), "unverified");
  const anchors = new Set([`${comment.path}\u0000${comment.anchor}`]);
  assert.equal(reviewRefreshStatus(comment, "unstaged", anchors, false), "current");
  assert.equal(reviewRefreshStatus(comment, "unstaged", new Set(), true), "stale");
});
