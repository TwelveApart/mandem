/** @fileoverview Creates, updates, and verifies Mandem's GitHub repository ruleset. */
import { reviewContext } from "../src/modules/architecture-standard/domain/independent-review";
import { assertRulesetApproval } from "./check-approval";

const apiVersion = "X-GitHub-Api-Version: 2026-03-10";
/**
 * The repository's current name. GitHub answers a request to the old name, `BrandonJF/mandem`, with a redirect. A read
 * follows it, but a write whose body comes from standard input may not, so every call uses the current name.
 */
const repository = "repos/TwelveApart/mandem";

export const repositoryRuleset = {
  name: "mandem-repository-quality",
  target: "branch",
  enforcement: "active",
  bypass_actors: [],
  conditions: { ref_name: { include: ["refs/heads/main"], exclude: [] } },
  rules: [
    {
      type: "pull_request",
      parameters: {
        allowed_merge_methods: ["merge"],
        dismiss_stale_reviews_on_push: true,
        require_code_owner_review: false,
        require_last_push_approval: false,
        required_approving_review_count: 0,
        required_review_thread_resolution: true,
      },
    },
    {
      type: "required_status_checks",
      parameters: {
        do_not_enforce_on_create: false,
        // A merge needs the quality check and a review verdict (`bun run review:record`) on the exact head. With
        // strict checks, a head that changes (for example after `main` moves) needs its own review status again.
        required_status_checks: [{ context: "repository-quality" }, { context: reviewContext }],
        strict_required_status_checks_policy: true,
      },
    },
    { type: "deletion" },
    { type: "non_fast_forward" },
  ],
} as const;

export interface GhClient {
  run(arguments_: readonly string[], input?: string): Promise<{ readonly exitCode: number; readonly output: string }>;
}

class RulesetError extends Error {
  constructor(readonly exitCode: 1 | 2, message: string) { super(message); }
}

function api(arguments_: readonly string[]): readonly string[] {
  return ["api", ...arguments_, "-H", apiVersion];
}

function message(output: string): string {
  return output.trim().split("\n").slice(0, 40).join("\n") || "GitHub CLI command failed";
}

async function requireAuthentication(gh: GhClient): Promise<void> {
  const result = await gh.run(["auth", "status"]);
  if (result.exitCode !== 0) throw new RulesetError(2, `GitHub authentication failed: ${message(result.output)}`);
}

interface RemoteRuleset extends Record<string, unknown> { readonly id: number; readonly name: string; }

function parseRulesets(output: string): readonly RemoteRuleset[] {
  try {
    const value: unknown = JSON.parse(output);
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === "object" && entry !== null && typeof (entry as { id?: unknown }).id === "number" && typeof (entry as { name?: unknown }).name === "string")) {
      throw new Error("expected an array of GitHub rulesets");
    }
    return value as readonly RemoteRuleset[];
  } catch (error: unknown) {
    throw new RulesetError(2, `GitHub ruleset discovery returned invalid JSON: ${error instanceof Error ? error.message : "unexpected error"}`);
  }
}

function parseRulesetStream(output: string): readonly RemoteRuleset[] {
  const lines = output.trim().split("\n").filter(Boolean);
  return lines.length === 0 ? [] : parseRulesets(`[${lines.join(",")}]`);
}

function shown(value: unknown): string {
  if (value === undefined) return "nothing";
  const text = JSON.stringify(value);
  return text.length > 100 ? `${text.slice(0, 97)}...` : text;
}

