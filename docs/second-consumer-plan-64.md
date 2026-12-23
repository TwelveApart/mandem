# Second consumer on Mandem (issue #64, parts 2 to 4)

The operator approved the plan in #64 on 2026-12-23. This one living plan covers parts 2, 3 and 4.
It uses the lean delivery exception that #58 used: affected tests, the exact-head local quality
reporter, and one independent review per pull request, with no clean-room plan review rounds. Part 1
is merged (#65, #72). Each part is one pull request, in order, from `main`.

The second consumer opens one Herdr workspace per builder, runs three or four builders at once, and
mixes Claude and Codex agents. Its coordinating session runs elsewhere. Mandem must find, observe and
wake those sessions without being in their workspace.

## Facts checked against real Herdr (read-only, 2026-12-23)

I ran `herdr workspace list`, `herdr pane list`, `herdr agent list` and the `--help` of the agent and
pane commands. Nothing was prompted, renamed, closed or moved.

- `herdr pane list` and `herdr agent list` with no `--workspace` list every workspace on the server.
  Both answer `{ "id", "result": { "type", "panes" | "agents" } }`.
- Pane IDs are workspace-qualified (`w3J:p4`). Closed pane IDs are not reused. A moved pane gets a
  new ID, so a stored pane ID can go stale, and it then fails instead of reaching another agent.
- An agent record has `pane_id`, `workspace_id`, `agent` (`claude` or `codex` here), `agent_status`
  (`idle`, `working`, `done`, `blocked`, `unknown`), `agent_session`, `terminal_title` and an optional
  `name` and `interactive_ready`. A pane that holds no agent has no `agent` and status `unknown`.
- A pane has a `label` only after `herdr pane rename`. That is how Mandem marks a pane it owns, as
  `mandem:<label>`. An agent `name` is separate, unique among live agents on the server, and follows
  the pane's current occupant.
- `herdr agent prompt`, `agent get` and the other agent commands take a pane ID or a unique live
  agent name. They need no workspace argument.

## Decisions

- **One identity rule, in `domain/live-agents.ts`.** `matchLiveAgent` finds a registered session's agent:
  by its registered pane when it has one, otherwise by agent name equal to the session name; two
  matches are ambiguous. The stream monitor uses it and reports a name that differs from the session
  as an identity mismatch. This keeps #62's direction: the session registry is the single agent identity.
- **One wake rule, `wakeRoute`, with four cases.** (1) Registered with a pane: the agent in that pane.
  (2) Registered without a pane: the one live agent named like the session. (3) Not registered, with
  an owned pane: the agent in that pane. (4) Not registered, no owned pane: nobody; a live agent that
  merely has the name is never prompted. Two matches, or two owned panes with the session's label,
  fail the wake. None fails it only for a `stream.need`, a stale registered pane, or an owned pane that
  lost its agent; a session that only polls its inbox is not failing. Failures count in `/health`. Entries that the case does not name cannot change the answer.
- **A registered pane is trusted, and that is a risk.** The wake prompts whichever agent is in the
  registered pane, even if its name is not the session's. Herdr never reuses a pane ID, so a stale ID
  fails. But a person can start another agent in a live pane, and the wake then prompts it. The stream
  monitor reports that as an identity mismatch; the wake does not refuse it. Refusing would make a wake
  depend on a name that an unnamed agent does not have.
- **A bad entry is skipped, not fatal.** A pane or agent record that cannot be read, or a blank
  `mandem:` label, is skipped and reported (`lastHerdrProblem` in `/health`). A label that two panes
  share is ambiguous only for that label: launching or killing it fails, and a wake or stall check for
  a session without a registered pane that uses it fails or reports ambiguous. Everything else works.
  `/health` shows the last problem and when it was last seen; it is logged when it changes.
- **Ownership is the label.** Mandem owns a pane only when its label starts with `mandem:`, in any
  workspace. `kill` closes only owned panes. A duplicate owned label across workspaces is ambiguous for that label only.
- **No dependence on the service's own pane or workspace.** The adapter takes no workspace. Its parent
  pane is optional and used only to launch a new pane. Part 4 runs the service outside a Herdr pane.

## Part 2: any workspace

Change `herdr-pane.ts`, the wake path in `composition.ts`, `stream-monitor.ts` and their tests.

- [x] Add `tests/fakes/herdr.ts`: a fake Herdr that returns the real response shapes above for several
  workspaces, a Claude and a Codex agent, a blocked agent, an unnamed agent, a pane with no agent and
  an owned `mandem:` pane. Tests only; no live Herdr.
- [x] Failing tests first: activity across workspaces; an owned label as the session name; mixed
  agent kinds; a wake to a session in another workspace by registered pane and by name; a wake that
  fails on a missing or ambiguous agent and names it; `kill` closes only owned panes; a
  duplicate owned label is an error; launch without a parent pane says why.
- [x] Domain: `matchLiveAgent` for the stream monitor and `wakeRoute` for wakes, tested directly.
- [x] Adapter: list panes and agents on the whole server; make `workspaceId` go away; make the parent
  pane optional.
- [x] Composition: wake through `wakeRoute`; start Herdr when `HERDR_ENV=1` without needing a
  workspace variable.
- [x] README: the Herdr section describes the identity rule and ownership.

## Part 3: safe launch

Evidence read, read only: TwelveApart/roughpatch#766 and #767, the RoughPatch engineer launcher, the
second consumer's launcher, and `herdr agent start --help` (Herdr 0.9.x).

What went wrong in #766: the launcher returned a Herdr startup timeout, yet the engineer had started
in its pane and was working. Afterwards a lookup by name failed, because the name was lost, and a
lookup by pane found the working session. The orchestrator restored the name by hand and did not
launch again. A retry would have put a second builder on one task. The same launcher registers the
session before it starts the agent, so a failed start leaves a registration behind, and its only
guard against a double launch is a check of the live list that a timeout makes useless. The second
consumer's launcher already reserves a send before sending. Part 3 makes that the rule for starts.

Herdr facts: `herdr agent start NAME --kind KIND --pane PANE [--timeout MS] -- ARGS` starts a
supported agent in an existing pane that is at its shell prompt. "Success means the expected agent
was detected in the same terminal and is ready for input." The default wait is 30 seconds, the
maximum 300. It supports Claude and Codex and many other kinds.

### The launch rules: reserve, start, confirm, uncertain, recover

A launch is one row in the SQLite database, in one of these states: `starting`, `confirmed`, `uncertain`,
`released`. The row is written as `starting` in the same step that reserves the session, stream, pane and
worktree; a separate `reserved` state was dropped because a crash in either state settles the same way. The
first review of #76 found that four of the five problems had one cause each, and the rules below were
rewritten around those causes. The second review found one more cause, in rule 1, and its fix is written
into rules 1 to 3, 5 and 6. They replace the first version.

1. **A launch belongs to a stream, and the stream is the task.** The second review showed that a free task
   label and a registered stream are two things that drift apart: a builder registered on a stream by hand
   or before this feature, or a task spelled differently, let a second agent work on the same stream. So
   the request has one field, `stream`, together with the session, the profile, the pane, the worktree and
   the brief. Mandem registers the session on that stream, and registration data that carries a `stream`
   of its own is refused. The stream is trimmed and then checked by the stream rules registration already
   has. The database allows one open launch per stream, per session, per pane and per worktree. Rows change
   by row ID only. The row records the stream, profile, worktree and brief. A consumer that launches an
   agent which has no stream cannot use `mandem launch`; it is for builders on a stream.
2. **Every check that can refuse runs before the reservation.** In this order: the session name against
   Herdr's rule (`[a-z][a-z0-9_-]{0,31}`), the registration data (the same check `session register`
   makes), the profile, the worktree and brief, the consumer's trust check, that the pane's folder is the
   worktree the request names, that the pane carries no `mandem:` label of another session, that no open
   launch holds the stream, session, pane or worktree, that no live agent has the name or sits in the
   pane, and the session registry: when any registered session, the requested one or any other bound to the
   same stream, has a live agent, found by its registered pane or by its name when it has no pane, the
   launch is refused, however that session was started. A launch is also refused while Herdr's listing
   holds a record that cannot be read, because that record could be the agent that decides the answer.
   Wakes still skip such a record. A refusal leaves no row and no registration.
