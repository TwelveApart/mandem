/** @fileoverview Tests the command that prints a canonical independent-review record. */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseReviewEvidence } from "../src/modules/architecture-standard/domain/review-evidence";
import { sha256 } from "./check-approval";
import { reviewEvidenceFromArguments } from "./record-review";

const issueId = "745eda80-1e74-4866-bc95-2f2983b31025";

async function withReview<T>(run: (path: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "mandem-review-"));
  try {
    const path = join(directory, "review.md");
    await writeFile(path, "No findings.\n");
    return await run(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const base = (path: string): readonly string[] => [
  "--issue", issueId,
  "--repository", "TwelveApart/mandem",
  "--pull-request", "65",
  "--head", "a".repeat(40),
  "--verdict", "clean",
  "--author-session", "builder-64",
  "--author-session", "builder-64-fix",
  "--reviewer-session", "reviewer-65",
  "--review-file", path,
];

describe("record review", () => {
  it("builds the record from the review file digest and sorts the author sessions", async () => {
    await withReview(async (path) => {
      const evidence = await reviewEvidenceFromArguments([...base(path), "--reviewer-model", "claude-opus-5-6"], "2026-12-23T20:00:00Z");
      expect(evidence).toMatchObject({
        verdict: "clean",
        authorSessions: ["builder-64", "builder-64-fix"],
        reviewerSession: "reviewer-65",
        reviewerModel: "claude-opus-5-6",
        reviewSha256: sha256("No findings.\n"),
      });
    });
  });

  it("prints a record that parses, and exits 1 when the reviewer is an author or the repository is not origin's", async () => {
    await withReview(async (path) => {
      const script = join(process.cwd(), "scripts", "record-review.ts");
      const checkout = await mkdtemp(join(tmpdir(), "mandem-review-origin-"));
      execFileSync("git", ["init", "-q", checkout]);
      execFileSync("git", ["remote", "add", "origin", "https://github.com/TwelveApart/mandem.git"], { cwd: checkout });
      const wrongName = base(path).map((value) => (value === "TwelveApart/mandem" ? "BrandonJF/mandem" : value));
      const renamed = spawnSync("bun", [script, ...wrongName], { cwd: checkout, encoding: "utf8" });
      expect(renamed.status).toBe(1);
      expect(renamed.stdout).toBe("");
      expect(renamed.stderr).toContain("origin");
      const printed = spawnSync("bun", [script, ...base(path)], { cwd: checkout, encoding: "utf8" });
      expect(printed.status).toBe(0);
      expect(parseReviewEvidence(printed.stdout).reviewerSession).toBe("reviewer-65");

      const arguments_ = base(path).map((value) => (value === "reviewer-65" ? "builder-64" : value));
      const refused = spawnSync("bun", [script, ...arguments_], { cwd: checkout, encoding: "utf8" });
      await rm(checkout, { recursive: true, force: true });
      expect(refused.status).toBe(1);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toContain("did not write");
    });
  });

  it("rejects missing and unknown flags", async () => {
    await withReview(async (path) => {
      await expect(reviewEvidenceFromArguments(base(path).slice(2), "2026-12-23T20:00:00Z")).rejects.toThrow(/--issue/);
      await expect(reviewEvidenceFromArguments([...base(path), "--approve", "yes"], "2026-12-23T20:00:00Z")).rejects.toThrow(/unknown flag/);
    });
  });
});
