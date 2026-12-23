/** @fileoverview Tests the native-issue lookup of independent review evidence. */
import { describe, expect, it } from "vitest";
import { serializeReviewEvidence, type ReviewEvidence } from "../src/modules/architecture-standard/domain/review-evidence";
import { ReviewDeniedError, assertCleanReview, reviewRequest } from "./check-review";
import type { GitClient } from "./check-approval";

const issueId = "745eda80-1e74-4866-bc95-2f2983b31025";
const issueCommit = "9".repeat(40);
const evidence: ReviewEvidence = {
  verdict: "clean",
  issueId,
  target: { repository: "TwelveApart/mandem", pull_request: 65, head_sha: "a".repeat(40) },
  authorSessions: ["builder-64"],
  reviewerSession: "reviewer-65",
  reviewerModel: null,
  reviewSha256: "b".repeat(64),
  recordedAt: "2026-12-23T20:00:00Z",
};

interface Fixture {
  /** Commits of the requested issue ref, oldest first. */
  readonly history?: readonly string[];
  /** Commits of other issue refs, oldest first, found by the scan across all issue refs. */
  readonly others?: readonly string[];
  readonly remote?: string;
  readonly origin?: string;
}

function client(fixture: Fixture = {}): GitClient {
  const history = fixture.history ?? [serializeReviewEvidence(evidence)];
  const others = fixture.others ?? [];
  const messages = [...history, ...others];
  const sha = (index: number): string => String(index + 1).padStart(40, "0");
  const ownCommits = history.map((_, index) => sha(index));
  const allCommits = messages.map((_, index) => sha(index));
  return {
    async run(arguments_) {
      const command = arguments_.join(" ");
      if (command === "remote get-url origin") return { exitCode: 0, output: `${fixture.origin ?? "git@github.com:TwelveApart/mandem.git"}\n` };
      if (command === "ls-remote origin refs/issues/*") return { exitCode: 0, output: `${fixture.remote ?? issueCommit}\trefs/issues/${issueId}\n` };
      if (command === `rev-parse --verify --quiet refs/issues/${issueId}`) return { exitCode: 0, output: `${issueCommit}\n` };
      if (command === `rev-parse refs/issues/${issueId}`) return { exitCode: 0, output: `${issueCommit}\n` };
      if (command === `ls-remote origin refs/issues/${issueId}`) {
        return { exitCode: 0, output: `${fixture.remote ?? issueCommit}\trefs/issues/${issueId}\n` };
      }
      if (command === `rev-list refs/issues/${issueId}`) return { exitCode: 0, output: `${[...ownCommits].reverse().join("\n")}\n` };
      if (command === `rev-list --grep=Mandem-Review: ${fixture.remote ?? issueCommit}`) return { exitCode: 0, output: `${[...allCommits].reverse().join("\n")}\n` };
      const read = /^cat-file commit (\d{40})$/u.exec(command);
      if (read) {
        const message = messages[Number(read[1]) - 1];
        return message === undefined ? { exitCode: 1, output: "missing" } : { exitCode: 0, output: `tree ${"0".repeat(40)}\n\n${message}` };
      }
      const ancestry = /^merge-base --is-ancestor (\d{40}) (\d{40})$/u.exec(command);
      if (ancestry) return { exitCode: Number(ancestry[1]) <= Number(ancestry[2]) ? 0 : 1, output: "" };
      return { exitCode: 2, output: `unexpected command: ${command}` };
    },
  };
}

const request = reviewRequest(issueId, evidence.target);