3. **A start has a deadline, stored on the row.** The deadline is the reservation time, the profile's
   timeout and a margin (30 seconds unless the profile says otherwise). The `herdr` command can outlive
   the service that ran it, and a start that timed out can still produce an agent, so an empty pane proves
   nothing before the deadline. If the clock was wrong at the reservation, so that
   the row's reservation time lies in the future, the first `recover` or `release` that sees it restarts the
   deadline from now and stores that, so a wrong clock can never lock a launch for years. Until the deadline
   passes, `release` is refused, and `recover` says when the launch can be released. The cost is that after a failed start an operator waits up to the timeout plus the
   margin before releasing.
4. **Only the process that owns the database settles or changes launches.** A service that has a launch
   configuration takes an exclusive lock on `DATABASE.owner` before it opens the database, settles
   anything or binds a port, and holds it while it runs. The lock is an SQLite exclusive lock on its own
   file, so the operating system frees it when the process dies, even by `kill -9`. A second launching
   service on the same database, on any port, exits before it changes anything. A service without a launch
   configuration never touches launches and needs no lock, so the existing case of two services reading one
   database (the stream routing test relies on it) keeps working. This narrows the design file's wording,
   which would have ended that case; it still gives the guarantee the finding needs. The lock is taken on
   the database's real path (a symlink is resolved first). A collision is retried for about a second, so two services that claim at the
   same instant yield one winner and not two losers. The owner file must never be deleted while a service
   runs.
