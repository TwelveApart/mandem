/** @fileoverview Defines the recorded evidence that a session other than the author reviewed an exact pull-request head. */

export type ReviewVerdict = "clean" | "changes-required";

export interface ReviewTarget {
  readonly repository: string;
  readonly pull_request: number;
  readonly head_sha: string;
}

export interface ReviewEvidence {
  readonly verdict: ReviewVerdict;
  readonly issueId: string;
  readonly target: ReviewTarget;
  readonly authorSessions: readonly string[];
  readonly reviewerSession: string;
  readonly reviewerModel: string | null;
  readonly reviewSha256: string;
  readonly recordedAt: string;
}

export interface ReviewCommit {
  readonly commit: string;
  readonly message: string;
}

export class ReviewEvidenceError extends Error {}

const marker = "Mandem-Review: v1";
const shaPattern = /^[0-9a-f]{40}$/u;
const digestPattern = /^[0-9a-f]{64}$/u;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

const quote = (value: string): string => JSON.stringify(value);
const identity = (session: string): string => session.trim().toLowerCase();

export function assertReviewTarget(issueId: string, target: ReviewTarget): void {
  if (!uuidPattern.test(issueId)) throw new ReviewEvidenceError("issue_id must be a UUID");
  if (!repositoryPattern.test(target.repository)) throw new ReviewEvidenceError("repository must be owner/name");
  if (!Number.isSafeInteger(target.pull_request) || target.pull_request < 1) throw new ReviewEvidenceError("pull_request must be a positive integer");
  if (!shaPattern.test(target.head_sha)) throw new ReviewEvidenceError("head_sha must be a full 40-character commit");
}

function validate(evidence: ReviewEvidence): void {
  assertReviewTarget(evidence.issueId, evidence.target);
  if (evidence.verdict !== "clean" && evidence.verdict !== "changes-required") throw new ReviewEvidenceError("verdict must be clean or changes-required");
  if (!digestPattern.test(evidence.reviewSha256)) throw new ReviewEvidenceError("review_sha256 must be a SHA-256 digest");
  if (!timestampPattern.test(evidence.recordedAt) || Number.isNaN(Date.parse(evidence.recordedAt))) throw new ReviewEvidenceError("recorded_at must be an RFC 3339 UTC timestamp");
  if (evidence.authorSessions.length === 0 || evidence.authorSessions.some((session) => identity(session) === "")) throw new ReviewEvidenceError("author_sessions must name every session that wrote the change");
  const sorted = [...evidence.authorSessions].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  if (sorted.some((session, index) => session !== evidence.authorSessions[index] || (index > 0 && session === sorted[index - 1]))) {
    throw new ReviewEvidenceError("author_sessions must be sorted without duplicates");
  }
  if (identity(evidence.reviewerSession) === "") throw new ReviewEvidenceError("reviewer_session must name the reviewing session");
  if (evidence.reviewerModel !== null && evidence.reviewerModel.trim() === "") throw new ReviewEvidenceError("reviewer_model must be null or a model name");
  if (evidence.authorSessions.some((session) => identity(session) === identity(evidence.reviewerSession))) {
    throw new ReviewEvidenceError("the reviewer must be a session that did not write the change");
  }
}

export function serializeReviewEvidence(evidence: ReviewEvidence): string {
  validate(evidence);
  return [
    marker,
    `verdict: ${quote(evidence.verdict)}`,
    `issue_id: ${quote(evidence.issueId)}`,
    "target:",
    `  repository: ${quote(evidence.target.repository)}`,
    `  pull_request: ${evidence.target.pull_request}`,
    `  head_sha: ${quote(evidence.target.head_sha)}`,
    `author_sessions: ${JSON.stringify(evidence.authorSessions)}`,
    `reviewer_session: ${quote(evidence.reviewerSession)}`,
    `reviewer_model: ${evidence.reviewerModel === null ? "null" : quote(evidence.reviewerModel)}`,
    `review_sha256: ${quote(evidence.reviewSha256)}`,
    `recorded_at: ${quote(evidence.recordedAt)}`,
    "",
  ].join("\n");
}

