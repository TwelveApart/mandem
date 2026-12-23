/** @fileoverview Specifies the recorded evidence of an independent pull-request review. */
import { describe, expect, it } from "vitest";
import {
  ReviewEvidenceError,
  findBlockingReview,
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
      selectReviewEvidence([{ commit: "1".repeat(40), message: `Mandem-Review: v1\nverdict: nope\n${evidence.target.head_sha}\n` }], evidence, never),
    ).rejects.toThrow(/malformed review commit/);
  });

  it("fails closed when the marker is not on the first line of a comment", async () => {
    const blocked = serializeReviewEvidence({ ...evidence, verdict: "changes-required", reviewerSession: "reviewer-66" });
    const never = async (): Promise<boolean> => true;
    for (const heading of ["Review round 1\n\n", "# Review\n", "> "]) {
      await expect(
        selectReviewEvidence([{ commit: "1".repeat(40), message: `${heading}${blocked}` }], evidence, never),
      ).rejects.toThrow(/malformed review commit/);
    }
    for (const mention of [
      "We mention Mandem-Review: v1 inside a sentence.\n",
      "- `Mandem-Review: v1` is the marker we use\n",
      `Mandem-Review: v1 for head ${evidence.target.head_sha} is coming\n`,
    ]) {
      await expect(
        selectReviewEvidence([{ commit: "1".repeat(40), message: mention }], evidence, never),
      ).resolves.toBeUndefined();
    }
  });

  it("treats a comment with the marker and a verdict line anywhere as an attempted record", async () => {
    const blocked = serializeReviewEvidence({ ...evidence, verdict: "changes-required", reviewerSession: "reviewer-66" });
    const never = async (): Promise<boolean> => true;
    for (const message of [`Round 3: ${blocked}`, `Notes\n\n  ${blocked.replace(/\n/gu, "\n  ")}`]) {
      await expect(
        selectReviewEvidence([{ commit: "1".repeat(40), message }], evidence, never),
      ).rejects.toThrow(/malformed review commit 1{40}/u);
    }
  });

  it("ignores a malformed attempt that does not mention this head", async () => {
    const other = serializeReviewEvidence({ ...evidence, target: { ...evidence.target, head_sha: "c".repeat(40) } });
    await expect(
      selectReviewEvidence([{ commit: "1".repeat(40), message: `Heading\n${other}` }], evidence, async () => true),
    ).resolves.toBeUndefined();
  });

  it("counts a changes-required record that spells the repository differently, but not a clean one", async () => {
    const renamed = (verdict: "clean" | "changes-required") =>
      serializeReviewEvidence({ ...evidence, verdict, reviewerSession: "reviewer-66", target: { ...evidence.target, repository: "BrandonJF/mandem" } });
    const order = ["1".repeat(40), "2".repeat(40)];
    const isAncestor = async (ancestor: string, descendant: string): Promise<boolean> => order.indexOf(ancestor) <= order.indexOf(descendant);
    const withChanges = await selectReviewEvidence(
      [{ commit: order[0] ?? "", message: serializeReviewEvidence(evidence) }, { commit: order[1] ?? "", message: renamed("changes-required") }],
      evidence,
      isAncestor,
    );
    expect(withChanges).toMatchObject({ commit: order[1], clean: false });
    const withClean = await selectReviewEvidence([{ commit: order[0] ?? "", message: renamed("clean") }], evidence, isAncestor);
    expect(withClean).toBeUndefined();
  });

  it("repeats the repository comparison without regard to case", async () => {
    const lower = { ...evidence, target: { ...evidence.target, repository: "twelveapart/mandem" } };
    const selected = await selectReviewEvidence(
      [{ commit: "1".repeat(40), message: serializeReviewEvidence(lower) }],
      evidence,
      async () => true,
    );
    expect(selected?.clean).toBe(true);
  });
});

