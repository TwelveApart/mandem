/** @fileoverview Finds recorded evidence of a clean, independent review of an exact pull-request head. */
import {
  ReviewEvidenceError,
  assertReviewTarget,
  findBlockingReview,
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

function originRepository(url: string): string {
  const match = /github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u.exec(url.trim());
  if (!match) throw new ReviewCheckError(`origin is not a GitHub repository: ${url.trim()}`);
  return `${match[1]}/${match[2]}`;
}

async function readCommits(git: GitClient, selector: readonly string[], label: string): Promise<readonly { readonly commit: string; readonly message: string }[]> {
  const list = output(await git.run(["rev-list", ...selector]), label);
  return Promise.all(
    list
      .split("\n")
      .filter(Boolean)
      .map(async (commit) => {
        const raw = await git.run(["cat-file", "commit", commit]);
        if (raw.exitCode !== 0) throw new ReviewCheckError(`raw review commit read failed: ${raw.output.trim()}`);
        return { commit, message: commitMessage(raw.output) };
      }),
  );
}

/** Refuses any repository name other than the one that origin names, so every record uses one spelling. */
export async function assertOriginRepository(git: GitClient, repository: string): Promise<void> {
  const canonical = originRepository(output(await git.run(["remote", "get-url", "origin"]), "origin URL"));
  if (canonical.toLowerCase() !== repository.toLowerCase()) {
    throw new ReviewDeniedError(`repository ${repository} is not the repository that origin names (${canonical})`);
  }
}

/**
 * Requires a pushed native issue ref whose newest review record for the exact head is clean. The record
 * format rejects a reviewer who is listed as an author, so a clean result also means the reviewer
 * did not write the change. The repository must be the one that origin names. A newer changes-required
 * record for the same head in any other issue also refuses the merge.
 */
export async function assertCleanReview(request: ReviewRequest, git: GitClient): Promise<CleanReview> {
  await assertOriginRepository(git, request.target.repository);
  const reference = `refs/issues/${request.issueId}`;
  const localHead = output(await git.run(["rev-parse", reference]), "local native issue ref");
  const remoteLine = output(await git.run(["ls-remote", "origin", reference]), "remote native issue ref");
  if (remoteLine.split(/\s+/u)[0] !== localHead) throw new ReviewDeniedError("local and remote native issue refs differ");

  const isAncestor = async (ancestor: string, descendant: string): Promise<boolean> => {
    const result = await git.run(["merge-base", "--is-ancestor", ancestor, descendant]);
    if (result.exitCode === 0) return true;
    if (result.exitCode === 1) return false;
    throw new ReviewCheckError(`review ancestry check failed: ${result.output.trim()}`);
  };
  const denyEvidenceError = async <T>(work: Promise<T>): Promise<T> => {
    try {
      return await work;
    } catch (error: unknown) {
      if (error instanceof ReviewEvidenceError) throw new ReviewDeniedError(error.message);
      throw error;
    }
  };

  const own = await readCommits(git, [reference], "native issue history");
  const selected = await denyEvidenceError(selectReviewEvidence(own, request, isAncestor));
  if (!selected) throw new ReviewDeniedError(`no clean review is recorded for head ${request.target.head_sha}`);
  if (!selected.clean) throw new ReviewDeniedError("the newest review of this head requires changes");

  const everywhere = await readCommits(git, ["--glob=refs/issues/*", "--grep=Mandem-Review:"], "review records in all issues");
  const blocking = await denyEvidenceError(findBlockingReview(everywhere, request.target, isAncestor));
  if (blocking) {
    throw new ReviewDeniedError(`another issue (${blocking.evidence.issueId}) records a newer review of this head that requires changes`);
  }
  return { reviewCommit: selected.commit, reviewerSession: selected.evidence.reviewerSession };
}
