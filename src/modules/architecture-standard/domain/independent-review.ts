/** @fileoverview Defines the pure policy for the independent-review commit status that gates a merge. */

export const reviewContext = "independent-review";
export type ReviewVerdict = "clean" | "changes-required";

export class IndependentReviewError extends Error {}

export interface ReviewInput {
  readonly head: string;
  readonly verdict: ReviewVerdict;
  readonly authorSessions: readonly string[];
  readonly reviewerSession: string;
  readonly reviewerModel: string | null;
  readonly reviewText: string;
}

export interface PullRequestFacts {
  readonly state: string;
  readonly baseRefName: string;
  readonly headRefOid: string;
}

export interface CommitStatus {
  readonly id: number;
  readonly state: string;
  readonly context: string;
  readonly createdAt: string;
}

export interface ReviewStatusRequest {
  readonly state: "success" | "failure";
  readonly context: typeof reviewContext;
  readonly description: string;
  readonly target_url: string;
}

export type MergeDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

const headPattern = /^[0-9a-f]{40}$/u;
const identity = (session: string): string => session.trim().toLowerCase();

/** Refuses input that cannot describe an independent review of one exact head. */
export function assertReviewInput(input: ReviewInput): void {
  if (!headPattern.test(input.head)) throw new IndependentReviewError("head must be a full 40-character lowercase commit");
  if (input.verdict !== "clean" && input.verdict !== "changes-required") throw new IndependentReviewError("verdict must be clean or changes-required");
  if (input.authorSessions.length === 0 || input.authorSessions.some((session) => identity(session) === "")) {
    throw new IndependentReviewError("name every session that wrote the change as an author session");
  }
  if (identity(input.reviewerSession) === "") throw new IndependentReviewError("name the reviewer session");
  if (input.authorSessions.some((session) => identity(session) === identity(input.reviewerSession))) {
    throw new IndependentReviewError("the reviewer must be a session that did not write the change");
  }
  if (input.reviewText.trim() === "") throw new IndependentReviewError("the review text is empty");
}

/** The status description stays short because GitHub limits it; the comment holds the detail. */
export function reviewStatusFor(verdict: ReviewVerdict, commentUrl: string): ReviewStatusRequest {
  return verdict === "clean"
    ? { state: "success", context: reviewContext, description: "Independent review: no must-fix findings", target_url: commentUrl }
    : { state: "failure", context: reviewContext, description: "Independent review: changes required", target_url: commentUrl };
}

/** The comment names the head, the reviewer and the authors, then holds the review text unchanged. */
export function reviewComment(input: ReviewInput, reviewSha256: string): string {
  const verdict = input.verdict === "clean" ? "no must-fix findings" : "changes required";
  return [
    `Independent review of head ${input.head}: ${verdict}.`,
    "",
    `Reviewer session: ${input.reviewerSession}${input.reviewerModel === null ? "" : ` (${input.reviewerModel})`}`,
    `Author sessions: ${[...input.authorSessions].sort().join(", ")}`,
    `SHA-256 of the review text below: ${reviewSha256}`,
    "",
    "---",
    "",
    input.reviewText,
  ].join("\n");
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new IndependentReviewError(`${what} is not an object`);
  return Object.fromEntries(Object.entries(value));
}

function text(source: Record<string, unknown>, name: string, what: string): string {
  const value = source[name];
  if (typeof value !== "string") throw new IndependentReviewError(`${what} has no text field ${name}`);
  return value;
}

export function parsePullRequestFacts(value: unknown): PullRequestFacts {
  const source = record(value, "pull request");
  return {
    state: text(source, "state", "pull request"),
    baseRefName: text(source, "baseRefName", "pull request"),
    headRefOid: text(source, "headRefOid", "pull request"),
  };
}

export function parseCommitStatuses(value: unknown): readonly CommitStatus[] {
  if (!Array.isArray(value)) throw new IndependentReviewError("GitHub did not return a list of statuses");
  return value.map((entry: unknown) => {
    const source = record(entry, "status");
    const id = source.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id)) throw new IndependentReviewError("status has no numeric id");
    const createdAt = text(source, "created_at", "status");
    if (Number.isNaN(Date.parse(createdAt))) throw new IndependentReviewError("status has an unreadable created_at");
    return {
      id,
      state: text(source, "state", "status"),
      context: text(source, "context", "status"),
      createdAt,
    };
  });
}

/** A review counts only for a pull request that is open and targets main, so a retarget cannot reuse it. */
export function openOnMainProblem(facts: PullRequestFacts): string | undefined {
  if (facts.state !== "OPEN") return `the pull request is ${facts.state}, not OPEN`;
  if (facts.baseRefName !== "main") return `the pull request targets ${facts.baseRefName}, not main`;
  return undefined;
}

function newest(statuses: readonly CommitStatus[]): CommitStatus | undefined {
  return statuses
    .filter((status) => status.context.toLowerCase() === reviewContext)
    .reduce<CommitStatus | undefined>((best, status) => {
      if (!best) return status;
      const delta = Date.parse(status.createdAt) - Date.parse(best.createdAt);
      return delta > 0 || (delta === 0 && status.id > best.id) ? status : best;
    }, undefined);
}

/**
 * Decides a merge from the pull request's current facts and the statuses on the head to merge. The newest
 * `independent-review` status decides, whatever order GitHub returned the list in.
 */
export function decideMerge(facts: PullRequestFacts, head: string, statuses: readonly CommitStatus[]): MergeDecision {
  const problem = openOnMainProblem(facts);
  if (problem) return { allowed: false, reason: `${problem}. Nothing was merged.` };
  if (facts.headRefOid !== head) {
    return { allowed: false, reason: `the pull request head changed: it is at ${facts.headRefOid}, not ${head}. A new head needs a new review. Nothing was merged.` };
  }
  const status = newest(statuses);
  if (!status) {
    return { allowed: false, reason: `there is no independent-review status on ${head}. Have a fresh session review this head, then run bun run review:record.` };
  }
  if (status.state === "success") return { allowed: true };
  if (status.state === "failure") {
    return { allowed: false, reason: `the newest review of ${head} asks for changes. Fix the change and get a review of the new head. If the review was wrong, a fresh reviewer can record a new verdict for this head.` };
  }
  return {
    allowed: false,
    reason: `the newest independent-review status on ${head} is ${status.state}, not success. ${status.state === "pending" ? "Wait for the review to finish" : "Record the review again"} with bun run review:record.`,
  };
}