/** Lists each path at which the value differs from the wanted one, with what GitHub has and what is wanted. */
function compare(path: string, found: unknown, wanted: unknown): readonly string[] {
  if (stableJson(found) === stableJson(wanted)) return [];
  const isList = Array.isArray(found) && Array.isArray(wanted);
  const isObject = typeof found === "object" && found !== null && typeof wanted === "object" && wanted !== null && !Array.isArray(found) && !Array.isArray(wanted);
  if (isList) {
    const length = Math.max(found.length, wanted.length);
    return Array.from({ length }, (_, index) => compare(`${path}[${index}]`, found[index], wanted[index])).flat();
  }
  if (isObject) {
    const foundEntries = found as Record<string, unknown>;
    const wantedEntries = wanted as Record<string, unknown>;
    const names = [...new Set([...Object.keys(foundEntries), ...Object.keys(wantedEntries)])].sort();
    return names.flatMap((name) => compare(path === "" ? name : `${path}.${name}`, foundEntries[name], wantedEntries[name]));
  }
  return [`  ${path}: GitHub has ${shown(found)}, wanted ${shown(wanted)}`];
}

/** Compares the rules by their type, so a missing or extra rule is named and the others are not compared with the wrong one. */
function compareRules(found: unknown, wanted: readonly unknown[]): readonly string[] {
  if (!Array.isArray(found)) return [`  rules: GitHub has ${shown(found)}, wanted a list of rules`];
  const typeOf = (rule: unknown): string => (typeof rule === "object" && rule !== null && typeof (rule as { type?: unknown }).type === "string" ? (rule as { type: string }).type : "(no type)");
  const wantedTypes = wanted.map(typeOf);
  const lines: string[] = [];
  for (const type of new Set([...found.map(typeOf), ...wantedTypes])) {
    const have = found.filter((rule) => typeOf(rule) === type);
    const want = wanted.filter((rule) => typeOf(rule) === type);
    if (have.length === 0) lines.push(`  rule \`${type}\` is missing`);
    else if (want.length === 0) lines.push(`  rule \`${type}\` is not wanted, but GitHub has it`);
    else if (have.length > 1) lines.push(`  rule \`${type}\` appears ${have.length} times, wanted once`);
    else lines.push(...compare(`rules.${type}`, have[0], want[0]));
  }
  return lines;
}

/** The paths at which the ruleset on GitHub differs from `repositoryRuleset`, empty when it conforms. */
function differences(value: RemoteRuleset): readonly string[] {
  const { rules: wantedRules, ...wantedRest } = repositoryRuleset;
  const found = {
    name: value.name,
    target: value.target,
    enforcement: value.enforcement,
    bypass_actors: value.bypass_actors,
    conditions: value.conditions,
  };
  return [...compare("", found, wantedRest), ...compareRules(normalizeRules(value.rules), wantedRules)];
}

function differenceMessage(lead: string, paths: readonly string[]): string {
  return `${lead}:\n${paths.join("\n")}`;
}

/**
 * Fields that GitHub adds to a pull-request rule when the script does not set them, with the values that mean "off" or
 * GitHub's own default. The read-back is compared without a field that has exactly this value, so the check does not
 * call GitHub's own additions a difference (#67). Any other value of these fields, and any field that is not listed
 * here, is still a difference: a rule loosened by hand is never hidden.
 */
const githubPullRequestDefaults: Readonly<Record<string, unknown>> = {
  required_reviewers: [],
  dismissal_restriction: { enabled: false, allowed_actors: [] },
  require_extra_approval_for_unattributed_changes: true,
};

/** What the script itself sets on the pull-request rule: never dropped from the comparison. */
const ownPullRequestParameters: Readonly<Record<string, unknown>> = repositoryRuleset.rules.find((rule) => rule.type === "pull_request")?.parameters ?? {};

