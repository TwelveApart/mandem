/** @fileoverview Specifies the pure policy for recording and trusting an independent review status. */
import { describe, expect, it } from "vitest";
import {
  IndependentReviewError,
  assertReviewInput,
  decideFindings,
  decideMerge,
  issueProblem,
  mergeBody,
  openOnMainProblem,
  parseFindingIssue,
  readRecordedReview,
  reviewCommentId,
  reviewFormatLine,
  parseCommitStatuses,
  parsePullRequestFacts,
  reviewComment,
  reviewContext,
  reviewStatusFor,
  type PullRequestFacts,
  type ReviewInput,
} from "./independent-review";
import { parseReviewReport } from "./review-report";

const head = "a".repeat(40);
const cleanText = `Verdict: clean\nReviewed: ${head}\nReview: first\n\nNo findings.\n`;
const input: ReviewInput = {
  head,
  report: parseReviewReport(cleanText),
  authorSessions: ["builder-64", "builder-64-fix"],
  reviewerSession: "reviewer-65",
  reviewerModel: null,
  reviewText: cleanText,
};
const pr: PullRequestFacts = { state: "OPEN", baseRefName: "main", headRefOid: head, title: "A change", closingIssues: [] };

/** A status in the shape that GitHub's "list commit statuses" endpoint returns. */
const status = (id: number, state: string, context: string, createdAt: string): unknown => ({
  url: `https://api.github.com/repos/TwelveApart/mandem/statuses/${id}`,
  avatar_url: "https://avatars.githubusercontent.com/u/1?v=4",
  id,
  node_id: `SC_${id}`,
  state,
  description: "text",
  target_url: "https://github.com/TwelveApart/mandem/pull/65#issuecomment-1",
  context,
  created_at: createdAt,
  updated_at: createdAt,
  creator: { login: "someone", id: 1, type: "User" },
});

describe("review input", () => {
  it("accepts a reviewer who is not an author", () => {
    expect(() => assertReviewInput(input)).not.toThrow();
  });

  it("refuses a reviewer who is an author, ignoring case and spaces", () => {
    expect(() => assertReviewInput({ ...input, reviewerSession: "Builder-64" })).toThrow(/did not write/u);
    expect(() => assertReviewInput({ ...input, reviewerSession: " builder-64-fix " })).toThrow(/did not write/u);
  });

  it("refuses no authors, a blank author, a blank reviewer, empty review text and a short head", () => {
    expect(() => assertReviewInput({ ...input, authorSessions: [] })).toThrow(/author/u);
    expect(() => assertReviewInput({ ...input, authorSessions: ["a", " "] })).toThrow(/author/u);
    expect(() => assertReviewInput({ ...input, reviewerSession: " " })).toThrow(/reviewer/u);
    expect(() => assertReviewInput({ ...input, reviewText: " \n" })).toThrow(/review text/u);
    expect(() => assertReviewInput({ ...input, head: "a90f559" })).toThrow(/40-character/u);
    expect(() => assertReviewInput({ ...input, head: head.toUpperCase() })).toThrow(/40-character/u);
  });

  it("refuses Reviewed: none, a report for another commit, a verdict that disagrees and a name on two lines", () => {
    const text = (reviewed: string, verdict = "clean", body = "No findings.\n") => `Verdict: ${verdict}\nReviewed: ${reviewed}\nReview: first\n\n${body}`;
    expect(() => assertReviewInput({ ...input, report: parseReviewReport(text("none")) })).toThrow(/Reviewed: none/u);
    expect(() => assertReviewInput({ ...input, report: parseReviewReport(text("b".repeat(40))) })).toThrow(/reviewed b{40}, but --head is a{40}/u);
    expect(() => assertReviewInput({ ...input, report: parseReviewReport(text(head, "changes-required")) })).toThrow(/no finding that counts/u);
    expect(() => assertReviewInput({ ...input, reviewerSession: "reviewer\n---" })).toThrow(/one line/u);
    expect(() => assertReviewInput({ ...input, reviewerModel: "m\r\nx" })).toThrow(/one line/u);
  });

  it("maps a verdict to a status state with a short description that counts the findings to file", () => {
    const clean = reviewStatusFor("clean", "https://example.test/c");
    const blocked = reviewStatusFor("changes-required", "https://example.test/c", 12);
    expect(reviewStatusFor("clean", "https://example.test/c", 2).description).toBe("Independent review: no blocking findings, 2 to file");
    expect(clean).toMatchObject({ state: "success", context: reviewContext, target_url: "https://example.test/c" });
    expect(blocked.state).toBe("failure");
    expect(clean.description.length).toBeLessThanOrEqual(140);
    expect(blocked.description.length).toBeLessThanOrEqual(140);
  });

  it("names the head, reviewer, authors and digest in the comment, then holds the review text unchanged", () => {
    const comment = reviewComment(input, "f".repeat(64));
    expect(comment).toContain(`head ${head}`);
    expect(comment).toContain("reviewer-65");
    expect(comment).toContain("builder-64, builder-64-fix");
    expect(comment).toContain("f".repeat(64));
    expect(comment).toContain(`\n${reviewFormatLine}\n`);
    expect(comment).toContain("Findings needing an issue: 0");
    expect(comment.endsWith(`\n---\n\n${cleanText}`)).toBe(true);
  });
});

