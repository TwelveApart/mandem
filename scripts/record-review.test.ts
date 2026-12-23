/** @fileoverview Tests posting the independent-review comment and status for one exact head. */
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256 } from "./check-approval";
import { fakeGithub } from "./fake-github";
import { recordReview, reviewFromArguments } from "./record-review";

const head = "a".repeat(40);
let directory: string;
let reviewFile: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "mandem-review-"));
  reviewFile = join(directory, "review.md");
  await writeFile(reviewFile, "No findings.\n");
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const flags = (overrides: Record<string, string> = {}): string[] => {
  const base: Record<string, string> = {
    "--repository": "TwelveApart/mandem",
    "--pull-request": "65",
    "--head": head,
    "--verdict": "clean",
    "--reviewer-session": "reviewer-65",
    "--review-file": reviewFile,
    ...overrides,
  };
  return [...Object.entries(base).flat(), "--author-session", "builder-64", "--author-session", "builder-64-fix"];
};

const posted = (github: ReturnType<typeof fakeGithub>, kind: "comments" | "statuses"): readonly { readonly input: unknown }[] =>
  github.calls
    .filter((call) => call.arguments_[0] === "api" && (call.arguments_[1] ?? "").includes(kind === "comments" ? "/comments" : "/statuses/"))
    .map((call) => ({ input: JSON.parse(call.input ?? "null") as unknown }));

describe("record review", () => {
  it("posts the comment first, then a success status that links to it", async () => {
    const github = fakeGithub(head);
    const request = await reviewFromArguments(flags());
    const result = await recordReview(request, github.client);
    const order = github.calls.filter((call) => call.arguments_[0] === "api").map((call) => (call.arguments_[1] ?? "").includes("/comments") ? "comment" : "status");
    expect(order).toEqual(["comment", "status"]);
    expect(result.commentUrl).toBe("https://github.com/TwelveApart/mandem/pull/65#issuecomment-9001");
    const [comment] = posted(github, "comments");
    const [status] = posted(github, "statuses");
    expect(comment?.input).toMatchObject({ body: expect.stringContaining(sha256("No findings.\n")) });
    expect(status?.input).toEqual({
      state: "success",
      context: "independent-review",
      description: "Independent review: no must-fix findings",
      target_url: "https://github.com/TwelveApart/mandem/pull/65#issuecomment-9001",
    });
    expect(github.calls.find((call) => (call.arguments_[1] ?? "").includes("/statuses/"))?.arguments_[1]).toBe(`repos/TwelveApart/mandem/statuses/${head}`);
  });

  it("posts a failure status for changes-required", async () => {
    const github = fakeGithub(head);
    await recordReview(await reviewFromArguments(flags({ "--verdict": "changes-required" })), github.client);
    expect(posted(github, "statuses")[0]?.input).toMatchObject({ state: "failure" });
  });

  it("refuses a reviewer who is an author, ignoring case, before any GitHub call", async () => {
    const github = fakeGithub(head);
    const request = await reviewFromArguments(flags({ "--reviewer-session": "Builder-64" }));
    await expect(recordReview(request, github.client)).rejects.toThrow(/did not write/u);
    expect(github.calls).toEqual([]);
  });

  it("refuses an empty author list, a missing review file and an empty review file", async () => {
    const none = await reviewFromArguments(flags().slice(0, 12));
    await expect(recordReview(none, fakeGithub(head).client)).rejects.toThrow(/author/u);
    await expect(reviewFromArguments(flags({ "--review-file": join(directory, "missing.md") }))).rejects.toThrow(/cannot read the review file/u);
    await writeFile(reviewFile, " \n");
    await expect(recordReview(await reviewFromArguments(flags()), fakeGithub(head).client)).rejects.toThrow(/review text is empty/u);
  });

  it("refuses a head that is not the pull request's current head, and posts nothing", async () => {
    const github = fakeGithub(head);
    github.pullRequest.headRefOid = "b".repeat(40);
    await expect(recordReview(await reviewFromArguments(flags()), github.client)).rejects.toThrow(/not the current head/u);
    expect(posted(github, "comments")).toEqual([]);
    expect(posted(github, "statuses")).toEqual([]);
  });

  it("refuses a closed or merged pull request and a base other than main, says what to do, and posts nothing", async () => {
    const cases: readonly { readonly change: Record<string, string>; readonly message: RegExp; readonly notMessage?: RegExp }[] = [
      { change: { state: "CLOSED" }, message: /is CLOSED.*Reopen it/u },
      { change: { state: "MERGED" }, message: /has been merged.*No review can be recorded/u, notMessage: /Reopen|Retarget/u },
      { change: { baseRefName: "staging" }, message: /targets staging.*Retarget it to main, get a fresh review of its full diff against main, then record that review/u },
    ];
    for (const { change, message, notMessage } of cases) {
      const github = fakeGithub(head);
      Object.assign(github.pullRequest, change);
      const failure: unknown = await recordReview(await reviewFromArguments(flags()), github.client).then(() => undefined, (error: unknown) => error);
      expect(String(failure)).toMatch(message);
      if (notMessage) expect(String(failure)).not.toMatch(notMessage);
      expect(String(failure)).toContain("Nothing was posted");
      expect(posted(github, "comments")).toEqual([]);
      expect(posted(github, "statuses")).toEqual([]);
    }
  });

  it("posts no status when the comment fails", async () => {
    const github = fakeGithub(head);
    github.failures.comment = "HTTP 403: Resource not accessible";
    await expect(recordReview(await reviewFromArguments(flags()), github.client)).rejects.toThrow(/no status was posted/iu);
    expect(posted(github, "statuses")).toEqual([]);
  });

  it("names the posted comment when the status fails, and says nothing is recorded", async () => {
    const github = fakeGithub(head);
    github.failures.status = "HTTP 422: Validation Failed";
    await expect(recordReview(await reviewFromArguments(flags()), github.client)).rejects.toThrow(/issuecomment-9001.*no verdict is recorded/iu);
  });

  it("refuses review text too long for a comment", async () => {
    await writeFile(reviewFile, "x".repeat(70000));
    const github = fakeGithub(head);
    await expect(recordReview(await reviewFromArguments(flags()), github.client)).rejects.toThrow(/too long/u);
    expect(github.calls.filter((call) => call.arguments_[0] === "api")).toEqual([]);
  });

  it("rejects unknown flags", async () => {
    await expect(reviewFromArguments([...flags(), "--approve", "yes"])).rejects.toThrow(/unknown flag/u);
    const run = spawnSync("bun", [join(process.cwd(), "scripts", "record-review.ts"), ...flags({ "--reviewer-session": "builder-64" })], { encoding: "utf8" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("did not write");
  });
});
