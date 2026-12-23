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

Read first: TwelveApart/roughpatch#767 and #766, and the RoughPatch checkout, read only. #766 records
a launch that returned a timeout although the engineer had started. A blind retry would put two
builders on one task. The second consumer's launcher already reserves a send before sending; do not
copy text, names or paths from it, and call it "the second consumer" in anything published.

- Reserve a launch in SQLite before starting it. Record what happened. After an uncertain result,
  check for a running agent with the part 2 match before any retry. Never retry blindly.
- The consumer supplies its agent kind, model, worktree rules, trust checks and brief through a small
  configuration and adapters. Mandem starts nothing without it.
- Detail follows after the evidence is read. Update this section before writing code.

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

Part 1 is merged. Part 2 is implemented and in review as the pull request for branch
`feat/any-workspace-64`. The unit tests for the adapter and the match rule were written and seen to
fail first. The four service-level tests in `any-workspace.bun.test.ts` were written with the
change. Next step: after part 2 merges, read RoughPatch #766 and #767, update the part 3 section of
this plan, then write the failing tests for the launch reservation.