describe("GitHub response parsing", () => {
  it("parses statuses and pull request facts in GitHub's shape", () => {
    const parsed = parseCommitStatuses([status(2, "success", reviewContext, "2026-12-23T20:00:00Z")]);
    expect(parsed).toEqual([{ id: 2, state: "success", context: reviewContext, createdAt: "2026-12-23T20:00:00Z", targetUrl: "https://github.com/TwelveApart/mandem/pull/65#issuecomment-1" }]);
    expect(parsePullRequestFacts({ state: "OPEN", baseRefName: "main", headRefOid: head })).toEqual({ ...pr, title: "", closingIssues: [] });
    expect(parsePullRequestFacts({ state: "OPEN", baseRefName: "main", headRefOid: head, title: "A change", closingIssuesReferences: [{ number: 81, repository: { name: "mandem", owner: { login: "TwelveApart" } } }, { number: 82 }] })).toEqual({
      ...pr,
      closingIssues: [{ number: 81, repository: "TwelveApart/mandem" }, { number: 82, repository: undefined }],
    });
  });

  it("refuses shapes it cannot read", () => {
    expect(() => parseCommitStatuses({ message: "Not Found" })).toThrow(IndependentReviewError);
    expect(() => parseCommitStatuses([{ id: "x" }])).toThrow(IndependentReviewError);
    expect(() => parseCommitStatuses([status(1, "success", reviewContext, "yesterday")])).toThrow(IndependentReviewError);
    expect(() => parsePullRequestFacts({ state: "OPEN" })).toThrow(IndependentReviewError);
  });
});

describe("a pull request that can be reviewed", () => {
  it("is open and targets main, and a problem names the state or the base", () => {
    expect(openOnMainProblem(pr)).toBeUndefined();
    expect(openOnMainProblem({ ...pr, state: "CLOSED" })).toMatch(/CLOSED, not OPEN/u);
    expect(openOnMainProblem({ ...pr, state: "MERGED" })).toMatch(/MERGED, not OPEN/u);
    expect(openOnMainProblem({ ...pr, baseRefName: "staging" })).toMatch(/targets staging, not main/u);
  });
});

