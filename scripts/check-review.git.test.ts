/** @fileoverview Tests review checks against real Git: a bare origin, a pushing clone and a consumer clone. */
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serializeReviewEvidence, type ReviewEvidence } from "../src/modules/architecture-standard/domain/review-evidence";
import type { GitClient } from "./check-approval";
import { assertCleanReview, reviewRequest } from "./check-review";
import { mergeReviewedPullRequest, type PullRequestClient } from "./merge-reviewed-pr";

const issueA = "745eda80-1e74-4866-bc95-2f2983b31025";
const issueB = "11538b56-bd63-42c2-8242-87ac7a76d35d";
const head = "a".repeat(40);
const clean: ReviewEvidence = {
  verdict: "clean",
  issueId: issueA,
  target: { repository: "TwelveApart/mandem", pull_request: 65, head_sha: head },
  authorSessions: ["builder"],
  reviewerSession: "reviewer-1",
  reviewerModel: null,
  reviewSha256: "b".repeat(64),
  recordedAt: "2026-12-23T20:00:00Z",
};
const changes = (overrides: Partial<ReviewEvidence>): ReviewEvidence => ({ ...clean, verdict: "changes-required", reviewerSession: "reviewer-2", ...overrides });

let directory: string;
let pusher: string;
let remote: string;

const git = (cwd: string, ...arguments_: string[]): string => execFileSync("git", arguments_, { cwd, encoding: "utf8" }).trim();

