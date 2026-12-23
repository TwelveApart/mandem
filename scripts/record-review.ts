/** @fileoverview Prints the canonical record of one independent pull-request review for the native issue. */
import { readFile } from "node:fs/promises";
import {
  ReviewEvidenceError,
  serializeReviewEvidence,
  type ReviewEvidence,
  type ReviewVerdict,
} from "../src/modules/architecture-standard/domain/review-evidence";
import { sha256 } from "./check-approval";

const singleFlags = ["--issue", "--repository", "--pull-request", "--head", "--verdict", "--reviewer-session", "--reviewer-model", "--review-file"];
const repeatableFlags = ["--author-session"];

export async function reviewEvidenceFromArguments(arguments_: readonly string[], recordedAt: string): Promise<ReviewEvidence> {
  const single = new Map<string, string>();
  const authors: string[] = [];
  for (let index = 0; index < arguments_.length; index += 2) {
    const flag = arguments_[index] ?? "";
    const value = arguments_[index + 1];
    if (value === undefined) throw new ReviewEvidenceError(`missing value after ${flag}`);
    if (repeatableFlags.includes(flag)) authors.push(value);
    else if (singleFlags.includes(flag) && !single.has(flag)) single.set(flag, value);
    else throw new ReviewEvidenceError(`unknown flag or duplicate flag ${flag}`);
  }
  const required = (flag: string): string => {
    const value = single.get(flag);
    if (value === undefined) throw new ReviewEvidenceError(`missing ${flag}`);
    return value;
  };
  const reviewFile = required("--review-file");
  return {
    verdict: required("--verdict") as ReviewVerdict,
    issueId: required("--issue"),
    target: {
      repository: required("--repository"),
      pull_request: Number(required("--pull-request")),
      head_sha: required("--head"),
    },
    authorSessions: [...authors].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
    reviewerSession: required("--reviewer-session"),
    reviewerModel: single.get("--reviewer-model") ?? null,
    reviewSha256: sha256(await readFile(reviewFile, "utf8")),
    recordedAt,
  };
}

if (import.meta.main) {
  try {
    const recordedAt = new Date().toISOString().replace(/\.\d{3}Z$/u, "Z");
    const evidence = await reviewEvidenceFromArguments(Bun.argv.slice(2), recordedAt);
    process.stdout.write(serializeReviewEvidence(evidence));
  } catch (error: unknown) {
    console.error(`review record failed: ${error instanceof Error ? error.message : "unexpected error"}`);
    process.exitCode = error instanceof ReviewEvidenceError ? 1 : 2;
  }
}
