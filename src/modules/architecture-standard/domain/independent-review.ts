/** @fileoverview Defines the pure policy for the independent-review commit status that gates a merge. */
import { IndependentReviewError } from "./independent-review-error";
import { assertReportConsistent, deriveVerdict, findingsNeedingIssues, parseReviewReport, type ReviewFinding, type ReviewReport, type ReviewVerdict } from "./review-report";

export { IndependentReviewError };
export type { ReviewVerdict };

export const reviewContext = "independent-review";
/** The line that marks a review comment whose text is a typed report that the merge command can read. */
export const reviewFormatLine = "Review format: typed-1";
const digestLabel = "SHA-256 of the review text below: ";
const separator = "\n---\n\n";

export interface ReviewInput {
  readonly head: string;
  /** The report read from the review text. The verdict is derived from its findings, never chosen. */
  readonly report: ReviewReport;
  readonly authorSessions: readonly string[];
  readonly reviewerSession: string;
  readonly reviewerModel: string | null;
  readonly reviewText: string;
}

/** An issue that merging the pull request closes. The repository is `owner/name`, or undefined when GitHub did not say. */
export interface ClosingIssue {
  readonly number: number;
  readonly repository: string | undefined;
}

export interface PullRequestFacts {
  readonly state: string;
  readonly baseRefName: string;
  readonly headRefOid: string;
  readonly title: string;
  readonly closingIssues: readonly ClosingIssue[];
}

export interface CommitStatus {
  readonly id: number;
  readonly state: string;
  readonly context: string;
  readonly createdAt: string;
  /** The link the status was posted with: the review comment, for a status made by `review:record`. */
  readonly targetUrl: string | null;
}

export interface ReviewStatusRequest {
  readonly state: "success" | "failure";
  readonly context: typeof reviewContext;
  readonly description: string;
  readonly target_url: string;
}

export type MergeDecision =
  | { readonly allowed: true; readonly reviewUrl: string | null }
  | { readonly allowed: false; readonly reason: string };

const headPattern = /^[0-9a-f]{40}$/u;
const identity = (session: string): string => session.trim().toLowerCase();