describe("check review", () => {
  it("accepts a clean review of the exact head recorded in a pushed issue ref", async () => {
    await expect(assertCleanReview(request, client())).resolves.toMatchObject({
      reviewCommit: "0".repeat(39) + "1",
      reviewerSession: "reviewer-65",
    });
  });

  it("refuses when the issue ref was not pushed", async () => {
    await expect(assertCleanReview(request, client({ remote: "8".repeat(40) }))).rejects.toThrow(/missing|on origin/u);
  });

  it("refuses a review of another head, a missing review and a changes-required review", async () => {
    const changed = reviewRequest(issueId, { ...evidence.target, head_sha: "c".repeat(40) });
    await expect(assertCleanReview(changed, client())).rejects.toThrow(ReviewDeniedError);
    await expect(assertCleanReview(changed, client())).rejects.toThrow(/no clean review/);
    await expect(assertCleanReview(request, client({ history: ["Phase: review\n"] }))).rejects.toThrow(/no clean review/);
    const blocked = serializeReviewEvidence({ ...evidence, verdict: "changes-required", reviewerSession: "reviewer-66" });
    await expect(assertCleanReview(request, client({ history: [blocked] }))).rejects.toThrow(/changes/);
  });

  it("refuses a record in which the reviewer is an author, however it was written", async () => {
    const forged = serializeReviewEvidence(evidence).replace('reviewer_session: "reviewer-65"', 'reviewer_session: "builder-64"');
    await expect(assertCleanReview(request, client({ history: [forged] }))).rejects.toThrow(/did not write/);
  });

  it("refuses an operator approval record presented as a review", async () => {
    await expect(assertCleanReview(request, client({ history: ["Mandem-Approval: v1\n"] }))).rejects.toThrow(/no clean review/);
  });

  it("lets a later changes-required record in the same issue override a clean one", async () => {
    const blocked = serializeReviewEvidence({ ...evidence, verdict: "changes-required", reviewerSession: "reviewer-66" });
    await expect(assertCleanReview(request, client({ history: [serializeReviewEvidence(evidence), blocked] }))).rejects.toThrow(/changes/);
  });

  it("accepts only the repository that origin names", async () => {
    const other = reviewRequest(issueId, { ...evidence.target, repository: "BrandonJF/mandem" });
    await expect(assertCleanReview(other, client())).rejects.toThrow(/origin/);
    await expect(assertCleanReview(request, client({ origin: "https://github.com/TwelveApart/mandem" }))).resolves.toBeDefined();
    await expect(assertCleanReview(request, client({ origin: "git@github.com:Someone/else.git" }))).rejects.toThrow(/origin/);
    const lower = reviewRequest(issueId, { ...evidence.target, repository: "twelveapart/mandem" });
    await expect(assertCleanReview(lower, client())).resolves.toBeDefined();
  });

  it("refuses when a different issue holds a changes-required record for the same head", async () => {
    const otherIssue = "11538b56-bd63-42c2-8242-87ac7a76d35d";
    const blocked = serializeReviewEvidence({ ...evidence, issueId: otherIssue, verdict: "changes-required", reviewerSession: "reviewer-66" });
    await expect(assertCleanReview(request, client({ others: [blocked] }))).rejects.toThrow(/another issue/);
    const fixed = serializeReviewEvidence({ ...evidence, issueId: otherIssue, reviewerSession: "reviewer-66" });
    await expect(assertCleanReview(request, client({ others: [blocked, fixed] }))).resolves.toBeDefined();
  });

  it("fails closed on a record whose marker is under a heading line", async () => {
    const blocked = serializeReviewEvidence({ ...evidence, verdict: "changes-required", reviewerSession: "reviewer-66" });
    await expect(
      assertCleanReview(request, client({ history: [serializeReviewEvidence(evidence), `Round 2\n\n${blocked}`] })),
    ).rejects.toThrow(/malformed/);
  });

  it("says what to do next when the issue ref differs from origin or does not exist", async () => {
    await expect(assertCleanReview(request, client({ remote: "8".repeat(40) }))).rejects.toThrow(/git issue merge origin.*git push origin refs\/issues\//u);
  });

  it("does not describe cross-issue records as newer, and says how to clear them", async () => {
    const otherIssue = "11538b56-bd63-42c2-8242-87ac7a76d35d";
    const blocked = serializeReviewEvidence({ ...evidence, issueId: otherIssue, verdict: "changes-required", reviewerSession: "reviewer-66" });
    const failure = await assertCleanReview(request, client({ others: [blocked] })).catch((error: unknown) => error);
    expect(String(failure)).toMatch(/Record a clean review of this head in that issue, or fix the change and review the new head/u);
    expect(String(failure)).not.toMatch(/newer/u);
  });
});
