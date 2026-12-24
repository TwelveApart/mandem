/** @fileoverview Tests merging a pull request on the newest independent-review status of its exact head. */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sha256 } from "./check-approval";
import { fakeGithub, githubStatus, typedReviewComment } from "./fake-github";
import { mergeReviewedPullRequest, mergeTargetFromArguments } from "./merge-reviewed-pr";

const head = "a".repeat(40);
const older = "b".repeat(40);
const target = { repository: "TwelveApart/mandem", pullRequest: 65, head };
const clean = githubStatus(11, "success", "independent-review", "2026-12-23T20:00:00Z");
const blocked = githubStatus(12, "failure", "independent-review", "2026-12-23T20:05:00Z");
const cleanAgain = githubStatus(13, "success", "independent-review", "2026-12-23T20:10:00Z");

const finding = (number: number, severity = "minor", counts = true): string =>
  `${number}. the thing fails\n   Severity: ${severity}\n   Evidence: proved\n   Counts: ${counts ? "yes" : "no"}\n${counts ? "" : "   Counts reason: it was there before\n"}   Location: src/a.ts:${number}\n   Consequence: it breaks\n   Fix: mend it\n`;
const reportOf = (findings: readonly string[] = [], verdict = "clean"): string =>
  `Verdict: ${verdict}\nReviewed: ${head}\nReview: first\n\n${findings.length === 0 ? "No findings.\n" : findings.join("\n")}\nAutomated review. Checks run: none.\n`;
/** Gives every status id used in this file a recorded review comment with the report, as `review:record` writes it. */
function recorded(github: ReturnType<typeof fakeGithub>, text = reportOf()): ReturnType<typeof fakeGithub> {
  for (const id of [11, 12, 13]) github.comments[id] = { body: typedReviewComment(head, text, sha256) };
  return github;
}
const issueLink = (number: number): string => `https://github.com/TwelveApart/mandem/issues/${number}`;
const issues = (...numbers: readonly number[]) => numbers.map((number, index) => ({ finding: index + 1, url: issueLink(number), issue: number }));

const merges = (github: ReturnType<typeof fakeGithub>): readonly (readonly string[])[] =>
  github.calls.filter((call) => call.arguments_[1] === "merge").map((call) => call.arguments_);

