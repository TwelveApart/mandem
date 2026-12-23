/** @fileoverview Specifies the recorded evidence of an independent pull-request review. */
import { describe, expect, it } from "vitest";
import {
  ReviewEvidenceError,
  parseReviewEvidence,
  selectReviewEvidence,
  serializeReviewEvidence,
  type ReviewEvidence,
} from "./review-evidence";

const evidence: ReviewEvidence = {
  verdict: "clean",
  issueId: "745eda80-1e74-4866-bc95-2f2983b31025",
  target: { repository: "TwelveApart/mandem", pull_request: 65, head_sha: "a".repeat(40) },
  authorSessions: ["builder-64"],
  reviewerSession: "reviewer-65",
  reviewerModel: "claude-opus-5-6",
  reviewSha256: "b".repeat(64),
  recordedAt: "2026-12-23T20:00:00Z",
};

describe("review evidence", () => {
  it("serializes and parses the canonical record exactly", () => {
    const serialized = serializeReviewEvidence(evidence);
    expect(serialized).toBe(
      "Mandem-Review: v1\n" +
        'verdict: "clean"\n' +
        'issue_id: "745eda80-1e74-4866-bc95-2f2983b31025"\n' +
        "target:\n" +
        '  repository: "TwelveApart/mandem"\n' +
        "  pull_request: 65\n" +
        `  head_sha: "${"a".repeat(40)}"\n` +
        'author_sessions: ["builder-64"]\n' +
        'reviewer_session: "reviewer-65"\n' +
        'reviewer_model: "claude-opus-5-6"\n' +
        `review_sha256: "${"b".repeat(64)}"\n` +
        'recorded_at: "2026-12-23T20:00:00Z"\n',
    );
    expect(parseReviewEvidence(serialized)).toEqual(evidence);
    expect(parseReviewEvidence(serializeReviewEvidence({ ...evidence, reviewerModel: null }))).toEqual({
      ...evidence,
      reviewerModel: null,
    });
  });

  it("rejects a reviewer who is also an author of the change", () => {
    expect(() => serializeReviewEvidence({ ...evidence, reviewerSession: "builder-64" })).toThrow(/did not write/);
    expect(() => serializeReviewEvidence({ ...evidence, reviewerSession: "Builder-64" })).toThrow(/did not write/);
  });

  it("rejects missing authors, unsorted authors, bad digests, bad heads and bad repositories", () => {
    expect(() => serializeReviewEvidence({ ...evidence, authorSessions: [] })).toThrow(ReviewEvidenceError);
    expect(() => serializeReviewEvidence({ ...evidence, authorSessions: ["b", "a"] })).toThrow(/sorted/);
    expect(() => serializeReviewEvidence({ ...evidence, authorSessions: ["a", "a"] })).toThrow(/sorted/);
    expect(() => serializeReviewEvidence({ ...evidence, reviewSha256: "short" })).toThrow(/review_sha256/);
    expect(() => serializeReviewEvidence({ ...evidence, target: { ...evidence.target, head_sha: "deadbeef" } })).toThrow(/head_sha/);
    expect(() => serializeReviewEvidence({ ...evidence, target: { ...evidence.target, repository: "not a repo" } })).toThrow(/repository/);
    expect(() => serializeReviewEvidence({ ...evidence, reviewerSession: " " })).toThrow(/reviewer_session/);
  });

  it("rejects non-canonical, extended and truncated text", () => {
    const serialized = serializeReviewEvidence(evidence);
    expect(() => parseReviewEvidence(serialized.replace("\n", "\r\n"))).toThrow(ReviewEvidenceError);
    expect(() => parseReviewEvidence(`${serialized}extra: 1\n`)).toThrow(/extra/);
    expect(() => parseReviewEvidence(serialized.replace(/recorded_at.*\n/u, ""))).toThrow(ReviewEvidenceError);
    expect(() => parseReviewEvidence(serialized.replace('verdict: "clean"', 'verdict: "approved"'))).toThrow(/verdict/);
  });

  it("selects the record for the exact target and ignores other heads and other messages", async () => {
    const other = { ...evidence, target: { ...evidence.target, head_sha: "c".repeat(40) } };
    const isAncestor = async (ancestor: string, descendant: string): Promise<boolean> => ancestor === descendant;
    const selected = await selectReviewEvidence(
      [
        { commit: "1".repeat(40), message: serializeReviewEvidence(other) },
        { commit: "2".repeat(40), message: "Phase: review\n" },
        { commit: "3".repeat(40), message: serializeReviewEvidence(evidence) },
      ],
      evidence,
      isAncestor,
    );
    expect(selected).toMatchObject({ commit: "3".repeat(40), clean: true });
    await expect(selectReviewEvidence([], evidence, isAncestor)).resolves.toBeUndefined();
  });

  it("lets a later changes-required record for the same head override an earlier clean one", async () => {
    const blocked = { ...evidence, verdict: "changes-required" as const, reviewerSession: "reviewer-66" };
    const order = ["1".repeat(40), "2".repeat(40)];
    const isAncestor = async (ancestor: string, descendant: string): Promise<boolean> =>
      order.indexOf(ancestor) <= order.indexOf(descendant);
    const selected = await selectReviewEvidence(
      [
        { commit: order[0] ?? "", message: serializeReviewEvidence(evidence) },
        { commit: order[1] ?? "", message: serializeReviewEvidence(blocked) },
      ],
      evidence,
      isAncestor,
    );
    expect(selected).toMatchObject({ commit: order[1], clean: false });
  });

  it("fails closed on incomparable records and on a malformed review commit", async () => {
    const blocked = { ...evidence, verdict: "changes-required" as const, reviewerSession: "reviewer-66" };
    const never = async (): Promise<boolean> => false;
    await expect(
      selectReviewEvidence(
        [
          { commit: "1".repeat(40), message: serializeReviewEvidence(evidence) },
          { commit: "2".repeat(40), message: serializeReviewEvidence(blocked) },
        ],
        evidence,
        never,
      ),
    ).rejects.toThrow(/incomparable/);
    await expect(
      selectReviewEvidence([{ commit: "1".repeat(40), message: "Mandem-Review: v1\nverdict: nope\n" }], evidence, never),
    ).rejects.toThrow(/malformed review commit/);
  });
});
