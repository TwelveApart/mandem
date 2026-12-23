/** @fileoverview Finds recorded evidence of a clean, independent review of an exact pull-request head. */
import {
  ReviewEvidenceError,
  assertReviewTarget,
  selectReviewEvidence,
  type ReviewTarget,
} from "../src/modules/architecture-standard/domain/review-evidence";
import type { GitClient } from "./check-approval";

export class ReviewCheckError extends Error {}
export class ReviewDeniedError extends ReviewCheckError {}

export interface ReviewRequest {
  readonly issueId: string;
  readonly target: ReviewTarget;
}

export interface CleanReview {
  readonly reviewCommit: string;
  readonly reviewerSession: string;
}

export function reviewRequest(issueId: string, target: ReviewTarget): ReviewRequest {
  assertReviewTarget(issueId, target);
  return { issueId, target };
}

function output(result: { readonly exitCode: number; readonly output: string }, label: string): string {
  if (result.exitCode !== 0) throw new ReviewCheckError(`${label} failed: ${result.output.trim() || `exit ${result.exitCode}`}`);
  return result.output.trim();
}

function commitMessage(rawCommit: string): string {
  const separator = rawCommit.indexOf("\n\n");
  if (separator < 0) throw new ReviewCheckError("raw review commit has no message separator");
  return rawCommit.slice(separator + 2);
}

/**
 * Requires a pushed native issue ref whose newest review record for the exact head is clean. The record
 * format rejects a reviewer who is listed as an author, so a clean result also means the reviewer
 * did not write the change.
 */
export async function assertCleanReview(request: ReviewRequest, git: GitClient): Promise<CleanReview> {
  const reference = `refs/issues/${request.issueId}`;
  const localHead = output(await git.run(["rev-parse", reference]), "local native issue ref");
  const remoteLine = output(await git.run(["ls-remote", "origin", reference]), "remote native issue ref");
  if (remoteLine.split(/\s+/u)[0] !== localHead) throw new ReviewDeniedError("local and remote native issue refs differ");

  const commitList = output(await git.run(["rev-list", reference]), "native issue history");
  const commits = await Promise.all(
    commitList
      .split("\n")
      .filter(Boolean)
      .map(async (commit) => {
        const raw = await git.run(["cat-file", "commit", commit]);
        if (raw.exitCode !== 0) throw new ReviewCheckError(`raw review commit read failed: ${raw.output.trim()}`);
        return { commit, message: commitMessage(raw.output) };
      }),
  );
  let selected;
  try {
    selected = await selectReviewEvidence(commits, request, async (ancestor, descendant) => {
      const result = await git.run(["merge-base", "--is-ancestor", ancestor, descendant]);
      if (result.exitCode === 0) return true;
      if (result.exitCode === 1) return false;
      throw new ReviewCheckError(`review ancestry check failed: ${result.output.trim()}`);
    });
  } catch (error: unknown) {
    if (error instanceof ReviewEvidenceError) throw new ReviewDeniedError(error.message);
    throw error;
  }
  if (!selected) throw new ReviewDeniedError(`no clean review is recorded for head ${request.target.head_sha}`);
  if (!selected.clean) throw new ReviewDeniedError("the newest review of this head requires changes");
  return { reviewCommit: selected.commit, reviewerSession: selected.evidence.reviewerSession };
}
