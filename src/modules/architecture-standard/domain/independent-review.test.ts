/** @fileoverview Specifies the pure policy for recording and trusting an independent review status. */
import { describe, expect, it } from "vitest";
import {
  IndependentReviewError,
  assertReviewInput,
  decideMerge,
  openOnMainProblem,
  parseCommitStatuses,
  parsePullRequestFacts,
  reviewComment,
  reviewContext,
  reviewStatusFor,
  type PullRequestFacts,
  type ReviewInput,
} from "./independent-review";

const head = "a".repeat(40);
const input: ReviewInput = {
  head,
  verdict: "clean",
  authorSessions: ["builder-64", "builder-64-fix"],
  reviewerSession: "reviewer-65",
  reviewerModel: null,
  reviewText: "No findings.\n",
};
const pr: PullRequestFacts = { state: "OPEN", baseRefName: "main", headRefOid: head };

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

  it("maps a verdict to a status state with a short description", () => {
    const clean = reviewStatusFor("clean", "https://example.test/c");
    const blocked = reviewStatusFor("changes-required", "https://example.test/c");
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
    expect(comment.endsWith("\n---\n\nNo findings.\n")).toBe(true);
  });
});

describe("GitHub response parsing", () => {
  it("parses statuses and pull request facts in GitHub's shape", () => {
    const parsed = parseCommitStatuses([status(2, "success", reviewContext, "2026-12-23T20:00:00Z")]);
    expect(parsed).toEqual([{ id: 2, state: "success", context: reviewContext, createdAt: "2026-12-23T20:00:00Z" }]);
    expect(parsePullRequestFacts({ state: "OPEN", baseRefName: "main", headRefOid: head })).toEqual(pr);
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
    expect(decide([status(1, "success", reviewContext, "2026-12-23T20:00:00Z")])).toEqual({ allowed: true });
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