/** Refuses input that cannot describe an independent review of one exact head. */
export function assertReviewInput(input: ReviewInput): void {
  if (!headPattern.test(input.head)) throw new IndependentReviewError("head must be a full 40-character lowercase commit");
  if (input.report.reviewed === "none") {
    throw new IndependentReviewError("the report says Reviewed: none, which is for documents that are not in git. A pull request has a head: write Reviewed: <the full head commit>");
  }
  if (input.report.reviewed !== input.head) {
    throw new IndependentReviewError(`the report reviewed ${input.report.reviewed}, but --head is ${input.head}. Review the head you record, and name the same commit in both`);
  }
  assertReportConsistent(input.report);
  for (const name of [input.reviewerSession, input.reviewerModel ?? "", ...input.authorSessions]) {
    if (/[\r\n]/u.test(name)) throw new IndependentReviewError("a session or model name must be on one line");
  }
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
export function reviewStatusFor(verdict: ReviewVerdict, commentUrl: string, toFile = 0): ReviewStatusRequest {
  const filing = toFile === 0 ? "" : `, ${toFile} to file`;
  return verdict === "clean"
    ? { state: "success", context: reviewContext, description: `Independent review: no blocking findings${filing}`, target_url: commentUrl }
    : { state: "failure", context: reviewContext, description: `Independent review: changes required${filing}`, target_url: commentUrl };
}

/** The comment names the head, the reviewer and the authors, then holds the review text unchanged. */
export function reviewComment(input: ReviewInput, reviewSha256: string): string {
  const verdict = deriveVerdict(input.report.findings) === "clean" ? "no blocking findings" : "changes required";
  return [
    `Independent review of head ${input.head}: ${verdict}.`,
    "",
    `Reviewer session: ${input.reviewerSession}${input.reviewerModel === null ? "" : ` (${input.reviewerModel})`}`,
    `Author sessions: ${[...input.authorSessions].sort().join(", ")}`,
    reviewFormatLine,
    `Findings needing an issue: ${findingsNeedingIssues(input.report.findings).length}`,
    `${digestLabel}${reviewSha256}`,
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
    title: typeof source.title === "string" ? source.title : "",
    closingIssues: Array.isArray(source.closingIssuesReferences) ? source.closingIssuesReferences.flatMap(closingIssue) : [],
  };
}

function closingIssue(value: unknown): readonly ClosingIssue[] {
  if (typeof value !== "object" || value === null || !("number" in value) || typeof value.number !== "number") return [];
  const repository = "repository" in value && typeof value.repository === "object" && value.repository !== null ? value.repository : undefined;
  const name = repository && "name" in repository && typeof repository.name === "string" ? repository.name : undefined;
  const owner = repository && "owner" in repository && typeof repository.owner === "object" && repository.owner !== null ? repository.owner : undefined;
  const login = owner && "login" in owner && typeof owner.login === "string" ? owner.login : undefined;
  return [{ number: value.number, repository: name !== undefined && login !== undefined ? `${login}/${name}` : undefined }];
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
      targetUrl: typeof source.target_url === "string" ? source.target_url : null,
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
  if (status.state === "success") return { allowed: true, reviewUrl: status.targetUrl };
  if (status.state === "failure") {
    return { allowed: false, reason: `the newest review of ${head} asks for changes. Fix the change and get a review of the new head. If the review was wrong, a fresh reviewer can record a new verdict for this head.` };
  }
  return {
    allowed: false,
    reason: `the newest independent-review status on ${head} is ${status.state}, not success. ${status.state === "pending" ? "Wait for the review to finish" : "Record the review again"} with bun run review:record.`,
  };
}

/** The comment id in a status link, only when the link is a review comment on this pull request of this repository. */
export function reviewCommentId(url: string | null, repository: string, pullRequest: number): number | undefined {
  if (url === null) return undefined;
  const found = new RegExp(`^https://github\\.com/${repository.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}/pull/${pullRequest}#issuecomment-(\\d+)$`, "iu").exec(url);
  return found ? Number(found[1]) : undefined;
}

/**
 * Reads the report back from the comment that `review:record` posted, and trusts it only when the comment is in the
 * typed form, names this head, and its text still has the digest recorded in its header. `digestOf` is given so that
 * this stays free of input and output. There is no fallback for a comment in another form: it is recorded again.
 */
export function readRecordedReview(body: string, head: string, digestOf: (text: string) => string): ReviewReport {
  const again = "Record the review again with bun run review:record.";
  const text = body.replace(/\r\n/gu, "\n");
  const cut = text.indexOf(separator);
  if (cut < 0) throw new IndependentReviewError(`the review comment has no review text after its header. ${again}`);
  const header = text.slice(0, cut).split("\n");
  if (!header[0]?.startsWith(`Independent review of head ${head}:`)) {
    throw new IndependentReviewError(`the review comment does not name head ${head} on its first line. ${again}`);
  }
  if (!header.includes(reviewFormatLine)) {
    throw new IndependentReviewError(`the review comment is not in the typed form (it has no "${reviewFormatLine}" line), so its findings cannot be read. ${again}`);
  }
  const digests = header.filter((line) => line.startsWith(digestLabel)).map((line) => line.slice(digestLabel.length));
  const reviewText = text.slice(cut + separator.length);
  if (digests.length !== 1 || digests[0] !== digestOf(reviewText)) {
    throw new IndependentReviewError(`the review text no longer matches the digest in the review comment, so it was changed after it was recorded. ${again}`);
  }
  const report = parseReviewReport(reviewText);
  if (report.reviewed !== head) throw new IndependentReviewError(`the recorded report reviewed ${report.reviewed}, not ${head}. ${again}`);
  assertReportConsistent(report);
  return report;
}

export interface FindingIssue {
  readonly finding: number;
  readonly url: string;
  readonly issue: number;
}

/** Reads `--finding-issue <finding>=<issue link>`, where the link names an issue of this repository. */
export function parseFindingIssue(argument: string, repository: string): FindingIssue {
  const found = /^(\d+)=(\S+)$/u.exec(argument);
  if (!found) throw new IndependentReviewError(`--finding-issue must be <finding number>=<issue link>, not "${argument}"`);
  const link = new RegExp(`^https://github\\.com/${repository.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}/issues/(\\d+)$`, "iu").exec(found[2] ?? "");
  if (!link) throw new IndependentReviewError(`the link for finding ${found[1]} must be an issue of ${repository}, like https://github.com/${repository}/issues/1, not "${found[2]}"`);
  return { finding: Number(found[1]), url: found[2] ?? "", issue: Number(link[1]) };
}

function describeFinding(finding: ReviewFinding): string {
  const counts = finding.counts ? "counts" : `does not count (${finding.countsReason ?? "no reason given"})`;
  return `  ${finding.number}. ${finding.severity}, ${counts}: ${finding.summary} Location: ${finding.location}`;
}

/** Decides from the recorded report and the issue links given: the status must agree, and every finding that does not block needs an issue. */
export function decideFindings(report: ReviewReport, links: readonly FindingIssue[]): MergeDecision {
  if (deriveVerdict(report.findings) !== "clean") {
    return { allowed: false, reason: "the recorded review has a finding that counts and is a blocker or major, so its status should not be success. Record the review again. Nothing was merged." };
  }
  const needing = findingsNeedingIssues(report.findings);
  const seen = new Set<number>();
  for (const link of links) {
    if (seen.has(link.finding)) return { allowed: false, reason: `finding ${link.finding} has more than one --finding-issue. Give one link for each finding. Nothing was merged.` };
    seen.add(link.finding);
    if (!needing.some((finding) => finding.number === link.finding)) {
      return { allowed: false, reason: `--finding-issue names finding ${link.finding}, which is not a finding that needs an issue. The findings that do: ${needing.map((finding) => finding.number).join(", ") || "none"}. Nothing was merged.` };
    }
  }
  const missing = needing.filter((finding) => !seen.has(finding.number));
  if (missing.length > 0) {
    return {
      allowed: false,
      reason: `${missing.length === 1 ? "1 finding does" : `${missing.length} findings do`} not block and need an issue before the merge.\n${missing.map(describeFinding).join("\n")}\nFile the issues (one issue may hold several findings), then run again with: ${missing.map((finding) => `--finding-issue ${finding.number}=<issue link>`).join(" ")}\nNothing was merged.`,
    };
  }
  return { allowed: true, reviewUrl: null };
}

/**
 * The merge commit's body: the pull request's title, which GitHub would otherwise put there, then one line for each
 * finding that has an issue. The finding's own words are left out, because a closing keyword in a summary that reaches
 * a commit on the default branch can close an issue that has nothing to do with it. The issue holds the text.
 */
export function mergeBody(title: string, report: ReviewReport, links: readonly FindingIssue[]): string | undefined {
  const lines = findingsNeedingIssues(report.findings).flatMap((finding) => {
    const link = links.find((candidate) => candidate.finding === finding.number);
    return link ? [`Review finding ${finding.number} (${finding.severity}${finding.counts ? "" : ", does not count"}) -> ${link.url}`] : [];
  });
  if (lines.length === 0) return undefined;
  return title.trim() === "" ? lines.join("\n") : `${title}\n\n${lines.join("\n")}`;
}

/**
 * Says why GitHub's answer for an issue cannot hold a finding, or nothing when it can. The issue must be an open issue
 * of this repository, and not one that this pull request closes when it merges, or the finding would be tracked
 * nowhere that stays open.
 */
export function issueProblem(answer: unknown, issue: number, repository: string, closing: readonly ClosingIssue[]): string | undefined {
  if (typeof answer !== "object" || answer === null) return `issue ${issue} could not be read, so it cannot hold a finding. Give the link of another open issue in ${repository}.`;
  if ("pull_request" in answer) return `${issue} is a pull request, not an issue. File an issue for the finding and give its link.`;
  const url = "repository_url" in answer && typeof answer.repository_url === "string" ? answer.repository_url : undefined;
  const where = url === undefined ? undefined : /\/repos\/([^/]+\/[^/]+)$/u.exec(url)?.[1];
  if (where === undefined) return `GitHub's answer for issue ${issue} does not say which repository it is in. Give the link of another open issue in ${repository}.`;
  if (where.toLowerCase() !== repository.toLowerCase()) return `issue ${issue} is in ${where}, not ${repository}. It was probably moved. Give the link of an open issue in ${repository}.`;
  if (!("state" in answer) || answer.state !== "open") return `issue ${issue} is closed, so it would not keep track of the finding. Give the link of an open issue in ${repository}.`;
  if (closing.some((entry) => entry.number === issue && (entry.repository === undefined || entry.repository.toLowerCase() === repository.toLowerCase()))) {
    return `issue ${issue} is closed by this pull request when it merges, so it would not keep track of the finding. Give the link of another open issue in ${repository}.`;
  }
  return undefined;
}
