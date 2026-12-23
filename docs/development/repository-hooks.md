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
`bun run repository-ruleset:check`. They can create or update that protection with
`bun run repository-ruleset:apply`; the command requires an authenticated GitHub CLI session with
repository administration permission and an exact `apply-ruleset` approval recorded in the native
issue. The command validates the plan, ruleset, implementation commit, clean tracked worktree, and
local/remote issue-ref match before its first GitHub write.

A pull request merges after a fresh session that did not write it reviews its exact head and finds
nothing that must be fixed. Record that verdict in the native issue with `bun run review:record`,
push the issue ref, and run `bun run pr:merge:reviewed -- --issue <uuid> --repository <owner/name>
--pull-request <number> --head <full-sha>`. The repository must be the one that `git remote get-url
origin` names. The command refuses a missing or unpushed record and a record that asks for changes. It
refuses a reviewer listed as an author and a pull request head that differs from the reviewed head. It
also refuses when any other native issue's newest record for this head asks for changes, when an issue
ref on origin is missing or behind in this checkout (run `git issue merge origin`), and when a
malformed record names this head or names no full head. It reads other issues at origin's commit. It then asks GitHub to merge only if the head still matches.
GitHub also requires `repository-quality` to pass. The operator does not approve individual merges.
`.agents/OPERATING.md` has the full rule, including how to clear each refusal.