describe("reviewed PR merge", () => {
  it("merges with GitHub's atomic head match on a success status", async () => {
    const github = recorded(fakeGithub(head));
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
    const github = recorded(fakeGithub(head));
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
      const failing = recorded(fakeGithub(head));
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
    const github = recorded(fakeGithub(head));
    github.statuses[head] = [clean];
    github.failures.merge = "Head branch was modified. Review and try the merge again.";
    await expect(mergeReviewedPullRequest(target, github.client)).rejects.toThrow(/Head branch was modified/u);
  });

  describe("the recorded review", () => {
    const minor = finding(1);
    const oldBlocker = finding(2, "blocker", false);

    it("refuses a success status whose comment is in the old form, and says to record the review again", async () => {
      const github = fakeGithub(head);
      github.statuses[head] = [clean];
      github.comments[11] = { body: "Independent review of head " + head + ": no must-fix findings.\n\n---\n\nNo findings.\n" };
      await expect(mergeReviewedPullRequest(target, github.client)).rejects.toThrow(/not in the typed form.*Record the review again/u);
      expect(merges(github)).toEqual([]);
    });

    it("refuses a success status with no review comment behind it, or a link that is not a comment of this pull request", async () => {
      const none = fakeGithub(head);
      none.statuses[head] = [clean];
      await expect(mergeReviewedPullRequest(target, none.client)).rejects.toThrow(/review comment 11 was not found.*Record the review again/su);
      const elsewhere = recorded(fakeGithub(head));
      elsewhere.statuses[head] = [{ ...(clean as Record<string, unknown>), target_url: "https://example.test/not-a-comment" }];
      await expect(mergeReviewedPullRequest(target, elsewhere.client)).rejects.toThrow(/does not link to a review comment of pull request 65/u);
      const other = recorded(fakeGithub(head));
      other.statuses[head] = [clean];
      other.comments[11] = { body: typedReviewComment(head, reportOf(), sha256), issueNumber: 66 };
      await expect(mergeReviewedPullRequest(target, other.client)).rejects.toThrow(/belongs to another pull request/u);
      expect([...merges(none), ...merges(elsewhere), ...merges(other)]).toEqual([]);
    });

    it("refuses a comment whose text was edited after it was recorded", async () => {
      const github = fakeGithub(head);
      github.statuses[head] = [clean];
      github.comments[11] = { body: typedReviewComment(head, reportOf(), sha256).replace("No findings.", "No findings!") };
      await expect(mergeReviewedPullRequest(target, github.client)).rejects.toThrow(/changed after it was recorded/u);
      expect(merges(github)).toEqual([]);
    });

    it("refuses a success status when the recorded report says a major finding counts", async () => {
      const github = recorded(fakeGithub(head), reportOf([finding(1, "major")], "changes-required"));
      github.statuses[head] = [clean];
      await expect(mergeReviewedPullRequest(target, github.client)).rejects.toThrow(/blocker or major/u);
      expect(merges(github)).toEqual([]);
    });

    it("refuses without a link for each finding that does not block, and lists them", async () => {
      const github = recorded(fakeGithub(head), reportOf([minor, oldBlocker]));
      github.statuses[head] = [clean];
      github.issues[501] = false;
      await expect(mergeReviewedPullRequest(target, github.client)).rejects.toThrow(/2 findings do not block.*1\. minor.*2\. blocker, does not count/su);
      await expect(mergeReviewedPullRequest({ ...target, findingIssues: issues(501).slice(0, 1) }, github.client)).rejects.toThrow(/1 finding does not block.*2\. blocker/su);
      expect(merges(github)).toEqual([]);
    });

    it("refuses a link for a finding that does not exist", async () => {
      const github = recorded(fakeGithub(head), reportOf([minor]));
      github.statuses[head] = [clean];
      github.issues[501] = false;
      await expect(mergeReviewedPullRequest({ ...target, findingIssues: [...issues(501), { finding: 3, url: issueLink(501), issue: 501 }] }, github.client)).rejects.toThrow(/finding 3.*not a finding that needs an issue/u);
    });

    it("refuses a link to an issue that does not exist, or to a pull request, before merging", async () => {
      const github = recorded(fakeGithub(head), reportOf([minor]));
      github.statuses[head] = [clean];
      await expect(mergeReviewedPullRequest({ ...target, findingIssues: issues(501) }, github.client)).rejects.toThrow(/issue 501 does not exist in TwelveApart\/mandem/u);
      github.issues[501] = true;
      await expect(mergeReviewedPullRequest({ ...target, findingIssues: issues(501) }, github.client)).rejects.toThrow(/501 is a pull request, not an issue/u);
      expect(merges(github)).toEqual([]);
    });

    it("merges with the issue links in the merge commit body when every finding that does not block has one", async () => {
      const github = recorded(fakeGithub(head), reportOf([minor, oldBlocker]));
      github.statuses[head] = [clean];
      github.issues[501] = false;
      github.issues[502] = false;
      await mergeReviewedPullRequest({ ...target, findingIssues: issues(501, 502) }, github.client);
      expect(merges(github)).toEqual([[
        "pr", "merge", "65", "--repo", "TwelveApart/mandem", "--merge", "--match-head-commit", head,
        "--body", `A change\n\nReview finding 1 (minor) -> ${issueLink(501)}\nReview finding 2 (blocker, does not count) -> ${issueLink(502)}`,
      ]]);
    });

    it("keeps a closing keyword in a summary out of the merge commit, and the pull request's own title in it (#88 items 5 and 6)", async () => {
      const github = recorded(fakeGithub(head), reportOf([minor.replace("the thing fails", "a retry of the command that closes #64 fails")]));
      github.statuses[head] = [clean];
      github.issues[501] = false;
      github.pullRequest.title = "Fix the retry";
      await mergeReviewedPullRequest({ ...target, findingIssues: issues(501) }, github.client);
      const body = merges(github)[0]?.[9] ?? "";
      expect(body).toBe(`Fix the retry\n\nReview finding 1 (minor) -> ${issueLink(501)}`);
      expect(body).not.toMatch(/closes|#64/u);
    });

    it("says to record the review again when the review comment was deleted, and does not say to try again (#88 item 3)", async () => {
      for (const text of ["gh: Not Found (HTTP 404)", "gh: Gone (HTTP 410)"]) {
        const github = fakeGithub(head);
        github.statuses[head] = [clean];
        github.commentFailures[11] = text;
        const failure: unknown = await mergeReviewedPullRequest(target, github.client).then(() => undefined, (error: unknown) => error);
        expect(String(failure), text).toMatch(/review comment 11 was not found.*Record the review again with bun run review:record/su);
        expect(String(failure)).not.toMatch(/Try again/u);
        expect((failure as { exitCode?: number }).exitCode).toBe(1);
      }
    });

    it("says to give another issue when a linked issue was deleted, deleted for good or moved out (#88 item 3)", async () => {
      for (const text of ["gh: Not Found (HTTP 404)", "gh: Gone (HTTP 410)"]) {
        const github = recorded(fakeGithub(head), reportOf([minor]));
        github.statuses[head] = [clean];
        github.issueFailures[501] = text;
        const failure: unknown = await mergeReviewedPullRequest({ ...target, findingIssues: issues(501) }, github.client).then(() => undefined, (error: unknown) => error);
        expect(String(failure), text).toMatch(/issue 501 does not exist in TwelveApart\/mandem.*another issue/su);
        expect(String(failure)).not.toMatch(/Try again/u);
        expect((failure as { exitCode?: number }).exitCode).toBe(1);
      }
    });

    it("refuses a closed issue, an issue of another repository and an issue that this pull request closes (#88 item 4)", async () => {
      const cases: readonly { readonly answer: Record<string, unknown>; readonly closing?: number; readonly message: RegExp }[] = [
        { answer: { state: "closed" }, message: /issue 501 is closed.*open issue in TwelveApart\/mandem/su },
        { answer: { repository_url: "https://api.github.com/repos/Other/repo" }, message: /issue 501 is in Other\/repo, not TwelveApart\/mandem/u },
        { answer: {}, closing: 501, message: /issue 501 is closed by this pull request.*another open issue/su },
      ];
      for (const { answer, closing, message } of cases) {
        const github = recorded(fakeGithub(head), reportOf([minor]));
        github.statuses[head] = [clean];
        github.issues[501] = false;
        github.issueAnswers[501] = answer;
        if (closing) github.pullRequest.closingIssuesReferences = [{ number: closing, repository: { name: "mandem", owner: { login: "TwelveApart" } } }];
        await expect(mergeReviewedPullRequest({ ...target, findingIssues: issues(501) }, github.client)).rejects.toThrow(message);
        expect(merges(github)).toEqual([]);
      }
    });

    it("accepts an issue that the pull request closes in another repository's name", async () => {
      const github = recorded(fakeGithub(head), reportOf([minor]));
      github.statuses[head] = [clean];
      github.issues[501] = false;
      github.pullRequest.closingIssuesReferences = [{ number: 501, repository: { name: "other", owner: { login: "Someone" } } }];
      await mergeReviewedPullRequest({ ...target, findingIssues: issues(501) }, github.client);
      expect(merges(github)).toHaveLength(1);
    });

    it("refuses a link that GitHub cannot answer for and says to try again", async () => {
      const github = recorded(fakeGithub(head), reportOf([minor]));
      github.statuses[head] = [clean];
      github.issues[501] = false;
      const run = github.client.run.bind(github.client);
      github.client.run = async (arguments_, input) => ((arguments_[1] ?? "").endsWith("/issues/501") ? { exitCode: 1, output: "", errorOutput: "HTTP 502: Bad Gateway" } : run(arguments_, input));
      await expect(mergeReviewedPullRequest({ ...target, findingIssues: issues(501) }, github.client)).rejects.toThrow(/502.*Try again/u);
    });
  });

  describe("the command line", () => {
    const base = ["--repository", "TwelveApart/mandem", "--pull-request", "65", "--head", head];

    it("reads the head and any number of --finding-issue flags", () => {
      expect(mergeTargetFromArguments([...base, "--finding-issue", `1=${issueLink(7)}`, "--finding-issue", `2=${issueLink(7)}`])).toEqual({ ...target, findingIssues: [{ finding: 1, issue: 7, url: issueLink(7) }, { finding: 2, issue: 7, url: issueLink(7) }] });
      expect(mergeTargetFromArguments(base).findingIssues).toEqual([]);
    });

    it("refuses a missing, duplicate or unknown flag, a bad link and a dangling flag", () => {
      expect(() => mergeTargetFromArguments(base.slice(0, 4))).toThrow(/missing, duplicate, or unknown flags/u);
      expect(() => mergeTargetFromArguments([...base, "--head", head])).toThrow(/missing, duplicate, or unknown flags/u);
      expect(() => mergeTargetFromArguments([...base, "--issue", "x"])).toThrow(/missing, duplicate, or unknown flags/u);
      expect(() => mergeTargetFromArguments([...base, "--finding-issue"])).toThrow(/missing, duplicate, or unknown flags/u);
      expect(() => mergeTargetFromArguments([...base, "--finding-issue", "1=https://example.test/x"])).toThrow(/must be an issue of TwelveApart\/mandem/u);
    });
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
