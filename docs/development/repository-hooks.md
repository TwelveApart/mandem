# Repository hooks

Mandem runs the same authoring policy through provider feedback, Git hooks, and repository checks.
Provider feedback is fast but optional. Git hooks and `bun run check` determine whether a change
conforms.

Run `bun run authoring:check -- <repository-relative-path>` after writing a TypeScript, TSX,
Markdown, YAML, or YML file. The command does not edit files. It checks TypeScript with ESLint,
the architecture policy, and TypeScript; it checks documentation against the documentation policy.

Claude Code reads `.claude/settings.json` and runs the shared post-write adapter after Write, Edit,
or MultiEdit. Codex reads `.codex/hooks.json` and runs it after Edit, Write, or `apply_patch`.
Trust project-local Codex hooks through `/hooks`. Use `--dangerously-bypass-hook-trust` only in a
disposable automated probe.

Install versioned Git hooks in the current worktree with `bun run hooks:install`. Check that
worktree's setting with `bun run hooks:check`. Installation does not change global Git settings.

GitHub runs the `repository-quality` check for pull requests and for pushes to `main` and `staging`.
Repository administrators can verify the required `main` protection with
`bun run repository-ruleset:check`. When the ruleset differs, the check exits 1 and prints each path that differs, with
what GitHub has and what the script wants. After a change to the required checks merges, it fails until the operator
applies the ruleset, and the one difference it lists is the new check, for example
`rules.required_status_checks.parameters.required_status_checks[1]: GitHub has nothing, wanted {"context":"independent-review"}`. Any
other path in the list is a real difference, such as a rule loosened by hand. They can create or update that protection with
`bun run repository-ruleset:apply`; the command requires an authenticated GitHub CLI session with
repository administration permission and an exact `apply-ruleset` approval recorded in the native
issue. The command validates the plan, ruleset, implementation commit, clean tracked worktree, and
local/remote issue-ref match before its first GitHub write. `repository-ruleset:check` is read-only. It does not
count as a difference the fields that GitHub adds to the pull-request rule when they hold GitHub's own default
(`required_reviewers`, `dismissal_restriction` and `require_extra_approval_for_unattributed_changes`). It does count
any other value of them, and any other added field, as a difference.

A pull request merges after a fresh session that did not write it reviews its exact head and finds
nothing that must be fixed. Record that review with `bun run review:record`, which reads the report in
the shared skill's form, derives the verdict from its findings and posts the review
text as a pull request comment and an `independent-review` commit status on the head. Then run `bun
run pr:merge:reviewed -- --repository TwelveApart/mandem --pull-request <number> --head <full-sha>
[--finding-issue <n>=<issue link> ...]`. The
command refuses unless the pull request is open, targets `main` and is at that head, and the newest
`independent-review` status on the head is `success`. It then asks GitHub to merge only if the head
still matches. GitHub also requires `repository-quality` to pass, and, once the operator has applied the ruleset
in `scripts/configure-repository-ruleset.ts`, an `independent-review` status that is `success` on the head, for
every way of merging. The operator does not approve individual merges. The merge also reads the recorded report
back, and needs one `--finding-issue` for each finding that does not block.
`.agents/OPERATING.md` has the full rule.