function field(lines: readonly string[], index: number, prefix: string): string {
  const line = lines[index] ?? "";
  if (!line.startsWith(prefix)) throw new ReviewEvidenceError(`expected ${prefix.trim()}`);
  return line.slice(prefix.length);
}

function text(raw: string, name: string): string {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "string") throw new Error();
    return value;
  } catch {
    throw new ReviewEvidenceError(`expected a quoted string for ${name}`);
  }
}

export function parseReviewEvidence(source: string): ReviewEvidence {
  if (source.includes("\r") || !source.endsWith("\n")) throw new ReviewEvidenceError("review evidence must use LF endings and one final newline");
  const lines = source.slice(0, -1).split("\n");
  if (lines[0] !== marker) throw new ReviewEvidenceError("review marker is missing");
  const verdict = text(field(lines, 1, "verdict: "), "verdict");
  if (verdict !== "clean" && verdict !== "changes-required") throw new ReviewEvidenceError("verdict must be clean or changes-required");
  const issueId = text(field(lines, 2, "issue_id: "), "issue_id");
  if (lines[3] !== "target:") throw new ReviewEvidenceError("target is missing");
  const repository = text(field(lines, 4, "  repository: "), "repository");
  const pullRequest = Number(field(lines, 5, "  pull_request: "));
  const headSha = text(field(lines, 6, "  head_sha: "), "head_sha");
  let authors: unknown;
  try {
    authors = JSON.parse(field(lines, 7, "author_sessions: "));
  } catch {
    throw new ReviewEvidenceError("author_sessions must be a JSON list of strings");
  }
  if (!Array.isArray(authors) || authors.some((entry) => typeof entry !== "string")) throw new ReviewEvidenceError("author_sessions must be a JSON list of strings");
  const modelRaw = field(lines, 9, "reviewer_model: ");
  const evidence: ReviewEvidence = {
    verdict,
    issueId,
    target: { repository, pull_request: pullRequest, head_sha: headSha },
    authorSessions: authors.map(String),
    reviewerSession: text(field(lines, 8, "reviewer_session: "), "reviewer_session"),
    reviewerModel: modelRaw === "null" ? null : text(modelRaw, "reviewer_model"),
    reviewSha256: text(field(lines, 10, "review_sha256: "), "review_sha256"),
    recordedAt: text(field(lines, 11, "recorded_at: "), "recorded_at"),
  };
  if (lines.length !== 12) throw new ReviewEvidenceError(`review evidence contains extra lines after recorded_at`);
  validate(evidence);
  if (serializeReviewEvidence(evidence) !== source) throw new ReviewEvidenceError("review evidence is not canonical");
  return evidence;
}

export interface SelectedReview {
  readonly commit: string;
  readonly evidence: ReviewEvidence;
  readonly clean: boolean;
}

// A comment is a record when its first line is exactly the marker. A comment that names the marker
// anywhere and also holds a `verdict:` line is an attempted record. An ordinary mention of the marker, with
// no verdict line, is not a record and is harmless.
const verdictLine = /^[^A-Za-z0-9\n]*verdict:/mu;

type Classified = { readonly kind: "ignore" } | { readonly kind: "record" } | { readonly kind: "attempt" };

function classify(message: string): Classified {
  if (message.startsWith(`${marker}\n`)) return { kind: "record" };
  if (message.includes("Mandem-Review:") && verdictLine.test(message)) return { kind: "attempt" };
  return { kind: "ignore" };
}

// A record counts for this pull request and head when the number and head match and the repository is the
// same, or when it asks for changes under any spelling of the repository. A clean record under another
// spelling never grants a merge.
function sameTarget(evidence: ReviewEvidence, target: ReviewTarget): boolean {
  if (evidence.target.pull_request !== target.pull_request || evidence.target.head_sha !== target.head_sha) return false;
  return evidence.target.repository.toLowerCase() === target.repository.toLowerCase() || evidence.verdict === "changes-required";
}

