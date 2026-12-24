/** @fileoverview Tests the repository-ruleset GitHub API boundary. */
import { describe, expect, it } from "vitest";
import {
  configureRepositoryRuleset,
  repositoryRuleset,
  type GhClient,
} from "./configure-repository-ruleset";

interface Call {
  readonly arguments_: readonly string[];
  readonly input?: string;
}

function client(responses: readonly { readonly exitCode: number; readonly output: string }[]): {
  readonly gh: GhClient;
  readonly calls: readonly Call[];
} {
  const calls: Call[] = [];
  let index = 0;
  return {
    calls,
    gh: {
      async run(arguments_, input) {
        calls.push(input === undefined ? { arguments_ } : { arguments_, input });
        return responses[index++] ?? { exitCode: 1, output: "unexpected gh call" };
      },
    },
  };
}

/** What GitHub returns for the ruleset: the fields the script sets, plus the ones GitHub adds with their default values. */
const githubAdded = {
  required_reviewers: [],
  dismissal_restriction: { enabled: false, allowed_actors: [] },
  require_extra_approval_for_unattributed_changes: true,
};

function githubReadback(id: number, pullRequestParameters: Record<string, unknown> = githubAdded): Record<string, unknown> {
  return {
    ...repositoryRuleset,
    id,
    node_id: "RRS_example",
    source_type: "Repository",
    rules: repositoryRuleset.rules.map((rule) =>
      rule.type === "pull_request"
        ? { ...rule, parameters: { ...rule.parameters, ...pullRequestParameters } }
        : rule,
    ),
  };
}

const loggedIn = { exitCode: 0, output: "github.com\n  ✓ Logged in" };
function checkWith(readback: Record<string, unknown>) {
  return client([loggedIn, { exitCode: 0, output: `${JSON.stringify({ id: 7, name: repositoryRuleset.name })}\n` }, { exitCode: 0, output: JSON.stringify(readback) }]);
}

