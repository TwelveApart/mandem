/** @fileoverview A fake gh command that answers with the response shapes GitHub documents. */
import type { GhClient, GhResult } from "./independent-review-github";

export interface FakeCall {
  readonly arguments_: readonly string[];
  readonly input: string | undefined;
}

export interface FakeGithub {
  pullRequest: { state: string; baseRefName: string; headRefOid: string; title?: string; closingIssuesReferences?: readonly { number: number; repository?: { name: string; owner: { login: string } } }[] };
  /** Statuses by commit, in the order GitHub would return them. */
  statuses: Record<string, readonly unknown[]>;
  /** Review comments by id, as the comments endpoint returns them. A comment that is not here is not found. */
  comments: Record<number, { readonly body: string; readonly issueNumber?: number }>;
  /** Issues by number: `true` for a pull request, `false` for an issue. One that is not here is not found. */
  issues: Record<number, boolean>;
  /** Fields of an issue's answer that replace the defaults (state open, repository TwelveApart/mandem), by number. */
  issueAnswers: Record<number, Record<string, unknown>>;
  /** Text for a read of one issue that should fail, by number. */
  issueFailures: Record<number, string>;
  /** Text for a read of one review comment that should fail, by id. */
  commentFailures: Record<number, string>;
  /** Text for a call that should fail, by step. */
  failures: Partial<Record<"view" | "statuses" | "comment" | "status" | "merge", string>>;
  /** Raw output that replaces a successful answer, by step. */
  raw: Partial<Record<"view" | "statuses", string>>;
  readonly calls: FakeCall[];
  readonly client: GhClient;
}

/** A status as GitHub's "list commit statuses" endpoint returns it. */
export function githubStatus(id: number, state: string, context: string, createdAt: string): unknown {
  return {
    url: `https://api.github.com/repos/TwelveApart/mandem/statuses/${id}`,
    avatar_url: "https://avatars.githubusercontent.com/u/1?v=4",
    id,
    node_id: `SC_kwDO${id}`,
    state,
    description: "text",
    target_url: `https://github.com/TwelveApart/mandem/pull/65#issuecomment-${id}`,
    context,
    created_at: createdAt,
    updated_at: createdAt,
    creator: { login: "someone", id: 1, node_id: "MDQ6VXNlcjE=", type: "User", site_admin: false },
  };
}

const ok = (output: string): GhResult => ({ exitCode: 0, output, errorOutput: "" });
const fail = (message: string): GhResult => ({ exitCode: 1, output: "", errorOutput: `${message}\n` });

export function fakeGithub(head: string): FakeGithub {
  const calls: FakeCall[] = [];
  const state: FakeGithub = {
    pullRequest: { state: "OPEN", baseRefName: "main", headRefOid: head, title: "A change", closingIssuesReferences: [] },
    statuses: {},
    comments: {},
    issues: {},
    issueAnswers: {},
    issueFailures: {},
    commentFailures: {},
    failures: {},
    raw: {},
    calls,
    client: {
      async run(arguments_, input) {
        calls.push({ arguments_: [...arguments_], input });
        const [command, second] = arguments_;
        if (command === "pr" && second === "view") {
          if (state.failures.view) return fail(state.failures.view);
          return ok(state.raw.view ?? `${JSON.stringify(state.pullRequest)}\n`);
        }
        if (command === "pr" && second === "merge") return state.failures.merge ? fail(state.failures.merge) : ok("");
        if (command === "api" && /\/commits\/[0-9a-f]{40}\/statuses\?per_page=100$/u.test(arguments_[1] ?? "")) {
          if (state.failures.statuses) return fail(state.failures.statuses);
          const sha = /\/commits\/([0-9a-f]{40})\//u.exec(arguments_[1] ?? "")?.[1] ?? "";
          return ok(state.raw.statuses ?? `${JSON.stringify(state.statuses[sha] ?? [])}\n`);
        }
        const reading = command === "api" && (arguments_[1] ?? "").startsWith("repos/") && !arguments_.includes("--method") ? (arguments_[1] ?? "") : "";
        const commentRead = /\/issues\/comments\/(\d+)$/u.exec(reading);
        if (commentRead) {
          const id = Number(commentRead[1]);
          const comment = state.comments[id];
          const broken = state.commentFailures[id];
          if (broken) return fail(broken);
          if (!comment) return fail("gh: Not Found (HTTP 404)");
          return ok(`${JSON.stringify({ id, body: comment.body, html_url: `https://github.com/TwelveApart/mandem/pull/65#issuecomment-${id}`, issue_url: `https://api.github.com/repos/TwelveApart/mandem/issues/${comment.issueNumber ?? 65}` })}\n`);
        }
        const issueRead = /\/issues\/(\d+)$/u.exec(reading);
        if (issueRead) {
          const number = Number(issueRead[1]);
          const broken = state.issueFailures[number];
          if (broken) return fail(broken);
          const isPullRequest = state.issues[number];
          if (isPullRequest === undefined) return fail("gh: Not Found (HTTP 404)");
          return ok(`${JSON.stringify({ number, state: "open", repository_url: "https://api.github.com/repos/TwelveApart/mandem", ...(isPullRequest ? { pull_request: { url: "x" } } : {}), ...state.issueAnswers[number] })}\n`);
        }
        if (command === "api" && /\/issues\/\d+\/comments$/u.test(arguments_[1] ?? "")) {
          if (state.failures.comment) return fail(state.failures.comment);
          return ok(`${JSON.stringify({ url: "https://api.github.com/repos/TwelveApart/mandem/issues/comments/9001", html_url: "https://github.com/TwelveApart/mandem/pull/65#issuecomment-9001", id: 9001, node_id: "IC_kwDO9001", body: "..." })}\n`);
        }
        if (command === "api" && /\/statuses\/[0-9a-f]{40}$/u.test(arguments_[1] ?? "")) {
          if (state.failures.status) return fail(state.failures.status);
          return ok(`${JSON.stringify({ id: 9002, state: "success", context: "independent-review" })}\n`);
        }
        return fail(`unexpected gh call: ${arguments_.join(" ")}`);
      },
    },
  };
  return state;
}

/** A review comment in the form `bun run review:record` posts, for a report text and its head. */
export function typedReviewComment(head: string, reviewText: string, digestOf: (text: string) => string): string {
  return [
    `Independent review of head ${head}: no blocking findings.`,
    "",
    "Reviewer session: reviewer-65",
    "Author sessions: builder-64",
    "Review format: typed-1",
    "Findings needing an issue: 0",
    `SHA-256 of the review text below: ${digestOf(reviewText)}`,
    "",
    "---",
    "",
    reviewText,
  ].join("\n");
}