const fullHeadPattern = /(?<![0-9A-Za-z])[0-9A-Fa-f]{40}(?![0-9A-Za-z])/gu;

/** True only when the text names at least one full 40-character commit and none of them is this head. */
function namesOnlyOtherHeads(message: string, head: string): boolean {
  const named = (message.match(fullHeadPattern) ?? []).map((value) => value.toLowerCase());
  return named.length > 0 && !named.includes(head.toLowerCase());
}

/**
 * Parses a review comment for the given head. Returns undefined for a comment that is not a record. A
 * comment that cannot be parsed is skipped only when it names a different full 40-character head. In any
 * other case (a short or uppercase head, no head, or this head) it throws, because it may be a
 * changes-required verdict for this head that cannot be read.
 */
function recordFor(commit: ReviewCommit, head: string): ReviewEvidence | undefined {
  if (classify(commit.message).kind === "ignore") return undefined;
  try {
    return parseReviewEvidence(commit.message);
  } catch (error: unknown) {
    if (namesOnlyOtherHeads(commit.message, head)) return undefined;
    throw new ReviewEvidenceError(
      `malformed review commit ${commit.commit}: ${error instanceof Error ? error.message : "invalid content"}. ` +
        "Read that commit. A malformed record blocks only the head it names, so fix the change and get a review of the new head; never rewrite issue history.",
    );
  }
}

async function newest(
  matching: readonly { readonly commit: string; readonly evidence: ReviewEvidence }[],
  isAncestor: (ancestor: string, descendant: string) => Promise<boolean>,
): Promise<SelectedReview | undefined> {
  if (matching.length === 0) return undefined;
  const candidates: typeof matching[number][] = [];
  for (const candidate of matching) {
    const descendsFromAll = await Promise.all(matching.map((other) => isAncestor(other.commit, candidate.commit)));
    if (descendsFromAll.every(Boolean)) candidates.push(candidate);
  }
  const selected = candidates.length === 1 ? candidates[0] : undefined;
  if (!selected) throw new ReviewEvidenceError("matching review records have incomparable newest commits. Merge the issue refs with git issue merge origin, then record the verdict again.");
  return { ...selected, clean: selected.evidence.verdict === "clean" };
}

/**
 * Picks the newest record for the requested issue, repository, pull request and head. A record for any
 * other head never counts. Records that Git cannot order, and records that cannot be parsed, fail closed.
 */
export async function selectReviewEvidence(
  commits: readonly ReviewCommit[],
  request: Pick<ReviewEvidence, "issueId" | "target">,
  isAncestor: (ancestor: string, descendant: string) => Promise<boolean>,
): Promise<SelectedReview | undefined> {
  const matching: { readonly commit: string; readonly evidence: ReviewEvidence }[] = [];
  for (const commit of commits) {
    const evidence = recordFor(commit, request.target.head_sha);
    if (evidence && evidence.issueId === request.issueId && sameTarget(evidence, request.target)) matching.push({ commit: commit.commit, evidence });
  }
  return newest(matching, isAncestor);
}

/**
 * Looks across the records of every issue for the same repository, pull request and head. It returns the
 * first issue whose newest record for that head asks for changes. It does not compare issues with each other
 * in time. A malformed record that mentions the head refuses the merge.
 */
export async function findBlockingReview(
  commits: readonly ReviewCommit[],
  target: ReviewTarget,
  isAncestor: (ancestor: string, descendant: string) => Promise<boolean>,
): Promise<SelectedReview | undefined> {
  const byIssue = new Map<string, { readonly commit: string; readonly evidence: ReviewEvidence }[]>();
  for (const commit of commits) {
    const evidence = recordFor(commit, target.head_sha);
    if (!evidence || !sameTarget(evidence, target)) continue;
    byIssue.set(evidence.issueId, [...(byIssue.get(evidence.issueId) ?? []), { commit: commit.commit, evidence }]);
  }
  for (const records of byIssue.values()) {
    const selected = await newest(records, isAncestor);
    if (selected && !selected.clean) return selected;
  }
  return undefined;
}