describe("configure repository ruleset", () => {
  it("performs no GitHub call when apply approval is not valid", async () => {
    const fixture = client([]);
    await expect(
      configureRepositoryRuleset("apply", fixture.gh, async () => {
        throw new Error("approval missing");
      }),
    ).rejects.toThrow("approval missing");
    expect(fixture.calls).toEqual([]);
  });

  it("creates updates and verifies the canonical repository ruleset", async () => {
    const created = githubReadback(23);
    const fixture = client([
      { exitCode: 0, output: "github.com\n  ✓ Logged in" },
      { exitCode: 0, output: "" },
      { exitCode: 0, output: JSON.stringify(created) },
      { exitCode: 0, output: JSON.stringify(created) },
    ]);

    await expect(configureRepositoryRuleset("apply", fixture.gh, async () => {})).resolves.toEqual({ id: 23, changed: true });
    expect(fixture.calls).toEqual([
      { arguments_: ["auth", "status"] },
      { arguments_: ["api", "repos/BrandonJF/mandem/rulesets", "--paginate", "--jq", ".[] | @json", "-H", "X-GitHub-Api-Version: 2026-03-10"] },
      {
        arguments_: ["api", "--method", "POST", "repos/BrandonJF/mandem/rulesets", "-H", "X-GitHub-Api-Version: 2026-03-10", "--input", "-"],
        input: JSON.stringify(repositoryRuleset),
      },
      { arguments_: ["api", "repos/BrandonJF/mandem/rulesets/23", "-H", "X-GitHub-Api-Version: 2026-03-10"] },
    ]);
  });

  it("updates a drifted ruleset and accepts an already-conformant ruleset", async () => {
    const drifted = { ...repositoryRuleset, id: 7, enforcement: "disabled" };
    const conformant = { ...repositoryRuleset, id: 7, node_id: "RRS_kwDOexample" };
    const updating = client([
      { exitCode: 0, output: "github.com\n  ✓ Logged in" },
      { exitCode: 0, output: `${JSON.stringify({ id: 7, name: repositoryRuleset.name })}\n` },
      { exitCode: 0, output: JSON.stringify(drifted) },
      { exitCode: 0, output: JSON.stringify(conformant) },
      { exitCode: 0, output: JSON.stringify(conformant) },
    ]);
    await expect(configureRepositoryRuleset("apply", updating.gh, async () => {})).resolves.toEqual({ id: 7, changed: true });
    expect(updating.calls[3]).toEqual({
      arguments_: ["api", "--method", "PUT", "repos/BrandonJF/mandem/rulesets/7", "-H", "X-GitHub-Api-Version: 2026-03-10", "--input", "-"],
      input: JSON.stringify(repositoryRuleset),
    });

    const checking = client([
      { exitCode: 0, output: "github.com\n  ✓ Logged in" },
      { exitCode: 0, output: `${JSON.stringify({ id: 7, name: repositoryRuleset.name })}\n` },
      { exitCode: 0, output: JSON.stringify(conformant) },
    ]);
    await expect(configureRepositoryRuleset("check", checking.gh, async () => {})).resolves.toEqual({ id: 7, changed: false });
    expect(checking.calls).toHaveLength(3);
  });

  it("requires both repository-quality and independent-review on main, in that order", () => {
    const checks = repositoryRuleset.rules.find((rule) => rule.type === "required_status_checks");
    expect(checks && "parameters" in checks ? checks.parameters.required_status_checks : undefined).toEqual([{ context: "repository-quality" }, { context: "independent-review" }]);
  });

  it("calls the live ruleset, which requires only repository-quality, a difference, so an apply would update it", async () => {
    const live = githubReadback(7);
    const liveRules = (live.rules as { type: string; parameters?: Record<string, unknown> }[]).map((rule) => (rule.type === "required_status_checks" ? { ...rule, parameters: { ...rule.parameters, required_status_checks: [{ context: "repository-quality" }] } } : rule));
    await expect(configureRepositoryRuleset("check", checkWith({ ...live, rules: liveRules }).gh, async () => {})).rejects.toMatchObject({ exitCode: 1 });
  });

  it("accepts the fields GitHub adds with their default values (#67), and a read-back after apply that carries them", async () => {
    await expect(configureRepositoryRuleset("check", checkWith(githubReadback(7)).gh, async () => {})).resolves.toEqual({ id: 7, changed: false });
    const created = githubReadback(23);
    const applying = client([loggedIn, { exitCode: 0, output: "" }, { exitCode: 0, output: JSON.stringify(created) }, { exitCode: 0, output: JSON.stringify(created) }]);
    await expect(configureRepositoryRuleset("apply", applying.gh, async () => {})).resolves.toEqual({ id: 23, changed: true });
  });

  it("still calls a difference any added field that is not its default, so a loosened rule is never hidden", async () => {
    for (const changed of [
      { require_extra_approval_for_unattributed_changes: false },
      { dismissal_restriction: { enabled: true, allowed_actors: [] } },
      { dismissal_restriction: { enabled: false, allowed_actors: [{ actor_id: 1, actor_type: "User" }] } },
      { required_reviewers: [{ reviewer: { id: 1, type: "Team" }, minimum_approvals: 1 }] },
      { some_future_field: true },
    ]) {
      await expect(configureRepositoryRuleset("check", checkWith(githubReadback(7, { ...githubAdded, ...changed })).gh, async () => {}), JSON.stringify(changed)).rejects.toMatchObject({ exitCode: 1 });
    }
  });

  it("rejects drift, duplicate names, unauthenticated, and unauthorized responses without mutation", async () => {
    const drifted = client([
      { exitCode: 0, output: "github.com\n  ✓ Logged in" },
      { exitCode: 0, output: `${JSON.stringify({ id: 4, name: repositoryRuleset.name })}\n` },
      { exitCode: 0, output: JSON.stringify({ ...repositoryRuleset, id: 4, enforcement: "disabled" }) },
    ]);
    await expect(configureRepositoryRuleset("check", drifted.gh, async () => {})).rejects.toMatchObject({ exitCode: 1 });

    const duplicate = client([
      { exitCode: 0, output: "github.com\n  ✓ Logged in" },
      { exitCode: 0, output: `${JSON.stringify({ ...repositoryRuleset, id: 4 })}\n${JSON.stringify({ ...repositoryRuleset, id: 5 })}\n` },
    ]);
    await expect(configureRepositoryRuleset("apply", duplicate.gh, async () => {})).rejects.toMatchObject({ exitCode: 2 });
    expect(duplicate.calls).toHaveLength(2);

    const unauthenticated = client([{ exitCode: 1, output: "not logged in" }]);
    await expect(configureRepositoryRuleset("check", unauthenticated.gh, async () => {})).rejects.toMatchObject({ exitCode: 2 });

    const unauthorized = client([
      { exitCode: 0, output: "github.com\n  ✓ Logged in" },
      { exitCode: 1, output: "HTTP 403: Resource not accessible by integration" },
    ]);
    await expect(configureRepositoryRuleset("check", unauthorized.gh, async () => {})).rejects.toMatchObject({ exitCode: 2 });
  });
});
