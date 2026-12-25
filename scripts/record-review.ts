/** @fileoverview Posts one independent review as a pull-request comment and an independent-review commit status. */
import { readFile } from "node:fs/promises";
import {
  IndependentReviewError,
  assertReviewInput,
  openOnMainProblem,
  reviewComment,
  reviewStatusFor,
  type PullRequestFacts,
  type ReviewInput,
  type ReviewVerdict,
} from "../src/modules/architecture-standard/domain/independent-review";
import { deriveVerdict, findingsNeedingIssues, parseReviewReport } from "../src/modules/architecture-standard/domain/review-report";
import { sha256 } from "./check-approval";
import {
  ReviewCommandError,
  apiVersionHeader,
  assertPullRequestNumber,
  assertRepository,
  failure,
  ghCommand,
  parseJson,
  readPullRequest,
  type GhClient,
} from "./independent-review-github";

/** What the command line gives. The report is read from the review text, and the verdict follows from its findings. */
export interface ReviewRequest extends Omit<ReviewInput, "report"> {
  readonly repository: string;
  readonly pullRequest: number;
}

const maxCommentLength = 65000;
const singleFlags = ["--repository", "--pull-request", "--head", "--reviewer-session", "--reviewer-model", "--review-file"];

export async function reviewFromArguments(arguments_: readonly string[]): Promise<ReviewRequest> {
  const single = new Map<string, string>();
  const authors: string[] = [];
  for (let index = 0; index < arguments_.length; index += 2) {
    const flag = arguments_[index] ?? "";
    const value = arguments_[index + 1];
    if (value === undefined) throw new ReviewCommandError(`missing value after ${flag}`, 1);
    if (flag === "--author-session") authors.push(value);
    else if (singleFlags.includes(flag) && !single.has(flag)) single.set(flag, value);
    else throw new ReviewCommandError(`unknown flag or duplicate flag ${flag}`, 1);
  }
  const required = (flag: string): string => {
    const value = single.get(flag);
    if (value === undefined) throw new ReviewCommandError(`missing ${flag}`, 1);
    return value;
  };
  const file = required("--review-file");
  let reviewText: string;
  try {
    reviewText = await readFile(file, "utf8");
  } catch {
    throw new ReviewCommandError(`cannot read the review file ${file}`, 1);
  }
  return {
    repository: required("--repository"),
    pullRequest: Number(required("--pull-request")),
    head: required("--head"),
    authorSessions: authors,
    reviewerSession: required("--reviewer-session"),
    reviewerModel: single.get("--reviewer-model") ?? null,
    reviewText: reviewText.replace(/\r\n/gu, "\n"),
  };
}

/** Says what is wrong with a pull request that cannot be reviewed, and what to do about it. */
function notReviewable(facts: PullRequestFacts): string {
  if (facts.state === "MERGED") return "The pull request has been merged. No review can be recorded.";
  if (facts.state !== "OPEN") return `The pull request is ${facts.state}, not OPEN. Reopen it, then record the review.`;
  return `The pull request targets ${facts.baseRefName}, not main. Retarget it to main, get a fresh review of its full diff against main, then record that review.`;
}

async function post(gh: GhClient, path: string, body: unknown): Promise<{ readonly ok: true; readonly output: string } | { readonly ok: false; readonly reason: string }> {
  const result = await gh.run(["api", path, "--method", "POST", "-H", apiVersionHeader, "--input", "-"], JSON.stringify(body));
  return result.exitCode === 0 ? { ok: true, output: result.output } : { ok: false, reason: failure(result) };
}

/**
 * Posts the review text as a comment that names the head, reviewer, authors and digest, then posts the status
 * that links to it. The merge command reads the status, then the report in the comment that the status links to, so
 * the comment must stay as it was posted. No status is posted when the comment fails, and nothing is posted unless the
 * head is the pull request's current head.
 */
export async function recordReview(request: ReviewRequest, gh: GhClient): Promise<{ readonly commentUrl: string; readonly verdict: ReviewVerdict }> {
  let input: ReviewInput;
  try {
    assertRepository(request.repository);
    assertPullRequestNumber(request.pullRequest);
    if (request.reviewText.trim() === "") throw new IndependentReviewError("the review text is empty");
    input = { ...request, report: parseReviewReport(request.reviewText) };
    assertReviewInput(input);
  } catch (error: unknown) {
    if (error instanceof IndependentReviewError) throw new ReviewCommandError(error.message, 1);
    throw error;
  }
  const verdict = deriveVerdict(input.report.findings);
  const body = reviewComment(input, sha256(request.reviewText));
  if (body.length > maxCommentLength) {
    throw new ReviewCommandError(`the review is too long for a pull-request comment (${body.length} characters, at most ${maxCommentLength}). Shorten it and run the command again.`, 1);
  }
  const facts = await readPullRequest(gh, request.repository, request.pullRequest);
  if (openOnMainProblem(facts)) throw new ReviewCommandError(`${notReviewable(facts)} Nothing was posted.`, 1);
  if (facts.headRefOid !== request.head) {
    throw new ReviewCommandError(`${request.head} is not the current head of pull request ${request.pullRequest}, which is at ${facts.headRefOid}. Review the current head. Nothing was posted.`, 1);
  }
  const comment = await post(gh, `repos/${request.repository}/issues/${request.pullRequest}/comments`, { body });
  if (!comment.ok) throw new ReviewCommandError(`could not post the review comment: ${comment.reason}. No status was posted. Run the command again.`, 2);
  const parsed = parseJson(comment.output, "the comment");
  const commentUrl = typeof parsed === "object" && parsed !== null && "html_url" in parsed && typeof parsed.html_url === "string" ? parsed.html_url : undefined;
  if (!commentUrl) throw new ReviewCommandError("GitHub accepted the comment but returned no link. No status was posted. Check the pull request for a duplicate comment, then run the command again.", 2);
  const status = await post(gh, `repos/${request.repository}/statuses/${request.head}`, reviewStatusFor(verdict, commentUrl, findingsNeedingIssues(input.report.findings).length));
  if (!status.ok) {
    throw new ReviewCommandError(`the review comment was posted at ${commentUrl}, but the status failed: ${status.reason}. No verdict is recorded. Run the command again.`, 2);
  }
  return { commentUrl, verdict };
}

if (import.meta.main) {
  try {
    const request = await reviewFromArguments(Bun.argv.slice(2));
    const { commentUrl, verdict } = await recordReview(request, ghCommand);
    console.log(`Recorded a ${verdict} review of ${request.head}: ${commentUrl}`);
  } catch (error: unknown) {
    console.error(`review record failed: ${error instanceof Error ? error.message : "unexpected error"}`);
    process.exitCode = error instanceof ReviewCommandError ? error.exitCode : 2;
  }
}
