/** @fileoverview Merges one pull request only at the exact head whose newest independent-review status is success. */
import {
  IndependentReviewError,
  decideFindings,
  decideMerge,
  mergeBody,
  parseFindingIssue,
  readRecordedReview,
  reviewCommentId,
  type FindingIssue,
} from "../src/modules/architecture-standard/domain/independent-review";
import { sha256 } from "./check-approval";
import {
  ReviewCommandError,
  assertIssue,
  assertPullRequestNumber,
  assertRepository,
  failure,
  ghCommand,
  readPullRequest,
  readReviewComment,
  readStatuses,
  type GhClient,
} from "./independent-review-github";

export interface MergeTarget {
  readonly repository: string;
  readonly pullRequest: number;
  readonly head: string;
  /** One issue link for each finding that does not block, as `--finding-issue <finding>=<link>` gives them. */
  readonly findingIssues?: readonly FindingIssue[];
}

/**
 * Reads the pull request and the newest review status, then the review comment that the status links to, and merges
 * with GitHub's atomic head match only when the recorded report is intact and every finding that does not block has
 * an issue. The merge commit lists those issues.
 */
export async function mergeReviewedPullRequest(target: MergeTarget, gh: GhClient): Promise<void> {
  assertRepository(target.repository);
  assertPullRequestNumber(target.pullRequest);
  if (!/^[0-9a-f]{40}$/u.test(target.head)) throw new ReviewCommandError("--head must be a full 40-character lowercase commit", 1);
  const facts = await readPullRequest(gh, target.repository, target.pullRequest);
  const statuses = await readStatuses(gh, target.repository, target.head);
  const decision = decideMerge(facts, target.head, statuses);
  if (!decision.allowed) throw new ReviewCommandError(`not merged: ${decision.reason}`, 1);
  const commentId = reviewCommentId(decision.reviewUrl, target.repository, target.pullRequest);
  if (commentId === undefined) {
    throw new ReviewCommandError(`not merged: the review status on ${target.head} does not link to a review comment of pull request ${target.pullRequest} (it links to ${decision.reviewUrl ?? "nothing"}), so its findings cannot be read. Record the review again with bun run review:record.`, 1);
  }
  const body = await readReviewComment(gh, target.repository, target.pullRequest, commentId);
  const links = target.findingIssues ?? [];
  let report: ReturnType<typeof readRecordedReview>;
  try {
    report = readRecordedReview(body, target.head, sha256);
  } catch (error: unknown) {
    if (error instanceof IndependentReviewError) throw new ReviewCommandError(`not merged: ${error.message}`, 1);
    throw error;
  }
  const findings = decideFindings(report, links);
  if (!findings.allowed) throw new ReviewCommandError(`not merged: ${findings.reason}`, 1);
  for (const link of links) await assertIssue(gh, target.repository, link.issue, facts.closingIssues);
  const commitBody = mergeBody(facts.title, report, links);
  const merged = await gh.run(["pr", "merge", String(target.pullRequest), "--repo", target.repository, "--merge", "--match-head-commit", target.head, ...(commitBody === undefined ? [] : ["--body", commitBody])]);
  if (merged.exitCode !== 0) throw new ReviewCommandError(`pull-request merge failed: ${failure(merged)}`, 2);
}

/** Reads the command line: the repository, pull request and head once each, and any number of --finding-issue flags. */
export function mergeTargetFromArguments(arguments_: readonly string[]): MergeTarget {
  const single = new Map<string, string>();
  const links: string[] = [];
  const bad = (): never => {
    throw new ReviewCommandError("merge command has missing, duplicate, or unknown flags", 1);
  };
  if (arguments_.length % 2 !== 0) bad();
  for (let index = 0; index < arguments_.length; index += 2) {
    const flag = arguments_[index] ?? "";
    const value = arguments_[index + 1] ?? "";
    if (flag === "--finding-issue") links.push(value);
    else if (["--repository", "--pull-request", "--head"].includes(flag) && !single.has(flag)) single.set(flag, value);
    else bad();
  }
  if (single.size !== 3) bad();
  const repository = single.get("--repository") ?? "";
  try {
    return { repository, pullRequest: Number(single.get("--pull-request")), head: single.get("--head") ?? "", findingIssues: links.map((link) => parseFindingIssue(link, repository)) };
  } catch (error: unknown) {
    if (error instanceof IndependentReviewError) throw new ReviewCommandError(error.message, 1);
    throw error;
  }
}

if (import.meta.main) {
  try {
    const target = mergeTargetFromArguments(Bun.argv.slice(2));
    await mergeReviewedPullRequest(target, ghCommand);
    console.log(`Pull request ${target.pullRequest} merged at ${target.head}.`);
  } catch (error: unknown) {
    console.error(`reviewed merge failed: ${error instanceof Error ? error.message : "unexpected error"}`);
    process.exitCode = error instanceof ReviewCommandError ? error.exitCode : 2;
  }
}
