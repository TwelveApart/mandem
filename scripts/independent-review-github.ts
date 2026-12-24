/** @fileoverview Reads pull-request facts and review statuses from GitHub through the gh command. */
import {
  IndependentReviewError,
  parseCommitStatuses,
  parsePullRequestFacts,
  type CommitStatus,
  type PullRequestFacts,
} from "../src/modules/architecture-standard/domain/independent-review";

export interface GhResult {
  readonly exitCode: number;
  /** Standard output only, so a warning on standard error cannot corrupt JSON. */
  readonly output: string;
  readonly errorOutput: string;
}

export interface GhClient {
  run(arguments_: readonly string[], input?: string): Promise<GhResult>;
}

/** A refusal that the operator can act on (exit 1) or a failure to reach GitHub (exit 2). */
export class ReviewCommandError extends Error {
  constructor(message: string, readonly exitCode: 1 | 2) {
    super(message);
  }
}

export const apiVersionHeader = "X-GitHub-Api-Version: 2026-03-10";
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

export const ghCommand: GhClient = {
  async run(arguments_, input) {
    const child = Bun.spawn(["gh", ...arguments_], { cwd: process.cwd(), stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe" });
    const [output, errorOutput, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { exitCode, output, errorOutput };
  },
};

export function assertRepository(repository: string): void {
  if (!repositoryPattern.test(repository)) throw new ReviewCommandError("--repository must be owner/name", 1);
}

export function assertPullRequestNumber(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new ReviewCommandError("--pull-request must be a positive integer", 1);
}

export function failure(result: GhResult): string {
  return (result.errorOutput.trim() || result.output.trim() || `exit ${result.exitCode}`).split("\n").slice(0, 5).join(" ");
}

export function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ReviewCommandError(`GitHub returned ${what} that is not JSON. Nothing was changed. Try again.`, 2);
  }
}

export async function readPullRequest(gh: GhClient, repository: string, pullRequest: number): Promise<PullRequestFacts> {
  const result = await gh.run(["pr", "view", String(pullRequest), "--repo", repository, "--json", "state,baseRefName,headRefOid"]);
  if (result.exitCode !== 0) throw new ReviewCommandError(`could not read pull request ${pullRequest}: ${failure(result)}. Nothing was changed. Try again.`, 2);
  try {
    return parsePullRequestFacts(parseJson(result.output, "the pull request"));
  } catch (error: unknown) {
    if (error instanceof IndependentReviewError) throw new ReviewCommandError(`${error.message}. Nothing was changed. Try again.`, 2);
    throw error;
  }
}

/** Reads the newest 100 statuses on a commit. GitHub lists them newest first, up to 100 a page. */
export async function readStatuses(gh: GhClient, repository: string, head: string): Promise<readonly CommitStatus[]> {
  const result = await gh.run(["api", `repos/${repository}/commits/${head}/statuses?per_page=100`, "-H", apiVersionHeader]);
  if (result.exitCode !== 0) throw new ReviewCommandError(`could not read the statuses of ${head}: ${failure(result)}. Nothing was changed. Try again.`, 2);
  try {
    return parseCommitStatuses(parseJson(result.output, "the statuses"));
  } catch (error: unknown) {
    if (error instanceof IndependentReviewError) throw new ReviewCommandError(`${error.message}. Nothing was changed. Try again.`, 2);
    throw error;
  }
}

/** Reads the body of a review comment, and refuses a comment that belongs to another pull request. */
export async function readReviewComment(gh: GhClient, repository: string, pullRequest: number, commentId: number): Promise<string> {
  const result = await gh.run(["api", `repos/${repository}/issues/comments/${commentId}`, "-H", apiVersionHeader]);
  if (result.exitCode !== 0) throw new ReviewCommandError(`could not read the review comment ${commentId}: ${failure(result)}. Nothing was changed. Try again.`, 2);
  const comment = parseJson(result.output, "the review comment");
  const body = typeof comment === "object" && comment !== null && "body" in comment ? comment.body : undefined;
  const issueUrl = typeof comment === "object" && comment !== null && "issue_url" in comment ? comment.issue_url : undefined;
  if (typeof body !== "string" || typeof issueUrl !== "string") throw new ReviewCommandError("GitHub returned a review comment with no text or no pull request. Nothing was changed. Try again.", 2);
  if (!issueUrl.endsWith(`/issues/${pullRequest}`)) {
    throw new ReviewCommandError(`the review comment ${commentId} belongs to another pull request (${issueUrl}), not pull request ${pullRequest}. Record the review again with bun run review:record.`, 1);
  }
  return body;
}

/** Checks that an issue exists in the repository and is an issue, not a pull request. */
export async function assertIssue(gh: GhClient, repository: string, issue: number): Promise<void> {
  const result = await gh.run(["api", `repos/${repository}/issues/${issue}`, "-H", apiVersionHeader]);
  if (result.exitCode !== 0) {
    if (/\b404\b|Not Found/u.test(failure(result))) throw new ReviewCommandError(`issue ${issue} does not exist in ${repository}. File the issue, then give its link.`, 1);
    throw new ReviewCommandError(`could not read issue ${issue}: ${failure(result)}. Nothing was changed. Try again.`, 2);
  }
  const parsed = parseJson(result.output, `issue ${issue}`);
  if (typeof parsed === "object" && parsed !== null && "pull_request" in parsed) {
    throw new ReviewCommandError(`${issue} is a pull request, not an issue. File an issue for the finding and give its link.`, 1);
  }
}