describe("merge decision", () => {
  const decide = (statuses: readonly unknown[], facts: PullRequestFacts = pr) => decideMerge(facts, head, parseCommitStatuses(statuses));

  it("allows a merge on a success status", () => {
    expect(decide([status(1, "success", reviewContext, "2026-12-23T20:00:00Z")])).toEqual({ allowed: true, reviewUrl: "https://github.com/TwelveApart/mandem/pull/65#issuecomment-1" });
  });

  it("lets a later changes-required verdict replace a clean one, whatever the array order", () => {
    const clean = status(1, "success", reviewContext, "2026-12-23T20:00:00Z");
    const blocked = status(2, "failure", reviewContext, "2026-12-23T20:05:00Z");
    for (const statuses of [[blocked, clean], [clean, blocked]]) {
      expect(decide(statuses)).toMatchObject({ allowed: false, reason: expect.stringMatching(/asks for changes/u) });
    }
  });

  it("lets a later clean verdict replace changes-required", () => {
    const blocked = status(1, "failure", reviewContext, "2026-12-23T20:00:00Z");
    const clean = status(2, "success", reviewContext, "2026-12-23T20:05:00Z");
    expect(decide([clean, blocked])).toMatchObject({ allowed: true });
    expect(decide([blocked, clean])).toMatchObject({ allowed: true });
  });

  it("breaks a timestamp tie with the higher status id, and reads the context without regard to case", () => {
    const first = status(1, "failure", "Independent-Review", "2026-12-23T20:00:00Z");
    const second = status(2, "success", reviewContext, "2026-12-23T20:00:00Z");
    expect(decide([first, second])).toMatchObject({ allowed: true });
  });

  it("refuses with a next step when there is no status, only another context, or a pending or error state", () => {
    expect(decide([])).toMatchObject({ allowed: false, reason: expect.stringMatching(/review:record/u) });
    expect(decide([status(1, "success", "repository-quality", "2026-12-23T20:00:00Z")])).toMatchObject({ allowed: false, reason: expect.stringMatching(/no independent-review status/iu) });
    expect(decide([status(1, "pending", reviewContext, "2026-12-23T20:00:00Z")])).toMatchObject({ allowed: false, reason: expect.stringMatching(/pending/u) });
    expect(decide([status(1, "error", reviewContext, "2026-12-23T20:00:00Z")])).toMatchObject({ allowed: false, reason: expect.stringMatching(/record the review again/iu) });
  });

  it("refuses a closed or merged pull request, a base other than main and a moved head", () => {
    const clean = [status(1, "success", reviewContext, "2026-12-23T20:00:00Z")];
    expect(decide(clean, { ...pr, state: "CLOSED" })).toMatchObject({ allowed: false, reason: expect.stringMatching(/CLOSED/u) });
    expect(decide(clean, { ...pr, state: "MERGED" })).toMatchObject({ allowed: false, reason: expect.stringMatching(/MERGED/u) });
    expect(decide(clean, { ...pr, baseRefName: "staging" })).toMatchObject({ allowed: false, reason: expect.stringMatching(/staging.*main/u) });
    expect(decide(clean, { ...pr, headRefOid: "b".repeat(40) })).toMatchObject({ allowed: false, reason: expect.stringMatching(/head changed/u) });
  });
});