describe("blocking review in any issue", () => {
  const blocked = (issueId: string) =>
    serializeReviewEvidence({ ...evidence, issueId, verdict: "changes-required", reviewerSession: "reviewer-66" });
  const otherIssue = "11538b56-bd63-42c2-8242-87ac7a76d35d";
  const inOrder = (order: readonly string[]) => async (ancestor: string, descendant: string): Promise<boolean> =>
    order.indexOf(ancestor) <= order.indexOf(descendant);

  it("reports a changes-required record that is newest in a different issue", async () => {
    const order = ["1".repeat(40)];
    const found = await findBlockingReview(
      [{ commit: order[0] ?? "", message: blocked(otherIssue) }],
      evidence.target,
      inOrder(order),
    );
    expect(found).toMatchObject({ clean: false, evidence: { issueId: otherIssue } });
  });

  it("does not report an issue whose newest record for the head is clean, or other heads", async () => {
    const order = ["1".repeat(40), "2".repeat(40), "3".repeat(40)];
    const otherHead = serializeReviewEvidence({ ...evidence, issueId: otherIssue, verdict: "changes-required", reviewerSession: "r", target: { ...evidence.target, head_sha: "d".repeat(40) } });
    const found = await findBlockingReview(
      [
        { commit: order[0] ?? "", message: blocked(otherIssue) },
        { commit: order[1] ?? "", message: serializeReviewEvidence({ ...evidence, issueId: otherIssue }) },
        { commit: order[2] ?? "", message: otherHead },
      ],
      evidence.target,
      inOrder(order),
    );
    expect(found).toBeUndefined();
  });

  it("refuses on a malformed record about this head in another issue, and ignores one about another head", async () => {
    await expect(
      findBlockingReview([{ commit: "1".repeat(40), message: `Heading\n${blocked(otherIssue)}` }], evidence.target, async () => true),
    ).rejects.toThrow(/malformed review commit 1{40}/u);
    const elsewhere = serializeReviewEvidence({ ...evidence, issueId: otherIssue, target: { ...evidence.target, head_sha: "d".repeat(40) } });
    await expect(
      findBlockingReview([{ commit: "1".repeat(40), message: `Heading\n${elsewhere}` }], evidence.target, async () => true),
    ).resolves.toBeUndefined();
  });

  it("counts a changes-required record with another repository spelling in another issue", async () => {
    const renamed = serializeReviewEvidence({ ...evidence, issueId: otherIssue, verdict: "changes-required", reviewerSession: "reviewer-66", target: { ...evidence.target, repository: "BrandonJF/mandem" } });
    const found = await findBlockingReview([{ commit: "1".repeat(40), message: renamed }], evidence.target, async () => true);
    expect(found).toMatchObject({ clean: false });
  });

  describe("a record that cannot be parsed", () => {
    const base = serializeReviewEvidence({ ...evidence, verdict: "changes-required", reviewerSession: "reviewer-66" });
    const head = evidence.target.head_sha;
    const shapes: Record<string, string> = {
      "a short head": base.replace(head, head.slice(0, 7)),
      "an uppercase head": base.replace(head, head.toUpperCase()).replace('verdict: "changes-required"', 'verdict: "changes-required"\nstray: 1'),
      "no head": base.replace(/ {2}head_sha: .*\n/u, ""),
    };
    const otherFull = base.replace(head, "c".repeat(40)).replace("reviewer_session", "stray: 1\nreviewer_session");

    for (const [name, message] of Object.entries(shapes)) {
      it(`refuses when it has ${name}`, async () => {
        await expect(selectReviewEvidence([{ commit: "1".repeat(40), message }], evidence, async () => true)).rejects.toThrow(/malformed review commit 1{40}/u);
        await expect(findBlockingReview([{ commit: "1".repeat(40), message }], evidence.target, async () => true)).rejects.toThrow(/malformed review commit 1{40}/u);
        await expect(selectReviewEvidence([{ commit: "1".repeat(40), message: `Heading\n${message}` }], evidence, async () => true)).rejects.toThrow(/malformed/u);
      });
    }

    it("is skipped only when it names a different full 40-character head", async () => {
      await expect(selectReviewEvidence([{ commit: "1".repeat(40), message: otherFull }], evidence, async () => true)).resolves.toBeUndefined();
      await expect(findBlockingReview([{ commit: "1".repeat(40), message: otherFull }], evidence.target, async () => true)).resolves.toBeUndefined();
      const both = `${otherFull}\nalso ${head}\n`;
      await expect(selectReviewEvidence([{ commit: "1".repeat(40), message: both }], evidence, async () => true)).rejects.toThrow(/malformed/u);
    });

    it("tells the reader what to do next", async () => {
      await expect(selectReviewEvidence([{ commit: "1".repeat(40), message: shapes["no head"] ?? "" }], evidence, async () => true)).rejects.toThrow(/review of the new head/u);
      await expect(
        selectReviewEvidence(
          [{ commit: "1".repeat(40), message: serializeReviewEvidence(evidence) }, { commit: "2".repeat(40), message: serializeReviewEvidence({ ...evidence, reviewerSession: "reviewer-66" }) }],
          evidence,
          async () => false,
        ),
      ).rejects.toThrow(/record the verdict again/u);
    });
  });
});
