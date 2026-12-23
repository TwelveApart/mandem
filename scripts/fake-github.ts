/** @fileoverview A fake gh command that answers with the response shapes GitHub documents. */
import type { GhClient, GhResult } from "./independent-review-github";

export interface FakeCall {
  readonly arguments_: readonly string[];
  readonly input: string | undefined;
}

export interface FakeGithub {
  pullRequest: { state: string; baseRefName: string; headRefOid: string };
  /** Statuses by commit, in the order GitHub would return them. */
  statuses: Record<string, readonly unknown[]>;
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
    pullRequest: { state: "OPEN", baseRefName: "main", headRefOid: head },
    statuses: {},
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