/** Real Git for every command except the origin URL, which must look like GitHub's. */
function realGit(cwd: string): GitClient {
  return {
    async run(arguments_) {
      if (arguments_.join(" ") === "remote get-url origin") return { exitCode: 0, output: "https://github.com/TwelveApart/mandem.git\n" };
      try {
        return { exitCode: 0, output: execFileSync("git", arguments_, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
      } catch (error: unknown) {
        const failure = error as { readonly status?: number; readonly stdout?: string; readonly stderr?: string };
        return { exitCode: failure.status ?? 2, output: `${failure.stdout ?? ""}${failure.stderr ?? ""}` };
      }
    },
  };
}

/** Appends a comment commit to an issue ref in the pushing clone and pushes it. */
function record(issueId: string, message: string): string {
  const reference = `refs/issues/${issueId}`;
  const parent = (() => { try { return git(pusher, "rev-parse", "--verify", "--quiet", reference); } catch { return undefined; } })();
  const tree = execFileSync("git", ["mktree"], { cwd: pusher, input: "", encoding: "utf8" }).trim();
  const commit = execFileSync("git", ["commit-tree", tree, ...(parent ? ["-p", parent] : [])], { cwd: pusher, input: message, encoding: "utf8" }).trim();
  git(pusher, "update-ref", reference, commit);
  git(pusher, "push", "-q", "origin", reference);
  return commit;
}

/** Appends a commit to a local issue ref in a consumer clone without pushing it. */
function recordLocally(path: string, issueId: string, message: string): void {
  const reference = `refs/issues/${issueId}`;
  const parent = git(path, "rev-parse", "--verify", reference);
  const tree = execFileSync("git", ["mktree"], { cwd: path, input: "", encoding: "utf8" }).trim();
  const commit = execFileSync("git", ["commit-tree", tree, "-p", parent], { cwd: path, input: message, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.x" } }).trim();
  git(path, "update-ref", reference, commit);
}

function consumer(fetch: readonly string[]): string {
  const path = join(directory, `consumer-${fetch.length}-${Math.random().toString(36).slice(2)}`);
  git(directory, "clone", "-q", remote, path);
  for (const issueId of fetch) git(path, "fetch", "-q", "origin", `refs/issues/${issueId}:refs/issues/${issueId}`);
  return path;
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "mandem-review-git-"));
  remote = join(directory, "remote.git");
  pusher = join(directory, "pusher");
  git(directory, "init", "-q", "--bare", remote);
  git(directory, "init", "-q", pusher);
  git(pusher, "config", "user.email", "test@example.com");
  git(pusher, "config", "user.name", "Test");
  git(pusher, "remote", "add", "origin", remote);
  git(pusher, "commit", "-q", "--allow-empty", "-m", "init");
  git(pusher, "push", "-q", "origin", "HEAD:refs/heads/main");
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const request = reviewRequest(issueA, clean.target);

describe("review check against real Git", () => {
  it("accepts a clean review when every issue ref on origin is present and contained", async () => {
    record(issueA, serializeReviewEvidence(clean));
    record(issueB, "Phase: work\n");
    const path = consumer([issueA, issueB]);
    await expect(assertCleanReview(request, realGit(path))).resolves.toMatchObject({ reviewerSession: "reviewer-1" });
  });

  it("refuses and names an issue ref that origin has and the clone never fetched", async () => {
    record(issueA, serializeReviewEvidence(clean));
    record(issueB, serializeReviewEvidence(changes({ issueId: issueB })));
    const path = consumer([issueA]);
    await expect(assertCleanReview(request, realGit(path))).rejects.toThrow(new RegExp(`refs/issues/${issueB} is on origin but not in this checkout`, "u"));
  });

  it("refuses and names a local copy of an issue ref that is behind origin", async () => {
    record(issueA, serializeReviewEvidence(clean));
    record(issueB, "Phase: work\n");
    const path = consumer([issueA, issueB]);
    const newer = record(issueB, serializeReviewEvidence(changes({ issueId: issueB })));
    await expect(assertCleanReview(request, realGit(path))).rejects.toThrow(new RegExp(`origin's commit ${newer} of refs/issues/${issueB}`, "u"));
  });

  it("refuses a remote commit whose object the clone does not have, and merges nothing", async () => {
    record(issueA, serializeReviewEvidence(clean));
    const path = consumer([issueA]);
    const calls: string[][] = [];
    const gh: PullRequestClient = { async run(arguments_) { calls.push([...arguments_]); return { exitCode: 0, output: `${head}\n` }; } };
    record(issueB, serializeReviewEvidence(changes({ issueId: issueB })));
    await expect(mergeReviewedPullRequest(request, gh, () => assertCleanReview(request, realGit(path)))).rejects.toThrow(/refs\/issues\//u);
    expect(calls).toEqual([]);
  });

  it("refuses when a fully fetched other issue says the same head needs changes, and clears when it is clean", async () => {
    record(issueA, serializeReviewEvidence(clean));
    record(issueB, serializeReviewEvidence(changes({ issueId: issueB })));
    const blocked = consumer([issueA, issueB]);
    await expect(assertCleanReview(request, realGit(blocked))).rejects.toThrow(/another issue/u);
    record(issueB, serializeReviewEvidence({ ...clean, issueId: issueB, reviewerSession: "reviewer-3" }));
    const cleared = consumer([issueA, issueB]);
    await expect(assertCleanReview(request, realGit(cleared))).resolves.toBeDefined();
  });

  it("counts a changes-required record that spells the repository with its old name", async () => {
    record(issueA, serializeReviewEvidence(clean));
    record(issueA, serializeReviewEvidence(changes({ target: { ...clean.target, repository: "BrandonJF/mandem" } })));
    const path = consumer([issueA]);
    await expect(assertCleanReview(request, realGit(path))).rejects.toThrow(/changes/u);
  });

  it("reads other issues at origin's commit, so an unpushed clean record does not clear a pushed changes-required one", async () => {
    record(issueA, serializeReviewEvidence(clean));
    record(issueB, serializeReviewEvidence(changes({ issueId: issueB })));
    const path = consumer([issueA, issueB]);
    recordLocally(path, issueB, serializeReviewEvidence({ ...clean, issueId: issueB, reviewerSession: "reviewer-3" }));
    await expect(assertCleanReview(request, realGit(path))).rejects.toThrow(/another issue/u);
  });

  it("refuses a pushed changes-required record whose head is short or uppercase", async () => {
    record(issueA, serializeReviewEvidence(clean));
    const changed = serializeReviewEvidence(changes({}));
    record(issueA, changed.replace(head, head.slice(0, 7)));
    await expect(assertCleanReview(request, realGit(consumer([issueA])))).rejects.toThrow(/malformed review commit/u);
  });

  it("tells a fresh clone with no issue refs to merge them first", async () => {
    record(issueA, serializeReviewEvidence(clean));
    await expect(assertCleanReview(request, realGit(consumer([])))).rejects.toThrow(/git issue merge origin/u);
  });

  it("names the issue ID when it exists neither locally nor on origin", async () => {
    record(issueB, "Phase: work\n");
    await expect(assertCleanReview(request, realGit(consumer([issueB])))).rejects.toThrow(new RegExp(`${issueA}.*not on origin.*check the issue ID`, "u"));
  });

  it("says to push when the local issue ref is ahead of origin", async () => {
    record(issueA, serializeReviewEvidence(clean));
    const path = consumer([issueA]);
    recordLocally(path, issueA, "Phase: work\n");
    await expect(assertCleanReview(request, realGit(path))).rejects.toThrow(/git push origin refs\/issues\//u);
  });
});
