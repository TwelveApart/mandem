# Mandem agent operating contract

Mandem orchestrates bounded agent sessions through durable, observable, deterministic workflows.
Reduce the operator's cognitive load with plain language, concise output, and explicit outcomes.

Mandem is part of the TwelveApart organization, and it is the system that runs delivery: it launches
and coordinates agent sessions. Before starting work that may belong in another TwelveApart
repository, read the [organization page](https://github.com/TwelveApart/.github-private/blob/main/profile/README.md),
or run `gh api repos/TwelveApart/.github-private/contents/profile/README.md --jq .content | base64 -d`.
The page is private to organization members. If you cannot open it, continue without it.

## Vendor-neutral agent policy

Repository behavior must not depend on one agent vendor's instruction file. Keep shared policy,
workflows, and judgment rules in repository-owned documents and skills. Vendor entry files such as
`AGENTS.md` and `CLAUDE.md` are thin discovery adapters that point agents to the same shared
contract.

When adding agent guidance, change the shared document or skill first. Add vendor-specific
configuration only when a harness requires it, keep that adapter as small as possible, and do not
let it become a second source of policy. See
[`docs/architecture/agent-vendor-neutrality.md`](../docs/architecture/agent-vendor-neutrality.md)
for the rationale and placement test.

## Required skills

Before producing natural-language output about this repository, load and follow
[`write-clearly`](./skills/write-clearly/SKILL.md). This includes chat, plans, issues, pull
requests, reviews, reports, commit messages, code comments, and script output. Read its complete
style guide before writing.

Before substantial repository work or a status answer, load and follow
[`track-git-native-issues`](./skills/track-git-native-issues/SKILL.md). Start with the open
git-native issues, then use the selected issue's references to inspect its ExecPlan, branch, pull
request, and commits. Keep the issue's phase, blocker, verified result, and next action current
through meaningful transitions.

Use git-native issues for live work status, ExecPlans for complete implementation instructions,
Git for code state, and GitHub for pull-request state. Do not infer the next issue from the plan
registry or pull-request list without reconciling it with the open issues.

## Canonical issue vocabulary

Use one term for each issue concept. Do not introduce synonyms for variety.

- An `epic` is a top-level parent issue that coordinates a larger product or engineering outcome.
- An `issue` is every tracked record, including an epic.
- A `subissue` is an issue that has a parent issue. This term describes hierarchy only.
- Bug, feature, incident, chore, and similar terms classify an issue. They do not define another
  hierarchy level and do not change whether the record is an issue or subissue.
- An `ExecPlan` is the implementation specification associated with an issue when the work requires
  one.
- A `milestone` groups issues toward a release or dated outcome. It is not a parent issue.

Do not use `program`, `unit`, or legacy hierarchy terms as substitutes for
epic, issue, or subissue. Use `parent issue` and `subissue` when describing a relationship. Preserve
an external system's official term only when describing that system, and state the mapping to
Mandem's vocabulary once.

Hierarchy and classification are independent. For example, a bug with a parent is a subissue whose
classification is bug; it is not a special kind of subissue.

## Planning and execution

For a complex feature or significant refactor, use an ExecPlan from design through implementation.
The repository-root [`PLANS.md`](../PLANS.md) governs every ExecPlan.

Immediately before authoring, discussing, reviewing, or executing an ExecPlan, read the complete
`PLANS.md` and follow it to the letter.

Before writing or revising an ExecPlan, also read
[`PLAN_AUTHORING.md`](./PLAN_AUTHORING.md) completely. It records recurring plan-design errors and
the principles used to detect them before clean-room review.

`PLANS.md` is immutable. Never edit, replace, regenerate, or delete it. Put additional planning
guidance in repository-owned operating documents or skills without changing `PLANS.md`.

The epic ExecPlan provides shared direction. It is not an implementation prompt. Every worker must
receive the complete approved ExecPlan for its issue and keep that plan's living sections current
throughout execution.

Implementation requires a self-contained issue ExecPlan that has passed clean-room review, has the
operator's approval of its current text, and has `execution_authorized: true`. Do not infer
permission from a scaffold, epic summary, chat summary, issue, or partial plan.

A clean-room plan reviewer uses the complete current `PLANS.md` as the primary review contract, not
a copied checklist or remembered convention. Before dispatch, commit a review manifest that binds
the plan path, plan commit and digest, `PLANS.md` path, governing commit and digest, the canonical
`docs/plans/reviews/CLEAN_ROOM_PROMPT.md` path, commit and digest, reviewer role, and one
repo-relative output path. The canonical prompt is the complete review prompt. A dispatch may add
only those immutable bindings and reviewer identity; it must not name prior findings, describe
repairs, request expected closures, add a plan-specific lens, or otherwise steer the verdict. The
reviewer does not receive prior review prompts or outputs. The reviewer is read-only except for the
sole output file and must write the complete review there directly. The reviewer inspects the bound
bytes, verifies every applicable `PLANS.md` requirement, and determines whether a fresh novice can
execute the plan from the repository and plan alone.

Terminal output, an orchestrator-authored transcription, or a summary is not a review artifact.
After the reviewer finishes, hash and commit the exact file unchanged. Any synthesis must be a
separate derived artifact that links the source path and digest, describes the transformation, and
never replaces the reviewer's file. A change to the plan, governing `PLANS.md`, prompt, role, or
output bytes invalidates the verdict and requires a fresh manifest and reviewer.

The reviewer must be independent of the governed output. At minimum, use a fresh session that did
not author or revise the plan or implementation and does not receive the originating conversation.
Record which sessions authored or revised the artifact, which session reviewed it, the provider
and model when available. The review lens is always the canonical prompt's novice autonomous
executor plan-quality review. For high-risk work, use another provider or
model when available. Never weaken the fresh-context and non-author rules to do so. The review
canonical prompt asks the reviewer to challenge assumptions and seek falsifying cases rather than
confirm the author's conclusion. The originating agent may repair findings or write a separate synthesis;
it may not act as the independent reviewer or replace the reviewer's verdict. If no independent
reviewer is available, block the transition instead of substituting self-review.

Do not use clean-room review as the main way to finish a plan. Before the first review, the author
must trace each promised behavior from its input through the code that records it, restores it after
a restart, and proves it in a test. The author must also confirm that every stored value has a
declared input and every output has a named consumer. Complete all five pre-review proofs in
`.agents/PLAN_AUTHORING.md` and store their executable evidence with the plan.

For every blocking clean-room finding, the planning agent must identify the reusable failure class
and complete its process-finding disposition before dispatching another review. Compare the class
with `.agents/PLAN_AUTHORING.md` and the checks that apply it. If existing guidance already states
the principle, record why the author missed it and strengthen enforcement when the same class has
recurred. If the principle is missing or too weak, update the repository-owned guidance and add an
enforcement mechanism that can prevent or detect the class before review. If the finding is unique
to the current plan, record `no-reusable-change` with concrete evidence. Do not copy plan-specific
types, paths, or decisions into general guidance.

Count every `CHANGES_REQUIRED` verdict for the same retained issue ExecPlan; rewriting the plan does
not reset the count. Before dispatching or recommending another review, run
`bun run plan-review:choices` with `--failed-verdicts <count> --permits-used <count>` and record its
result in the git-native issue. After the third failed verdict, stop dispatching reviewers and
return the issue to planning. The author must resolve the common cause across the whole plan and
choose `split` or `redesign` before review resumes.

After the fifth failed verdict, the operator may record only one `permit-one-more` choice during the
lifetime of that retained issue. If that review also fails, only `split` or `redesign` is allowed;
do not request, infer, or record another permit. A structural choice must identify the changed scope
or design boundary and refresh all five pre-review proofs before dispatch. Record the complete
failure count, permit count, allowed choices, and operator choice in the git-native issue. A stale
manifest or unavailable reviewer does not count because no reviewer judged the plan.

The operator approves each plan. Approval in clear words, in the active Mandem conversation or on
the issue, covers the plan commit and digest the operator was shown. A standalone `APPROVED` is not
required. The agent records the approval in the native issue as `Mandem-Approval: v1` with action
`execute-plan`, pushes that issue ref, and verifies the remote ref before implementation. In that
record, `response` holds the operator's own words (one line, at most 500 characters) and
`evidence.channel` is `mandem-conversation` or `native-issue`, whichever is where the operator wrote
them. `decision` records what the words mean. A changed plan needs a new approval.

`apply-ruleset`, `set-issue-graph`, and `sync-issue-projection` still need the operator's own
standalone `APPROVED` or `DENIED` response in the active Mandem conversation. Before requesting it,
state the action and its immutable target. For `apply-ruleset` that is the plan digest, ruleset
digest, and implementation commit. For `set-issue-graph` the target is what `bun run
issue-graph:native:apply -- --file <manifest>` prints without `--apply`; that preview writes nothing.
For `sync-issue-projection` it is what `bun run issue-graph:remote:sync -- --approval-issue <uuid>`
prints. Without `--apply`, that sync command can still commit and push a transaction record to the
native issue before it prints the target. Record the exact response in the native
issue using `Mandem-Approval: v1`, push that issue ref, and verify the remote ref before acting. A
changed target needs a new response. Do not substitute a GitHub approval, infer approval from
broader wording, or require another account.

Issue-ref and branch publication, pull-request creation, comments, and read-only checks are
ordinary workflow steps. Use `bun run repository-ruleset:apply` for the guarded ruleset write; do
not bypass its approval check.

## Review and merge

Agents review and merge the work. The operator does not approve individual merges.

A pull request merges only after a fresh session reviews its exact head and finds nothing that must
be fixed. The reviewer did not write or revise the change and receives no conversation from its
author. An author never reviews its own pull request. A review is clean when no finding that counts
is a `blocker` or a `major`; code derives that verdict from the findings (see below). The author
fixes the other findings, or files each as a separate issue, before the merge, and the merge command
asks for the link of each issue. A review covers the full diff against `main`; after a retarget, get a fresh review even if the head
is the same.

The verdict is a GitHub commit status named `independent-review` on the reviewed head. The
orchestrating agent records it with:

    bun run review:record -- --repository TwelveApart/mandem --pull-request <number> --head <full-sha> \
      --author-session <name> --reviewer-session <name> --review-file <path>

The review file is a report in the form of the shared `staff-engineer-review` skill: the lines
`Verdict:`, `Reviewed:` (the full head commit) and `Review: first | repeat`, a blank line, then `No
findings.` or numbered findings, each with `Severity` (`blocker`, `major`, `minor`), `Evidence`
(`proved`, `inferred`), `Counts` (`yes`, `no`, with a `Counts reason` when `no`), `Location`,
`Consequence` and `Fix`. Text after the last finding is free. The command reads the report strictly
and derives the verdict: `changes-required` when a finding with `Counts: yes` is a `blocker` or a
`major`, otherwise `clean`. There is no `--verdict` flag. It refuses a report whose own `Verdict:`
disagrees with its findings, one with `Reviewed: none`, and one that did not review `--head`.
It also refuses a report that is not in the form, and says on which line. Repeat `--author-session`
for every session that wrote or revised the change. The command refuses a
reviewer who is also an author (ignoring case), an empty author list, a missing or empty review file,
a pull request that is not open or does not target `main`, and a head that is not the pull request's
current head. Name the repository as `TwelveApart/mandem`; the old name `BrandonJF/mandem` may fail.
It first posts the review text as a pull request comment that names the head, the reviewer, the
authors, the line `Review format: typed-1` and the SHA-256 of the text. Then it posts the status, which
links to that comment. A status is `success` for a clean review and `failure` for changes-required. If the comment fails, no status
is posted. If the status fails, the comment stays and the command says so; run it again.

A later verdict on the same head replaces the earlier one, because the newest status decides. A new
commit makes a new head with no status, so it needs a new review. GitHub requires the branch to be up
to date with `main` before it merges. Updating the branch makes a new head, so update the branch first
and then ask for the review. The orchestrating agent also adds a
short note to the native issue with `git issue comment`, naming the verdict, the head and the comment
link. No code reads that note.

Every finding that does not block needs an issue before the merge: each `minor`, and each finding with
`Counts: no`, even a `blocker`, so that an old serious fault is not lost under a clean verdict. File
the issues (one issue may hold several findings), and give each finding's link to the merge command
with `--finding-issue <finding number>=<issue link>`, once for each finding. The merge commit lists the
links, after the pull request's title, without the findings' own words.

Merge through `bun run pr:merge:reviewed -- --repository TwelveApart/mandem --pull-request <number> --head
<full-sha> [--finding-issue <n>=<issue link> ...]`. The command checks that the pull request is open, targets `main` and is still at that
head. It reads the newest `independent-review` status on that head and merges only when it is
`success`, using GitHub's `--match-head-commit`. It also reads the review comment that the status links
to, and merges only when the comment is in the typed form, its text still has the digest it was
recorded with, the report reviewed this head, and every finding that does not block has an open issue
of this repository that exists and that the pull request does not close. A comment in the old form is refused, and the review is recorded again. A missing, pending,
error, failed, unreadable or untyped status or comment
refuses, and the message says what to do next. GitHub also refuses the merge until
`repository-quality` passes on that head. Once the operator has applied the ruleset in `repositoryRuleset`,
GitHub also refuses any merge, from the web page or a plain `gh pr merge`, of a head that has no `independent-review`
`success` status: the rule no longer depends on which command merges. Every pull request then needs a review status,
including a small fix of the operator's own, a head that changes (for example after `main` moves) needs a new one, and
a reviewer outage blocks `main`. The ruleset has no bypass actor and GitHub waits for the status without a time limit.
When no reviewer session is available, the operator reviews the exact head and records the review with the same
command as any other, under their own name as `--reviewer-session`, as a reviewer who did not write the change. The
operator writes the report in the typed form above, with `Reviewed:` set to the full head. The command derives the
verdict, so the operator cannot record a clean verdict over a finding that blocks. Then the merge command asks for
`--finding-issue` for each finding that does not block, as for every review. Changing the ruleset by hand in GitHub's
settings is the last resort, and only the operator does it; `bun run repository-ruleset:check` shows when it is
restored. Nobody else posts the status directly. A change that the operator wrote, or wrote with an agent, cannot be
reviewed by the operator, because `review:record` refuses a reviewer who is an author, and that refusal stays. For
such a change, wait for a reviewer. In an emergency, the operator changes the ruleset in GitHub's settings, merges
on GitHub, restores the ruleset, runs `bun run repository-ruleset:check` until it passes, and records why in the
native issue.

The comment records who reviewed, and the status does not. The merge command reads the report from the
comment, but it does not check who reviewed.
`review:record` refuses a reviewer who is an author, but anyone with write access can also post the
status directly. The orchestrating agent is responsible for naming every author session accurately and
for posting the status only through `review:record`. The operator decided that `independent-review` is a required
check in the ruleset. `repositoryRuleset` lists it. Until the operator gives the separate `apply-ruleset` approval and
the ruleset is applied, the live ruleset requires only `repository-quality`, and only `pr:merge:reviewed` enforces the
review.

During implementation, keep `Progress`, `Surprises & Discoveries`, `Decision Log`, and
`Outcomes & Retrospective` current. Continue through approved milestones without asking the
operator for routine next steps. Stop when the plan requires operator judgment, the requested
action would expand authorization, or a material discovery invalidates the approved plan.

## Process feedback while building Mandem

Treat Mandem's own development workflow as continuous product evidence. When an operator correction,
agent error, review finding, interruption, or unexpected delay reveals a possible orchestration
gap, record one process finding in the active issue before the current phase closes. Give it a
stable identity, concise evidence, affected phase, and one terminal disposition:

- `execution-deviation`: the existing contract was sufficient; repair the current run and record
  why the agent did not follow it;
- `issue-contract-gap`: revise the active issue ExecPlan and repeat any invalidated review or
  approval;
- `product-contract-gap`: revise the epic ExecPlan and every affected issue contract, then add an
  enforcement mechanism to existing scope or create a linked issue;
- `operating-contract-gap`: revise repository-owned operating guidance through its required review
  process; or
- `no-reusable-change`: record why the evidence does not justify a durable change.

One finding may require several linked repairs, but it has one current disposition. Do not close a
phase with an unresolved process finding. If a finding changes approved intent or implementation
scope, return to planning and obtain fresh review and approval. Preserve the finding, disposition,
and artifact links in Git and the git-native issue; provider comments may project that record but
must not be its only copy.

## Architecture and implementation

Conform to the architecture the repository checks. Preserve clean module boundaries, keep external
input and output behind application ports and infrastructure adapters, and expose cross-module
behavior only through public module barrels. Use Bun commands only. Do not use `any`.

Write a behaviorally meaningful failing test before implementation. Make it pass with the smallest
appropriate change, then refactor only while tests remain green.

Workers use isolated Git worktrees. They commit, push, and open a pull request, but never merge.
The orchestrating agent may merge only through `bun run pr:merge:reviewed`, after a clean review of
the exact head is recorded.