function normalizeRules(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((rule: unknown) => {
    if (typeof rule !== "object" || rule === null) return rule;
    const record = rule as Record<string, unknown>;
    if (record.type !== "pull_request" || typeof record.parameters !== "object" || record.parameters === null) {
      return rule;
    }
    const parameters = { ...(record.parameters as Record<string, unknown>) };
    for (const [name, standard] of Object.entries(githubPullRequestDefaults)) {
      if (name in parameters && !(name in ownPullRequestParameters) && stableJson(parameters[name]) === stableJson(standard)) delete parameters[name];
    }
    return { ...record, parameters };
  });
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function discover(gh: GhClient): Promise<readonly RemoteRuleset[]> {
  const result = await gh.run(api([
    `${repository}/rulesets`,
    "--paginate",
    "--jq",
    ".[] | @json",
  ]));
  if (result.exitCode !== 0) throw new RulesetError(2, `GitHub ruleset discovery failed: ${message(result.output)}`);
  return parseRulesetStream(result.output).filter((ruleset) => ruleset.name === repositoryRuleset.name);
}

async function read(gh: GhClient, id: number): Promise<RemoteRuleset> {
  const result = await gh.run(api([`${repository}/rulesets/${id}`]));
  if (result.exitCode !== 0) throw new RulesetError(2, `GitHub ruleset read failed: ${message(result.output)}`);
  const rulesets = parseRulesets(`[${result.output}]`);
  return rulesets[0] ?? (() => { throw new RulesetError(2, "GitHub ruleset read returned no ruleset"); })();
}

export async function configureRepositoryRuleset(
  mode: "apply" | "check",
  gh: GhClient,
  authorize: () => Promise<void>,
): Promise<{ readonly id: number; readonly changed: boolean }> {
  if (mode === "apply") await authorize();
  await requireAuthentication(gh);
  const matches = await discover(gh);
  if (matches.length > 1) throw new RulesetError(2, "GitHub ruleset discovery found duplicate mandem-repository-quality rulesets");
  const discovered = matches[0];
  const existing = discovered ? await read(gh, discovered.id) : undefined;
  if (mode === "check") {
    if (!existing) throw new RulesetError(1, "GitHub has no mandem-repository-quality ruleset. Apply it with bun run repository-ruleset:apply.");
    const paths = differences(existing);
    if (paths.length > 0) throw new RulesetError(1, differenceMessage("GitHub ruleset differs from mandem-repository-quality", paths));
    return { id: existing.id, changed: false };
  }
  if (existing && differences(existing).length === 0) return { id: existing.id, changed: false };
  const target = existing ? `${repository}/rulesets/${existing.id}` : `${repository}/rulesets`;
  const result = await gh.run(["api", "--method", existing ? "PUT" : "POST", target, "-H", apiVersion, "--input", "-"], JSON.stringify(repositoryRuleset));
  if (result.exitCode !== 0) throw new RulesetError(2, `GitHub ruleset apply failed: ${message(result.output)}`);
  const applied = await read(gh, existing?.id ?? parseRulesets(`[${result.output}]`)[0]?.id ?? 0);
  const left = differences(applied);
  if (left.length > 0) throw new RulesetError(2, differenceMessage("GitHub ruleset read-back differs from mandem-repository-quality", left));
  return { id: applied.id, changed: true };
}

const ghClient: GhClient = {
  async run(arguments_, input) {
    const child = Bun.spawn(["gh", ...arguments_], {
      cwd: process.cwd(),
      stdin: input === undefined ? "ignore" : new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { exitCode, output: `${stdout}${stderr}` };
  },
};

if (import.meta.main) {
  try {
    const argument = Bun.argv[2];
    if (Bun.argv.length !== 3 || (argument !== "--apply" && argument !== "--check")) throw new RulesetError(2, "use --apply or --check");
    const mode = argument === "--apply" ? "apply" : "check";
    const result = await configureRepositoryRuleset(
      mode,
      ghClient,
      () => assertRulesetApproval(
        repositoryRuleset,
        "745eda80-1e74-4866-bc95-2f2983b31025",
        "docs/plans/issues/u1a-documentation-authoring-quality-gates.md",
      ),
    );
    console.log(`GitHub ruleset ${result.id} ${result.changed ? "applied" : "matches"}.`);
  } catch (error: unknown) {
    const details = error instanceof Error ? error.message : "unexpected error";
    console.error(`repository ruleset failed: ${details}`);
    process.exitCode = error instanceof RulesetError ? error.exitCode : 2;
  }
}