5. **Confirmed means that the agent Mandem started is there and ready.** The agent in the pane must be of
   the kind the row records and must not be blocked or in an unreadable state. A different kind, a blocked
   agent (it is waiting at a question in that pane for a person to answer) or an unknown state keeps the
   launch `uncertain`, and the message says what a person must do in which pane. Mandem never answers the
   question. `release` is refused while a live agent has the session's name in any pane, as well as while
   one is in the launch's pane. `recover` on a confirmed launch whose agent has gone says that the pane is
   empty and points to `release`. Every message about a finished or foreign agent (an agent that is `done`
   and still in its pane, an agent of another kind or name, a launch that is confirmed) says the same
   way out: end the agent in that pane, then release the launch. No message sends a person round a circle
   of `recover` and `release`. Releasing a launch clears the registered pane of its session, when that pane
   is the launch's pane, so a reused pane never leaves the old session pointing at another agent.
6. **Named profiles.** The configuration file holds profiles, each with a kind, arguments, an optional
   trust check, a timeout and a margin. The request picks a profile by name and never supplies a
   command, so one service can start Claude and Codex builders and keeps one set of reservations. Only the
   four tokens `{session}`, `{pane}`, `{worktree}` and `{briefFile}` are replaced; any other brace is
   literal, so inline JSON settings work. A trust check runs as an absolute program path that carries no token at all, so it can never
   come from the worktree it checks. It is killed with SIGKILL at its time limit, and a timeout is a refusal.

The steps are unchanged: reserve (rule 2, then the write as `starting`), start once, confirm (rule 5, which names the
agent, registers the session and marks the row), uncertain on any doubt (a restart settles `starting` rows to `uncertain`, once the process owns the database), and recover, which reads the pane and
never starts an agent. Recovery adopts an agent in the pane that has no name or the session's name, is of
the recorded kind and is ready.

The consumer creates the workspace, the pane and the worktree before it launches, and decides what to do
with them after a refusal: a refused launch changed nothing in Mandem, so it can fix the cause and ask
again, or remove them. While a launch is `uncertain`, it must not remove them. Mandem sends no brief and
no first prompt; for a Codex agent the consumer puts the first prompt in the profile's arguments or sends
it after the launch is confirmed.

The consumer supplies the profiles, brief and trust check through the configuration file. Mandem has no
default for them and starts nothing without it. The part 4 service and the CLI both go through this one
path.

Settled in the code: the surface is `mandem launch` plus `POST /launches`, `/launches/recover`,
`/launches/release` and `GET /launches`; `release` needs `--confirm-no-agent yes` from the caller and
refuses while an agent runs, or before the deadline. It does not need a second person. A confirmed launch
can also be released, once its agent is gone, so a finished session name can be reused.

- [x] Failing tests first, against the fake Herdr: reserve refuses a second launch; a timeout after
  the agent started leaves `uncertain` and one agent; recovery adopts it by pane and restores the name;
  recovery of an empty pane needs `release`; a crash between `starting` and confirm; a failed
  prerequisite leaves no row; no registration before confirm.
- [x] Launch store (SQLite, with its contract tests), launch use case, port, Herdr adapter call.
- [x] CLI and HTTP surface (`mandem launch`, `POST /launches`, `--launch-config`), README, plan update.
- [ ] Round 2 of #76 (one must-fix and seven smaller findings): the stream is the task and the registry
  decides (rules 1 and 2), then messages, the cleared pane on release, the clock, unreadable records, the
  lock's edges, the trust program, and the leftovers. Failing tests first, then the code, README and plan.
- [x] Review of #76, rules 1 to 6 above: failing tests first (including `kill -9` during a start and a
  second service on one database, as real processes), then the code, README and plan update.

## Part 4: background service

- Run as a user service that starts at boot and reconnects to Herdr when Herdr returns. Remove the
  `HERDR_ENV` requirement. `mandem health` reports a missing Herdr connection as a problem; #63 records
  that it reports `ok: true` today.
- Each consumer gets its own port and database. Coordinate the installer parts with #63.
- **Owner in the pane label (required before two services share one Herdr server).** A `mandem:`
  label does not say which service owns the pane. Two services, one in each of two workspaces, that
  both launch `engineer` with `fresh: true` close each other's pane, and `kill` would too. The label
  needs an owner or namespace. The existing consumer's labels must keep working, so a label with no
  owner keeps meaning "the only service on this server". Part 2 does not solve this; part 4 must, in
  the same change that lets a second service run.
- No live service is started or installed by a builder. The coordinating session installs it with the
  operator.
- Detail follows after parts 2 and 3. Update this section before writing code.

## Surprises and decisions log

- 2026-12-23: the existing wake reads a registered pane ID without checking that it is live, and the
  existing activity read drops every agent outside the service's workspace. Part 2 repairs both.

## Current result

Parts 1 and 2 are merged (#65, #73). Part 3 is built on branch `feat/safe-launch-64` and goes to review
as one pull request. It also fixes the three leftovers of #75: problems are logged when the set of
problems changes, a registered pane is judged by its pane, and the README states which wakes fail.

Next step: run the full local quality reporter on the exact head, open the part 3 pull request, and
update #64. Then part 4 (background service), starting with its own rules in this plan.
