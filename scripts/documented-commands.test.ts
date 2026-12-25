/** @fileoverview Runs the review and merge commands exactly as the operating documents show them, against the fake GitHub client. */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256 } from "./check-approval";
import { fakeGithub, githubStatus, typedReviewComment } from "./fake-github";
import { mergeReviewedPullRequest, mergeTargetFromArguments } from "./merge-reviewed-pr";
import { recordReview, reviewFromArguments } from "./record-review";

const documents = [".agents/OPERATING.md", "docs/development/repository-hooks.md"];
const head = "a".repeat(40);
const issue = (number: number): string => `https://github.com/TwelveApart/mandem/issues/${number}`;
let directory: string;
let reviewFile: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "mandem-documented-"));
  reviewFile = join(directory, "review.md");
});
afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

/** Every `bun run <script> -- ...` the documents show, as one line, with line breaks and continuations joined. */
async function shown(script: string): Promise<readonly { readonly document: string; readonly words: readonly string[] }[]> {
  const found: { document: string; words: string[] }[] = [];
  for (const document of documents) {
    const text = await readFile(join(process.cwd(), document), "utf8");
    const pattern = new RegExp(`(?:\`|^ {4})(bun\\s+run\\s+${script}\\s+--[^\`]*?)(?:\`|\\n\\n)`, "gmsu");
    for (const match of text.matchAll(pattern)) {
      const line = (match[1] ?? "").replace(/\\\n/gu, " ").replace(/\s+/gu, " ").trim();
      found.push({ document, words: line.split(" ").slice(4) });
    }
  }
  return found;
}

/** Fills each placeholder with a real value, and drops the optional finding links when `links` is empty. */
function filled(words: readonly string[], values: Record<string, string>, links: readonly string[]): readonly string[] {
  const text = words.join(" ").replace(/\[--finding-issue <n>=<issue link> \.\.\.\]/u, links.map((link) => `--finding-issue ${link}`).join(" "));
  return text
    .split(" ")
    .filter((word) => word !== "")
    .map((word) => {
      const holes = [...word.matchAll(/<([^>]+)>/gu)];
      return holes.reduce((value, hole) => {
        const real = values[hole[1] ?? ""];
        if (real === undefined) throw new Error(`the document shows a placeholder this test does not know: ${hole[0]}`);
        return value.replace(hole[0], real);
      }, word);
    });
}

const finding = "1. the message names no file\n   Severity: minor\n   Evidence: proved\n   Counts: yes\n   Location: scripts/x.ts:12\n   Consequence: a reader cannot find the file\n   Fix: name it\n";
const report = `Verdict: clean\nReviewed: ${head}\nReview: first\n\n${finding}\nAutomated review. Checks run: none.\n`;

describe("the commands in the operating documents", () => {
  it("shows the review command and the merge command, and no verdict flag", async () => {
    expect((await shown("review:record")).length).toBeGreaterThan(0);
    expect((await shown("pr:merge:reviewed")).length).toBeGreaterThan(0);
    for (const document of documents) {
      const text = await readFile(join(process.cwd(), document), "utf8");
      expect(text, document).not.toMatch(/--verdict (clean|changes-required)/u);
    }
  });

  it("runs every review:record command as written, and records the derived verdict", async () => {
    for (const { document, words } of await shown("review:record")) {
      await writeFile(reviewFile, report);
      const github = fakeGithub(head);
      const request = await reviewFromArguments(filled(words, { number: "65", "full-sha": head, name: "someone", path: reviewFile }, []).map((word, index, all) => (all[index - 1] === "--reviewer-session" ? "operator" : word)));
      const result = await recordReview(request, github.client);
      expect(result.verdict, document).toBe("clean");
    }
  });

  it("runs every pr:merge:reviewed command as written: refused without the finding links, merged with them", async () => {
    for (const { document, words } of await shown("pr:merge:reviewed")) {
      const refusing = fakeGithub(head);
      refusing.statuses[head] = [githubStatus(11, "success", "independent-review", "2026-12-23T20:00:00Z")];
      refusing.comments[11] = { body: typedReviewComment(head, report, sha256) };
      const values = { number: "65", "full-sha": head, n: "1", "issue link": issue(7) };
      const without = mergeTargetFromArguments(filled(words, values, []));
      await expect(mergeReviewedPullRequest(without, refusing.client), document).rejects.toThrow(/--finding-issue 1=<issue link>/u);
      const merging = fakeGithub(head);
      merging.statuses[head] = refusing.statuses[head] ?? [];
      merging.comments[11] = { body: typedReviewComment(head, report, sha256) };
      merging.issues[7] = false;
      const withLinks = mergeTargetFromArguments(filled(words, values, [`1=${issue(7)}`]));
      await mergeReviewedPullRequest(withLinks, merging.client);
      expect(merging.calls.some((call) => call.arguments_[1] === "merge"), document).toBe(true);
    }
  });
});
