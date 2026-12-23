/** @fileoverview Tests the native-issue lookup of independent review evidence. */
import { describe, expect, it } from "vitest";
import { serializeReviewEvidence, type ReviewEvidence } from "../src/modules/architecture-standard/domain/review-evidence";
import { ReviewDeniedError, assertCleanReview, reviewRequest } from "./check-review";
import type { GitClient } from "./check-approval";

const issueId = "745eda80-1e74-4866-bc95-2f2983b31025";
const issueCommit = "2".repeat(40);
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

function client(options: { readonly remote?: string; readonly message?: string } = {}): GitClient {
  return {
    async run(arguments_) {
      const command = arguments_.join(" ");
      if (command === `rev-parse refs/issues/${issueId}`) return { exitCode: 0, output: `${issueCommit}\n` };
      if (command === `ls-remote origin refs/issues/${issueId}`) {
        return { exitCode: 0, output: `${options.remote ?? issueCommit}\trefs/issues/${issueId}\n` };
      }
      if (command === `rev-list refs/issues/${issueId}`) return { exitCode: 0, output: `${issueCommit}\n` };
      if (command === `cat-file commit ${issueCommit}`) {
        return { exitCode: 0, output: `tree ${"0".repeat(40)}\n\n${options.message ?? serializeReviewEvidence(evidence)}` };
      }
      if (command === `merge-base --is-ancestor ${issueCommit} ${issueCommit}`) return { exitCode: 0, output: "" };
      return { exitCode: 2, output: `unexpected command: ${command}` };
    },
  };
}

const request = reviewRequest(issueId, evidence.target);

describe("check review", () => {
  it("accepts a clean review of the exact head recorded in a pushed issue ref", async () => {
    await expect(assertCleanReview(request, client())).resolves.toMatchObject({
      reviewCommit: issueCommit,
      reviewerSession: "reviewer-65",
    });
  });

  it("refuses when the issue ref was not pushed", async () => {
    await expect(assertCleanReview(request, client({ remote: "9".repeat(40) }))).rejects.toThrow(/differ/);
  });

  it("refuses a review of another head, a missing review and a changes-required review", async () => {
    const changed = reviewRequest(issueId, { ...evidence.target, head_sha: "c".repeat(40) });
    await expect(assertCleanReview(changed, client())).rejects.toThrow(ReviewDeniedError);
    await expect(assertCleanReview(changed, client())).rejects.toThrow(/no clean review/);
    await expect(assertCleanReview(request, client({ message: "Phase: review\n" }))).rejects.toThrow(/no clean review/);
    const blocked = serializeReviewEvidence({ ...evidence, verdict: "changes-required" });
    await expect(assertCleanReview(request, client({ message: blocked }))).rejects.toThrow(/changes/);
  });

  it("refuses a record in which the reviewer is an author, however it was written", async () => {
    const forged = serializeReviewEvidence(evidence).replace('reviewer_session: "reviewer-65"', 'reviewer_session: "builder-64"');
    await expect(assertCleanReview(request, client({ message: forged }))).rejects.toThrow(/did not write/);
  });

  it("refuses an operator approval record presented as a review", async () => {
    await expect(assertCleanReview(request, client({ message: "Mandem-Approval: v1\n" }))).rejects.toThrow(/no clean review/);
  });
});
