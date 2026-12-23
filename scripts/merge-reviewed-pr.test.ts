/** @fileoverview Tests exact-head merging of a pull request after an independent clean review. */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mergeReviewedPullRequest, type PullRequestClient } from "./merge-reviewed-pr";
import { reviewRequest } from "./check-review";

const request = reviewRequest("745eda80-1e74-4866-bc95-2f2983b31025", {
  repository: "TwelveApart/mandem",
  pull_request: 44,
  head_sha: "a".repeat(40),
});
const review = async () => ({ reviewCommit: "1".repeat(40), reviewerSession: "reviewer" });

function gh(head = "a".repeat(40)): { readonly client: PullRequestClient; readonly calls: readonly string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    client: {
      async run(arguments_) {
        calls.push([...arguments_]);
        if (arguments_[1] === "view") return { exitCode: 0, output: `${head}\n` };
        return { exitCode: 0, output: "merged\n" };
      },
    },
  };
}

function runCommand(arguments_: readonly string[]): { readonly status: number | null; readonly stderr: string } {
  return spawnSync("bun", [join(process.cwd(), "scripts", "merge-reviewed-pr.ts"), ...arguments_], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
}

describe("reviewed PR merge", () => {
  it("classifies a malformed head as exit 1", () => {
    const result = runCommand([
      "--issue", request.issueId,
      "--repository", "TwelveApart/mandem",
      "--pull-request", "1",
      "--head", "deadbeef",
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("head_sha");
  });

  it("rejects an unknown flag, including the old approval flags", () => {
    const result = runCommand([
      "--issue", request.issueId,
      "--repository", "TwelveApart/mandem",
      "--pull-request", "1",
      "--approval", "x",
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("missing, duplicate, or unknown flags");
  });

  it("reads the PR head and uses GitHub's atomic head match after the review check", async () => {
    const fixture = gh();
    await mergeReviewedPullRequest(request, fixture.client, review);
    expect(fixture.calls).toEqual([
      ["pr", "view", "44", "--repo", "TwelveApart/mandem", "--json", "headRefOid", "--jq", ".headRefOid"],
      ["pr", "merge", "44", "--repo", "TwelveApart/mandem", "--merge", "--match-head-commit", "a".repeat(40)],
    ]);
  });

  it("makes no GitHub call without a clean review and does not merge a changed head", async () => {
    const missing = gh();
    await expect(
      mergeReviewedPullRequest(request, missing.client, async () => {
        throw new Error("no clean review");
      }),
    ).rejects.toThrow("no clean review");
    expect(missing.calls).toEqual([]);

    const stale = gh("b".repeat(40));
    await expect(mergeReviewedPullRequest(request, stale.client, review)).rejects.toThrow(/head changed/);
    expect(stale.calls).toHaveLength(1);
  });

  it("reports GitHub rejecting an atomic merge after the head read", async () => {
    const calls: string[][] = [];
    const client: PullRequestClient = {
      async run(arguments_) {
        calls.push([...arguments_]);
        return arguments_[1] === "view"
          ? { exitCode: 0, output: `${"a".repeat(40)}\n` }
          : { exitCode: 1, output: "head branch was modified" };
      },
    };
    await expect(mergeReviewedPullRequest(request, client, review)).rejects.toThrow(/head branch was modified/);
    expect(calls[1]?.slice(0, 2)).toEqual(["pr", "merge"]);
  });
});
