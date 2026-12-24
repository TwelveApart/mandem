# Typed review findings: code derives the verdict and gates the merge (issue #81)

This ExecPlan is a living document. The sections `Progress`, `Surprises & Discoveries`, `Decision Log`, and `Outcomes & Retrospective` must be kept up to date as work proceeds. It is maintained in accordance with `PLANS.md` at the repository root. It uses the lean delivery of #51, #58 and #64: affected tests, the exact-head local quality reporter, one independent review of the pull request, and no merge by the builder.

## Purpose / Big Picture

Today an independent review is free text, and the reviewer chooses the verdict (`bun run review:record --verdict clean` or `--verdict changes-required`). Nothing says which findings are too small to block, and no program can read the findings. After this change a reviewer writes a report in a fixed, machine-readable form (defined in the shared `staff-engineer-review` skill, TwelveApart/skills#39). `review:record` reads it, refuses a report that is malformed or whose own verdict disagrees with its findings, and derives the verdict itself: `changes-required` when a finding that counts is a `blocker` or a `major`, otherwise `clean`. A `minor` finding never blocks. But no finding disappears under a clean verdict: `pr:merge:reviewed` reads the recorded report back and refuses to merge until each finding that does not block has an issue, and the author or merger gives it the issue's link.

How to see it work: record a report with one `minor` finding and the command posts a `success` status. Run the merge command without a link and it refuses, naming the finding. Run it again with `--finding-issue 1=<issue link>` and it merges, and the merge commit lists the link.

## Progress

- [x] (2026-12-24) Read #81 and its newest comment, TwelveApart/skills#39 (head 4f291b3412751002e980d43f7b00308993bb06a5), `scripts/record-review.ts`, `scripts/merge-reviewed-pr.ts`, `scripts/independent-review-github.ts` and `src/modules/architecture-standard/domain/independent-review.ts`.
- [x] (2026-12-24) This plan written and pushed. Nothing else is built.
- [x] (2026-12-24) Milestone 1: the pure report parser and the verdict rule (`domain/review-report.ts`), 32 tests.
- [x] (2026-12-24) Milestone 2: `review:record` reads the report, has no `--verdict`, and writes the format line and the count to file.
- [x] (2026-12-24) Milestone 3: `pr:merge:reviewed` reads the recorded report back, checks its digest, and requires an issue link for each finding that does not block.
- [x] (2026-12-24) Milestone 4: `.agents/OPERATING.md` and `docs/development/repository-hooks.md`.
- [ ] The reporter on the final head, the pull request and its independent review.

## Surprises & Discoveries

- Observation: the shared skill's report form differs from the list in #81, and the issue says to follow the skill. The differences that matter: the report starts with `Verdict:`, `Reviewed:` and `Review:` lines; every finding has `Counts: yes | no` (a finding the change did not cause does not count, even a `blocker`); `Reviewed: none` exists for documents that are not in git; and a `blocker` with `Counts: no` is a finding that does not block and so needs an issue.
  Evidence: the severity reference in skills#39 (quoted in full under "Interfaces and Dependencies", so this plan stands alone).
- Observation: skills#39 is open, not merged. The form below is pinned to its head 4f291b3. If the form changes before it merges, this plan changes first.
  Evidence: `gh pr view 39 -R TwelveApart/skills` says OPEN.
- Observation: the merge command today reads only the newest status (`state` and `created_at`) and ignores its `target_url`, which links to the review comment. Everything the new merge gate needs is in that comment, so no new storage is needed.
  Evidence: `parseCommitStatuses` in `src/modules/architecture-standard/domain/independent-review.ts` keeps `id`, `state`, `context` and `createdAt` only.

## Decision Log

Each decision below is one the coordinating session should confirm or change before code is written. They are written so that "no objection" lets the build go on.

- Decision: `review:record` loses `--verdict`. The verdict is derived from the report, and the report's own `Verdict:` line must agree with it.
  Rationale: the issue wants the reviewer unable to choose a verdict that disagrees with the findings. A flag that could still be passed would be a second place to disagree. The coordinating session's command line changes by one flag.
  Date/Author: 2026-12-24, builder.
- Decision: `--head` stays, and must equal the report's `Reviewed:` line and the pull request's current head. `Reviewed: none` is refused.
  Rationale: a review of a pull request always has a commit. `none` is for product documents that are not in git. Three checks on one value cost nothing and each catches a different mistake (a stale report, a typed wrong flag, a head that moved).
  Date/Author: 2026-12-24, builder.
- Decision: the findings that need an issue are every finding that does not block: all `minor` findings, and every finding with `Counts: no` (including a `blocker` or `major` that the change did not cause). The merge command takes one `--finding-issue <number>=<issue link>` flag for each, and refuses without them.
  Rationale: the comment on #81 asks for exactly this, so that a serious old fault cannot be lost under a clean verdict. A link is checked to be an issue in the same repository that exists and is not a pull request. The code cannot check that the issue describes the finding; the merge commit body records the links so a person can.
  Date/Author: 2026-12-24, builder.
- Decision: the merge gate reads the report from the review comment that the newest `independent-review` status links to, and checks that comment's SHA-256 line against its text, so an edited comment is refused.
  Rationale: the comment is the durable record `review:record` already writes, and it already names the head and the text digest. This needs no new storage and no new command. A status with a `success` state whose link is not a review comment of this pull request is refused, because the findings behind it cannot be read.
  Date/Author: 2026-12-24, builder. This tightens one thing beyond the issue: a status posted by hand, with no recorded comment, no longer merges.
- Decision: no path for old-form reviews. A review comment without the line `Review format: typed-1` is refused by the merge, and the message says to record the review again.
  Rationale: few reviews are in flight, and a fallback would let anyone skip the findings check by leaving out one line. The coordinating session decided this on 2026-12-24 (it replaces the builder's first proposal of a legacy path).
  Date/Author: 2026-12-24, coordinating session.
- Decision: text after the last finding stays free, and the parser ignores it. Small additions to the form are expected to be filed for the shared skill (for example a `File before merge:` line after the findings); they must not make a valid report invalid.
  Rationale: the form comes from a skill that is not merged yet.
  Date/Author: 2026-12-24, coordinating session.
- Decision: `Review: first | repeat` is read, validated and recorded. It is not checked against earlier reviews. The rule that a repeat review counts only open, new or `blocker` findings stays the reviewer's judgment, expressed in `Counts`.
  Rationale: checking it needs the identity of a finding across two reviews, which the form does not give. Mandem enforces what it can read: the severities, `Counts`, the verdict that follows from them, and the issue links.
  Date/Author: 2026-12-24, builder.
- Decision: `Location`, `Consequence` and `Fix` are non-empty text. `Location` is not parsed into a file and a line.
  Rationale: the skill allows a document section or a file with no single line. Parsing would refuse honest reports.
  Date/Author: 2026-12-24, builder.

## Outcomes & Retrospective

Built as planned, with no legacy path. What a reviewer will notice:

- A finding label outside a numbered finding in the free text is refused, so a finding written in the wrong form (for example `**2.**`) cannot be dropped silently under a `clean` verdict.
- The comment's `issue_url` is checked as well as the link, so a comment from another pull request cannot stand in.
- A session or model name on two lines is refused at record time, so it cannot forge a header line.
- Read-only checks against GitHub: a pull-request comment's `issue_url` ends in the pull request's number, an issue answers without a `pull_request` key and a pull request with one, and a missing issue answers 404.

Left for later, and named so they are not lost: checking that `Review: repeat` matches an earlier review, and checking that an issue describes its finding.

## Context and Orientation

Mandem merges a pull request only after a fresh session reviews its exact head. That review is recorded by `bun run review:record` (`scripts/record-review.ts`), which posts two things on GitHub: a pull-request comment holding the review text, and a commit status named `independent-review` on the head (`success` for a clean review, `failure` for changes required). `bun run pr:merge:reviewed` (`scripts/merge-reviewed-pr.ts`) merges only when the newest `independent-review` status on the head is `success`, and the head is still the pull request's head. GitHub is asked to merge with `--match-head-commit`, so a commit pushed in between makes the merge fail.

The pure rules live in `src/modules/architecture-standard/domain/independent-review.ts` (`assertReviewInput`, `reviewComment`, `reviewStatusFor`, `decideMerge`, `parseCommitStatuses`). The GitHub calls live in `scripts/independent-review-github.ts` (`readPullRequest`, `readStatuses`) behind the `GhClient` interface, and the tests use `scripts/fake-github.ts`, a fake of `gh` that records every call. The tests are `scripts/record-review.test.ts` and `scripts/merge-reviewed-pr.test.ts`, run with `bunx vitest run scripts`. The architecture rule that matters here: the domain imports nothing from outer layers and does no input or output; `scripts/` holds the commands and the GitHub adapter. Every TypeScript file starts with a `@fileoverview` comment, there is no `any`, and the repository uses Bun.

Terms. A **finding** is one problem a review reports. A **report** is the text a reviewer writes, in the form below. **Counts** says whether the change caused the problem, made it worse or relies on it; a finding that does not count never blocks. The **head** is the newest commit of the pull-request branch.

The report form (from TwelveApart/skills#39, pinned to head 4f291b3). The first three lines are exactly these labels, each with one value and nothing after it:

    Verdict: clean | changes-required
    Reviewed: <full 40-character commit> | none
    Review: first | repeat

A blank line follows. Then either the line `No findings.`, or numbered findings, one block each, starting at 1:

    1. <one sentence: what fails>
       Severity: blocker | major | minor
       Evidence: proved | inferred
       Counts: yes | no
       Counts reason: <only when Counts is no>
       Location: <file and line>
       Consequence: <the case that meets it and what goes wrong>
       Fix: <a concrete change>

Everything after the last finding (the label that says the review is automated, the checks run, the limits) is free text that the program does not read. A finding is `blocker` when it loses data, opens a security hole or stops the change from doing its main job; `major` when it gives a wrong result in a case that ordinary use will meet; `minor` otherwise. The verdict rule: `changes-required` when at least one finding with `Counts: yes` is a `blocker` or `major`, otherwise `clean`.

## Plan of Work

Milestone 1 builds the pure part, with its tests first. Create `src/modules/architecture-standard/domain/review-report.ts` with the types and functions listed under Interfaces. `parseReviewReport(text)` reads the report strictly and throws `IndependentReviewError` with a message that names the line and what to write instead. It accepts `\r\n` line endings and ignores a byte-order mark. It refuses: a missing or misordered header line; a verdict, `Review` or `Severity`/`Evidence`/`Counts` value outside its closed list (case matters); a `Reviewed` value that is neither a full lowercase 40-character commit nor `none`; text after a value on an enumerated line; a finding with a missing, duplicate or unknown label; numbering that does not run 1, 2, 3; `Counts reason` with `Counts: yes`, or missing with `Counts: no`; an empty `Location`, `Consequence` or `Fix`; and `No findings.` together with findings, or neither. A `Consequence` or `Fix` may continue on following lines that are indented four spaces or more. `deriveVerdict(findings)` applies the rule above. `blockingFindings`, `findingsNeedingIssues` and `assertReportConsistent(report)` follow from it: the last throws when the report's `Verdict:` line is not the derived verdict (the message names the finding that forces `changes-required`, or says that no finding forces it), and when `No findings.` comes with `changes-required`.

Milestone 2 changes `review:record`. In `scripts/record-review.ts` remove `--verdict`; after reading `--review-file`, parse it, check consistency, require `Reviewed:` to equal `--head`, and take the verdict from `deriveVerdict`. `ReviewInput` in `independent-review.ts` carries the parsed report instead of a verdict. `reviewComment` writes the same lines as today, plus a line `Review format: typed-1` and a line `Findings needing an issue: <n>` (a convenience for people; no code reads it), then `---`, then the review text unchanged, so the digest line still covers exactly the text. The status description names the counts, for example `Independent review: no blocking findings, 2 to file`, within GitHub's 140-character limit. All the existing refusals stay (reviewer is an author, head not current, pull request not open on `main`, comment too long, no status when the comment fails).

Milestone 3 changes the merge. `parseCommitStatuses` also keeps `target_url`. In `scripts/independent-review-github.ts` add `readReviewComment(gh, repository, pullRequest, url)`, which accepts only a link of the form `https://github.com/<repository>/pull/<number>#issuecomment-<id>` for this pull request, reads the comment through `gh api repos/<repository>/issues/comments/<id>`, and returns its body. In the domain add `readRecordedReview(body, head)`: it checks the first line names this head, finds the `SHA-256 of the review text below` line and the `---` separator, recomputes the digest of the text after it (the domain is given a digest function so that it stays pure), and returns the report. It refuses a comment that has no `Review format: typed-1` line, with a message that says to record the review again. The comment's `issue_url` must also end in this pull request's number. `decideMerge` gets the recorded review and the issue links and adds these refusals after the existing ones: the status is `success` but the report derives `changes-required`; the digest does not match; the status link is not a review comment of this pull request; and a finding that needs an issue and has no link, a link for a number that is not such a finding, a link that is not an issue of this repository, and a link that GitHub cannot find or that is a pull request. `scripts/merge-reviewed-pr.ts` accepts `--finding-issue <number>=<link>` any number of times, checks each link with `gh api repos/<repository>/issues/<number>`, and passes the merge a body that lists `Review finding <number> (<severity>): <summary> -> <link>` for every finding that needed one. The refusal for missing links lists each finding with its number, severity, `Counts`, summary and `Counts reason`, says to file the issue (one issue may hold several findings), and shows the flag to add.

Milestone 4 updates the two documents that describe the rule and the plan's outcome, then runs the checks and opens the pull request.

## Concrete Steps

Work in a worktree on a branch from `main` named for the code, not this plan's branch. For each milestone, write the tests first and watch them fail:

    bunx vitest run src/modules/architecture-standard/domain/review-report.test.ts   (milestone 1; the merge rules are in independent-review.test.ts beside it)
    bunx vitest run scripts/record-review.test.ts   (milestone 2)
    bunx vitest run scripts/merge-reviewed-pr.test.ts   (milestone 3)

At the end, from the repository root:

    bun run authored-files:check
    bun run architecture:check
    bun run vocabulary:check
    bun run typecheck
    bun run lint
    bun scripts/check-documentation.ts --mode full
    TMPDIR=<a folder on a persistent disk> bun run ci:local -- <pull request> <full head sha>

Expect each check to print nothing and exit 0, and the reporter to leave a `repository-quality` status of `success` on the head.

## Validation and Acceptance

Behavior, as a person would see it, using the fake GitHub of the tests (no real pull request is touched):

1. A report with `Verdict: clean` and one `minor` finding is recorded. A comment and a `success` status are posted; the comment holds `Review format: typed-1`. The same report with `Verdict: changes-required` is refused before anything is posted, and the message says that no finding with `Counts: yes` is a `blocker` or `major`.
2. A report with a `major` finding that counts and `Verdict: clean` is refused, naming finding 1. With `Verdict: changes-required` it posts a `failure` status.
3. A report with a `blocker` that has `Counts: no` and `Verdict: clean` is recorded as clean, and the merge command then refuses without a link for it.
4. `Reviewed: none`, a `Reviewed` commit that is not `--head`, and a `--head` that is not the pull request's head are each refused, and nothing is posted.
5. Each malformed report in the list under Milestone 1 is refused with a message that names the line. A report that is valid except for text after the labels (an "Automated review" paragraph, the checks, the limits) is accepted.
6. The merge command, on a clean typed review with findings 1 (`minor`) and 2 (`blocker`, `Counts: no`), refuses with both findings listed; refuses with only `1=` given; refuses `3=` (no such finding); refuses a link to another repository, to a pull request, and to an issue that does not exist; and merges with `--finding-issue 1=<link> --finding-issue 2=<link>`, passing `--match-head-commit` and a body that lists both links.
7. The merge command refuses when the comment text was edited after it was posted (the digest differs), when the status link is not a review comment of this pull request, and when the status is `success` but the recorded report derives `changes-required`.
8. A comment in the old form (no format line) is refused, and the message says to record the review again. A status with no review comment behind it is refused too.

Run `bun run test:coordination` too, to show that nothing outside the review tooling changed. The new tests fail before the change and pass after.

## Idempotence and Recovery

Recording the same report again posts another comment and another status, and the newest status decides, as today. If the comment posts and the status fails, the command says so and is run again. The merge command only reads until its last call, and a refusal changes nothing. A merge that GitHub refuses (the head moved) changes nothing. Nothing in this change touches the live ruleset or any pull request.

## Artifacts and Notes

A refusal the operator should see, for the review in acceptance step 6 with no links:

    not merged: 2 findings do not block and need an issue before the merge.
      1. minor, counts: the error message names no file. Location: scripts/x.ts:12
      2. blocker, does not count (it was there before the change): the old export loses a line. Location: scripts/y.ts:40
    File the issues (one issue may hold several findings), then run again with:
      --finding-issue 1=<issue link> --finding-issue 2=<issue link>

## Interfaces and Dependencies

In `src/modules/architecture-standard/domain/review-report.ts` define:

    export type Severity = "blocker" | "major" | "minor";
    export type Evidence = "proved" | "inferred";
    export interface ReviewFinding {
      readonly number: number; readonly summary: string; readonly severity: Severity; readonly evidence: Evidence;
      readonly counts: boolean; readonly countsReason?: string;
      readonly location: string; readonly consequence: string; readonly fix: string;
    }
    export interface ReviewReport {
      readonly verdict: ReviewVerdict; readonly reviewed: string | "none"; readonly review: "first" | "repeat";
      readonly findings: readonly ReviewFinding[];
    }
    export function parseReviewReport(text: string): ReviewReport;
    export function deriveVerdict(findings: readonly ReviewFinding[]): ReviewVerdict;
    export function findingsNeedingIssues(findings: readonly ReviewFinding[]): readonly ReviewFinding[];
    export function assertReportConsistent(report: ReviewReport): void;

In `independent-review.ts`: `ReviewInput` replaces `verdict` with `report: ReviewReport`; `CommitStatus` gains `targetUrl: string | null`; `readRecordedReview(body, head, digest)` returns `ReviewReport`; `decideMerge(facts, head, statuses, recorded, links)` returns the existing `MergeDecision`. In `scripts/independent-review-github.ts`: `readReviewComment` and `readIssue`. No new dependency. The parser is plain TypeScript, with no library, so the form stays readable in one file.

Dependencies outside this repository: TwelveApart/skills#39 (the form). Not built here: any check that `Review: repeat` matches an earlier review, and any check that an issue describes its finding. Those are named so they are not lost; none is needed for this plan to work.

Revision note (2026-12-24): first version, written after reading the issue, its comment and skills#39.

Revision note (2026-12-24, second): the coordinating session approved the plan with one change, so the legacy path for old-form reviews, its test and its follow-up are removed from every section; text after the last finding is stated to stay free; the home path is gone from the command example. The command records its own review: this pull request is reviewed and merged with the version of the tool that is on `main`, and the new form applies from the next pull request.
