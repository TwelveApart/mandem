/** @fileoverview Merges one pull request only at the exact head that an independent session reviewed clean. */
import { ReviewEvidenceError } from "../src/modules/architecture-standard/domain/review-evidence";
import type { GitClient } from "./check-approval";
import { ReviewDeniedError, assertCleanReview, reviewRequest, type CleanReview, type ReviewRequest } from "./check-review";

export interface PullRequestClient {
  run(arguments_: readonly string[]): Promise<{ readonly exitCode: number; readonly output: string }>;
}

export class MergeTargetError extends Error {}

export async function mergeReviewedPullRequest(
  request: ReviewRequest,
  gh: PullRequestClient,
  requireReview: () => Promise<CleanReview>,
): Promise<void> {
  await requireReview();
  const target = request.target;
  const current = await gh.run([
    "pr",
    "view",
    String(target.pull_request),
    "--repo",
    target.repository,
    "--json",
    "headRefOid",
    "--jq",
    ".headRefOid",
  ]);
  if (current.exitCode !== 0) throw new Error(`pull-request read failed: ${current.output.trim()}`);
  if (current.output.trim() !== target.head_sha) throw new MergeTargetError("pull-request head changed after review");
  const merged = await gh.run([
    "pr",
    "merge",
    String(target.pull_request),
    "--repo",
    target.repository,
    "--merge",
    "--match-head-commit",
    target.head_sha,
  ]);
  if (merged.exitCode !== 0) throw new Error(`pull-request merge failed: ${merged.output.trim()}`);
}

const commandClient = (command: "git" | "gh"): GitClient & PullRequestClient => ({
  async run(arguments_) {
    const child = Bun.spawn([command, ...arguments_], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { exitCode, output: `${stdout}${stderr}` };
  },
});

function argument(name: string): string {
  const index = Bun.argv.indexOf(name);
  const value = index < 0 ? undefined : Bun.argv[index + 1];
  if (!value) throw new Error(`missing ${name}`);
  return value;
}

if (import.meta.main) {
  try {
    const arguments_ = Bun.argv.slice(2);
    const flags = arguments_.filter((_, index) => index % 2 === 0);
    const expected = ["--issue", "--repository", "--pull-request", "--head"];
    if (arguments_.length !== 8 || new Set(flags).size !== 4 || flags.some((flag) => !expected.includes(flag))) {
      throw new MergeTargetError("merge command has missing, duplicate, or unknown flags");
    }
    const request = reviewRequest(argument("--issue"), {
      repository: argument("--repository"),
      pull_request: Number(argument("--pull-request")),
      head_sha: argument("--head"),
    });
    const git = commandClient("git");
    await mergeReviewedPullRequest(request, commandClient("gh"), () => assertCleanReview(request, git));
    console.log(`Pull request ${request.target.pull_request} merged at ${request.target.head_sha}.`);
  } catch (error: unknown) {
    console.error(`reviewed merge failed: ${error instanceof Error ? error.message : "unexpected error"}`);
    process.exitCode = error instanceof ReviewDeniedError || error instanceof ReviewEvidenceError || error instanceof MergeTargetError ? 1 : 2;
  }
}
