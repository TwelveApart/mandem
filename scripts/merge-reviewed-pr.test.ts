/** @fileoverview Tests merging a pull request on the newest independent-review status of its exact head. */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fakeGithub, githubStatus } from "./fake-github";
import { mergeReviewedPullRequest } from "./merge-reviewed-pr";

const head = "a".repeat(40);
const older = "b".repeat(40);
const target = { repository: "TwelveApart/mandem", pullRequest: 65, head };
const clean = githubStatus(11, "success", "independent-review", "2026-12-23T20:00:00Z");
const blocked = githubStatus(12, "failure", "independent-review", "2026-12-23T20:05:00Z");
const cleanAgain = githubStatus(13, "success", "independent-review", "2026-12-23T20:10:00Z");

const merges = (github: ReturnType<typeof fakeGithub>): readonly (readonly string[])[] =>
  github.calls.filter((call) => call.arguments_[1] === "merge").map((call) => call.arguments_);

describe("reviewed PR merge", () => {
  it("merges with GitHub's atomic head match on a success status", async () => {
    const github = fakeGithub(head);
    github.statuses[head] = [clean];
    await mergeReviewedPullRequest(target, github.client);
    expect(merges(github)).toEqual([["pr", "merge", "65", "--repo", "TwelveApart/mandem", "--merge", "--match-head-commit", head]]);
  });

  it("refuses clean then changes-required on one head", async () => {
    const github = fakeGithub(head);
    github.statuses[head] = [blocked, clean];
    await expect(mergeReviewedPullRequest(target, github.client)).rejects.toThrow(/asks for changes/u);
    expect(merges(github)).toEqual([]);
  });

  it("merges changes-required then clean on the same head", async () => {
    const github = fakeGithub(head);
    github.statuses[head] = [cleanAgain, blocked, clean];
    await mergeReviewedPullRequest(target, github.client);
    expect(merges(github)).toHaveLength(1);
  });

  it("refuses a status that exists only on an older head", async () => {
    const github = fakeGithub(head);
    github.statuses[older] = [clean];
    await expect(mergeReviewedPullRequest(target, github.client)).rejects.toThrow(/no independent-review status on a{40}/u);
    expect(merges(github)).toEqual([]);
  });

  it("refuses a moved head without reading statuses or merging", async () => {
    const github = fakeGithub(head);
    github.pullRequest.headRefOid = older;
    github.statuses[head] = [clean];
    await expect(mergeReviewedPullRequest(target, github.client)).rejects.toThrow(/head changed/u);
    expect(merges(github)).toEqual([]);
  });

  it("refuses a closed pull request and a base other than main", async () => {
    const closed = fakeGithub(head);
    closed.pullRequest.state = "CLOSED";
    closed.statuses[head] = [clean];
    await expect(mergeReviewedPullRequest(target, closed.client)).rejects.toThrow(/CLOSED/u);
    const staging = fakeGithub(head);
    staging.pullRequest.baseRefName = "staging";
    staging.statuses[head] = [clean];
    await expect(mergeReviewedPullRequest(target, staging.client)).rejects.toThrow(/staging, not main/u);
    expect([...merges(closed), ...merges(staging)]).toEqual([]);
  });

  it("refuses another context's success, a pending status and an error status", async () => {
    const other = fakeGithub(head);
    other.statuses[head] = [githubStatus(1, "success", "repository-quality", "2026-12-23T20:00:00Z")];
    await expect(mergeReviewedPullRequest(target, other.client)).rejects.toThrow(/no independent-review status/u);
    const pending = fakeGithub(head);
    pending.statuses[head] = [githubStatus(1, "pending", "independent-review", "2026-12-23T20:00:00Z")];
    await expect(mergeReviewedPullRequest(target, pending.client)).rejects.toThrow(/pending/u);
    const errored = fakeGithub(head);
    errored.statuses[head] = [githubStatus(1, "error", "independent-review", "2026-12-23T20:00:00Z")];
    await expect(mergeReviewedPullRequest(target, errored.client)).rejects.toThrow(/error, not success/u);
  });

  it("refuses on a GitHub error or an unreadable answer and says to try again", async () => {
    for (const step of ["view", "statuses"] as const) {
      const failing = fakeGithub(head);
      failing.statuses[head] = [clean];
      failing.failures[step] = "HTTP 502: Bad Gateway";
      await expect(mergeReviewedPullRequest(target, failing.client)).rejects.toThrow(/502.*Try again/u);
      expect(merges(failing)).toEqual([]);
    }
    const garbled = fakeGithub(head);
    garbled.raw.statuses = "<html>rate limited</html>";
    await expect(mergeReviewedPullRequest(target, garbled.client)).rejects.toThrow(/not JSON.*Try again/u);
    const wrongShape = fakeGithub(head);
    wrongShape.raw.statuses = '{"message":"Not Found"}';
    await expect(mergeReviewedPullRequest(target, wrongShape.client)).rejects.toThrow(/list of statuses/u);
    expect([...merges(garbled), ...merges(wrongShape)]).toEqual([]);
  });

  it("reports GitHub rejecting the atomic merge", async () => {
    const github = fakeGithub(head);
    github.statuses[head] = [clean];
    github.failures.merge = "Head branch was modified. Review and try the merge again.";
    await expect(mergeReviewedPullRequest(target, github.client)).rejects.toThrow(/Head branch was modified/u);
  });

  it("rejects bad arguments before any GitHub call", () => {
    const script = join(process.cwd(), "scripts", "merge-reviewed-pr.ts");
    const short = spawnSync("bun", [script, "--repository", "TwelveApart/mandem", "--pull-request", "1", "--head", "deadbeef"], { encoding: "utf8" });
    expect(short.status).toBe(1);
    expect(short.stderr).toContain("40-character");
    const unknown = spawnSync("bun", [script, "--repository", "TwelveApart/mandem", "--pull-request", "1", "--issue", "x"], { encoding: "utf8" });
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain("missing, duplicate, or unknown flags");
  });
});