describe("the recorded review the merge reads back", () => {
  const digestOf = (text: string): string => `digest-of-${text.length}`;
  const finding = (number: number, severity: string, counts = true): string =>
    `${number}. the thing fails\n   Severity: ${severity}\n   Evidence: proved\n   Counts: ${counts ? "yes" : "no"}\n${counts ? "" : "   Counts reason: it was there before\n"}   Location: src/a.ts:${number}\n   Consequence: it breaks\n   Fix: mend it\n`;
  const textWith = (...findings: string[]): string => `Verdict: clean\nReviewed: ${head}\nReview: first\n\n${findings.join("\n")}\nAutomated review. Checks run: none.\n`;
  const commentFor = (reviewText: string, overrides: { format?: boolean; head?: string; digest?: string } = {}): string =>
    [
      `Independent review of head ${overrides.head ?? head}: no blocking findings.`,
      "",
      "Reviewer session: reviewer-65",
      "Author sessions: builder-64",
      ...(overrides.format === false ? [] : [reviewFormatLine]),
      "Findings needing an issue: 1",
      `SHA-256 of the review text below: ${overrides.digest ?? digestOf(reviewText)}`,
      "",
      "---",
      "",
      reviewText,
    ].join("\n");

  it("reads the report from a comment in the form review:record writes, whatever the line endings", () => {
    const text = textWith(finding(1, "minor"));
    expect(readRecordedReview(commentFor(text), head, digestOf).findings).toHaveLength(1);
    expect(readRecordedReview(commentFor(text).replaceAll("\n", "\r\n"), head, digestOf).findings).toHaveLength(1);
  });

  it("refuses a comment in the old form, naming what to do, and has no fallback", () => {
    expect(() => readRecordedReview(commentFor(textWith(), { format: false }), head, digestOf)).toThrow(/not in the typed form.*Record the review again/u);
    expect(() => readRecordedReview("Looks fine to me. Clean.", head, digestOf)).toThrow(/Record the review again/u);
  });

  it("refuses a comment for another head, a text that was edited, a second digest line and a report for another commit", () => {
    const text = textWith(finding(1, "minor"));
    expect(() => readRecordedReview(commentFor(text, { head: "b".repeat(40) }), head, digestOf)).toThrow(/does not name head/u);
    expect(() => readRecordedReview(commentFor(text, { digest: "something-else" }), head, digestOf)).toThrow(/changed after it was recorded/u);
    expect(() => readRecordedReview(commentFor(text).replace("---\n", `SHA-256 of the review text below: ${digestOf(text)}\n---\n`), head, digestOf)).toThrow(/changed after it was recorded/u);
    const other = text.replace(head, "c".repeat(40));
    expect(() => readRecordedReview(commentFor(other), head, digestOf)).toThrow(/reviewed c{40}/u);
  });

  it("refuses a comment whose report disagrees with its own verdict", () => {
    const text = textWith(finding(1, "major"));
    expect(() => readRecordedReview(commentFor(text), head, digestOf)).toThrow(/finding 1.*major/u);
  });

  const report = (...findings: string[]) => parseReviewReport(textWith(...findings));
  const link = (finding: number, issue = finding + 100) => parseFindingIssue(`${finding}=https://github.com/TwelveApart/mandem/issues/${issue}`, "TwelveApart/mandem");

  it("allows a clean report with no findings and no links", () => {
    expect(decideFindings(parseReviewReport(cleanText), [])).toMatchObject({ allowed: true });
  });

  it("needs a link for each minor and each finding that does not count, and lists them with what to do", () => {
    const withThree = report(finding(1, "minor"), finding(2, "blocker", false), finding(3, "major", false));
    const none = decideFindings(withThree, []);
    expect(none).toMatchObject({ allowed: false });
    const reason = none.allowed ? "" : none.reason;
    expect(reason).toMatch(/3 findings do not block and need an issue/u);
    expect(reason).toMatch(/1\. minor, counts: the thing fails Location: src\/a\.ts:1/u);
    expect(reason).toMatch(/2\. blocker, does not count \(it was there before\)/u);
    expect(reason).toMatch(/--finding-issue 1=<issue link> --finding-issue 2=<issue link> --finding-issue 3=<issue link>/u);
    expect(decideFindings(withThree, [link(1)])).toMatchObject({ allowed: false, reason: expect.stringMatching(/2 findings do not block/u) });
    expect(decideFindings(withThree, [link(1), link(2), link(3)])).toMatchObject({ allowed: true });
  });

  it("refuses a link for a finding that does not exist or does not need one, and two links for one finding", () => {
    const one = report(finding(1, "minor"));
    expect(decideFindings(one, [link(1), link(4)])).toMatchObject({ allowed: false, reason: expect.stringMatching(/finding 4.*not a finding that needs an issue.*1/u) });
    expect(decideFindings(one, [link(1), link(1, 7)])).toMatchObject({ allowed: false, reason: expect.stringMatching(/finding 1 has more than one/u) });
  });

  it("refuses a report that derives changes-required even if a status says success", () => {
    const parsed = parseReviewReport(`Verdict: changes-required\nReviewed: ${head}\nReview: first\n\n${finding(1, "major")}`);
    expect(decideFindings(parsed, [])).toMatchObject({ allowed: false, reason: expect.stringMatching(/blocker or major/u) });
  });

  it("reads a finding-issue argument and refuses one that is not an issue link of this repository", () => {
    expect(link(2, 17)).toEqual({ finding: 2, issue: 17, url: "https://github.com/TwelveApart/mandem/issues/17" });
    for (const bad of ["2", "x=https://github.com/TwelveApart/mandem/issues/1", "2=https://github.com/TwelveApart/mandem/pull/1", "2=https://github.com/Other/mandem/issues/1", "2=https://github.com/TwelveApart/mandem/issues/1/extra", "2=17", "2=https://example.test/TwelveApart/mandem/issues/1"]) {
      expect(() => parseFindingIssue(bad, "TwelveApart/mandem"), bad).toThrow(IndependentReviewError);
    }
  });

  it("accepts only a status link that is a review comment of this pull request", () => {
    expect(reviewCommentId("https://github.com/TwelveApart/mandem/pull/65#issuecomment-9001", "TwelveApart/mandem", 65)).toBe(9001);
    for (const bad of [null, "https://github.com/TwelveApart/mandem/pull/66#issuecomment-9001", "https://github.com/TwelveApart/mandem/pull/65", "https://github.com/Other/mandem/pull/65#issuecomment-9001", "https://github.com/TwelveApart/mandem/pull/65#issuecomment-9001x", "https://example.test/x"]) {
      expect(reviewCommentId(bad, "TwelveApart/mandem", 65), String(bad)).toBeUndefined();
    }
  });

  it("writes a merge body that keeps the pull request's title and lists each issue, or none when there is nothing to list", () => {
    const parsed = report(finding(1, "minor"), finding(2, "blocker", false));
    expect(mergeBody("A change", parsed, [link(1, 9), link(2, 9)])).toBe("A change\n\nReview finding 1 (minor) -> https://github.com/TwelveApart/mandem/issues/9\nReview finding 2 (blocker, does not count) -> https://github.com/TwelveApart/mandem/issues/9");
    expect(mergeBody("A change", parseReviewReport(cleanText), [])).toBeUndefined();
  });

  it("leaves the finding's text out of the merge body, so a closing keyword in a summary cannot close an issue", () => {
    const risky = parseReviewReport(`${textWith(finding(1, "minor")).replace("the thing fails", "a retry of the command that closes #64 fails")}`);
    const body = mergeBody("A change", risky, [link(1, 9)]) ?? "";
    expect(body).not.toMatch(/closes|#64|retry/u);
    expect(body).toContain("Review finding 1 (minor) -> https://github.com/TwelveApart/mandem/issues/9");
  });

  describe("an issue that can hold a finding", () => {
    const open = { state: "open", repository_url: "https://api.github.com/repos/TwelveApart/mandem" };
    const problem = (answer: unknown, closing: PullRequestFacts["closingIssues"] = []) => issueProblem(answer, 501, "TwelveApart/mandem", closing);

    it("accepts an open issue of this repository that the pull request does not close", () => {
      expect(problem(open)).toBeUndefined();
      expect(problem(open, [{ number: 7, repository: "TwelveApart/mandem" }, { number: 501, repository: "Other/repo" }])).toBeUndefined();
    });

    it("refuses a pull request, a closed issue, an issue of another repository and an issue that the pull request closes", () => {
      expect(problem({ ...open, pull_request: {} })).toMatch(/501 is a pull request, not an issue/u);
      expect(problem({ ...open, state: "closed" })).toMatch(/issue 501 is closed.*open issue in TwelveApart\/mandem/u);
      expect(problem({ ...open, repository_url: "https://api.github.com/repos/Other/repo" })).toMatch(/issue 501 is in Other\/repo, not TwelveApart\/mandem/u);
      expect(problem(open, [{ number: 501, repository: "TwelveApart/mandem" }])).toMatch(/closed by this pull request.*another open issue/u);
      expect(problem(open, [{ number: 501, repository: undefined }])).toMatch(/closed by this pull request/u);
    });

    it("refuses an answer it cannot read", () => {
      expect(problem({ state: "open" })).toMatch(/does not say which repository/u);
      expect(problem("nope")).toMatch(/could not be read/u);
    });
  });
});
