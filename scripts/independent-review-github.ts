/** @fileoverview Reads pull-request facts and review statuses from GitHub through the gh command. */
import {
  IndependentReviewError,
  parseCommitStatuses,
  parsePullRequestFacts,
  type CommitStatus,
  type PullRequestFacts,
} from "../src/modules/architecture-standard/domain/independent-review";

export interface GhResult {
  readonly exitCode: number;
  /** Standard output only, so a warning on standard error cannot corrupt JSON. */
  readonly output: string;
  readonly errorOutput: string;
}

export interface GhClient {
  run(arguments_: readonly string[], input?: string): Promise<GhResult>;
}

/** A refusal that the operator can act on (exit 1) or a failure to reach GitHub (exit 2). */
export class ReviewCommandError extends Error {
  constructor(message: string, readonly exitCode: 1 | 2) {
    super(message);
  }
}

export const apiVersionHeader = "X-GitHub-Api-Version: 2026-03-10";
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

export const ghCommand: GhClient = {
  async run(arguments_, input) {
    const child = Bun.spawn(["gh", ...arguments_], { cwd: process.cwd(), stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe" });
    const [output, errorOutput, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { exitCode, output, errorOutput };
  },
};

export function assertRepository(repository: string): void {
  if (!repositoryPattern.test(repository)) throw new ReviewCommandError("--repository must be owner/name", 1);
}

export function assertPullRequestNumber(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new ReviewCommandError("--pull-request must be a positive integer", 1);
}

export function failure(result: GhResult): string {
  return (result.errorOutput.trim() || result.output.trim() || `exit ${result.exitCode}`).split("\n").slice(0, 5).join(" ");
}

export function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ReviewCommandError(`GitHub returned ${what} that is not JSON. Nothing was changed. Try again.`, 2);
  }
}

export async function readPullRequest(gh: GhClient, repository: string, pullRequest: number): Promise<PullRequestFacts> {
  const result = await gh.run(["pr", "view", String(pullRequest), "--repo", repository, "--json", "state,baseRefName,headRefOid"]);
  if (result.exitCode !== 0) throw new ReviewCommandError(`could not read pull request ${pullRequest}: ${failure(result)}. Nothing was changed. Try again.`, 2);
  try {
    return parsePullRequestFacts(parseJson(result.output, "the pull request"));
  } catch (error: unknown) {
    if (error instanceof IndependentReviewError) throw new ReviewCommandError(`${error.message}. Nothing was changed. Try again.`, 2);
    throw error;
  }
}

/** Reads the newest 100 statuses on a commit. GitHub lists them newest first, up to 100 a page. */
export async function readStatuses(gh: GhClient, repository: string, head: string): Promise<readonly CommitStatus[]> {
  const result = await gh.run(["api", `repos/${repository}/commits/${head}/statuses?per_page=100`, "-H", apiVersionHeader]);
  if (result.exitCode !== 0) throw new ReviewCommandError(`could not read the statuses of ${head}: ${failure(result)}. Nothing was changed. Try again.`, 2);
  try {
    return parseCommitStatuses(parseJson(result.output, "the statuses"));
  } catch (error: unknown) {
    if (error instanceof IndependentReviewError) throw new ReviewCommandError(`${error.message}. Nothing was changed. Try again.`, 2);
    throw error;
  }
}
