/** @fileoverview Merges one pull request only at the exact head whose newest independent-review status is success. */
import { decideMerge } from "../src/modules/architecture-standard/domain/independent-review";
import {
  ReviewCommandError,
  assertPullRequestNumber,
  assertRepository,
  failure,
  ghCommand,
  readPullRequest,
  readStatuses,
  type GhClient,
} from "./independent-review-github";

export interface MergeTarget {
  readonly repository: string;
  readonly pullRequest: number;
  readonly head: string;
}

/** Reads the pull request and the newest review status, then merges with GitHub's atomic head match. */
export async function mergeReviewedPullRequest(target: MergeTarget, gh: GhClient): Promise<void> {
  assertRepository(target.repository);
  assertPullRequestNumber(target.pullRequest);
  if (!/^[0-9a-f]{40}$/u.test(target.head)) throw new ReviewCommandError("--head must be a full 40-character lowercase commit", 1);
  const facts = await readPullRequest(gh, target.repository, target.pullRequest);
  const statuses = await readStatuses(gh, target.repository, target.head);
  const decision = decideMerge(facts, target.head, statuses);
  if (!decision.allowed) throw new ReviewCommandError(`not merged: ${decision.reason}`, 1);
  const merged = await gh.run(["pr", "merge", String(target.pullRequest), "--repo", target.repository, "--merge", "--match-head-commit", target.head]);
  if (merged.exitCode !== 0) throw new ReviewCommandError(`pull-request merge failed: ${failure(merged)}`, 2);
}

function argument(arguments_: readonly string[], name: string): string {
  const value = arguments_[arguments_.indexOf(name) + 1];
  if (!value) throw new ReviewCommandError(`missing ${name}`, 1);
  return value;
}

if (import.meta.main) {
  try {
    const arguments_ = Bun.argv.slice(2);
    const flags = arguments_.filter((_, index) => index % 2 === 0);
    const expected = ["--repository", "--pull-request", "--head"];
    if (arguments_.length !== 6 || new Set(flags).size !== 3 || flags.some((flag) => !expected.includes(flag))) {
      throw new ReviewCommandError("merge command has missing, duplicate, or unknown flags", 1);
    }
    const target = { repository: argument(arguments_, "--repository"), pullRequest: Number(argument(arguments_, "--pull-request")), head: argument(arguments_, "--head") };
    await mergeReviewedPullRequest(target, ghCommand);
    console.log(`Pull request ${target.pullRequest} merged at ${target.head}.`);
  } catch (error: unknown) {
    console.error(`reviewed merge failed: ${error instanceof Error ? error.message : "unexpected error"}`);
    process.exitCode = error instanceof ReviewCommandError ? error.exitCode : 2;
  }
}
