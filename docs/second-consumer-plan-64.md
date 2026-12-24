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
- Pane IDs are workspace-qualified (`w3J:p4`). In the read-only checks of Herdr 0.9.0, a closed pane's ID was not given to a later pane. That is
  observed, not promised: nothing in Herdr's documentation says it, and I did not test a Herdr restart. A moved
  pane gets a new ID, so a stored pane ID can go stale. Mandem does not rely on non-reuse for safety: a wake
  trusts the registered pane, so if an ID were reused it would prompt whatever agent sits there. That is why a
  release clears the registered pane, and why a launch refuses an agent it cannot tie to its pane.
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
  registered pane, even if its name is not the session's. Herdr was not seen to reuse a pane ID (observed, not promised), so a stale ID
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
   launch is refused, however that session was started. An open launch that holds the registered pane does not
   excuse the agent there unless the agent's name is that launch's session, which a confirmed launch
   guarantees: a row on a pane is no proof that the agent in it belongs to the row. A launch is also refused while Herdr's listing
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
- [x] Round 2 of #76 (one must-fix and seven smaller findings): the stream is the task and the registry
  decides (rules 1 and 2), then messages, the cleared pane on release, the clock, unreadable records, the
  lock's edges, the trust program, and the leftovers. Failing tests first, then the code, README and plan.
- [x] Review of #76, rules 1 to 6 above: failing tests first (including `kill -9` during a start and a
  second service on one database, as real processes), then the code, README and plan update.

## Part 4: background service

Goal: the service runs as a systemd user service that starts at boot, owns no Herdr pane, copes with
Herdr being absent, and shares a Herdr server with other Mandem services without any of them closing
another's panes. Part 2 already removed the dependence on the service's own workspace, and part 3
launches into an existing pane. What still ties the service to a pane is the `HERDR_ENV` check and the
`HERDR_PANE_ID` and `HERDR_WORKSPACE_ID` gate.

### What the herdr command does outside a pane (read only, 2026-12-23)

I ran these with every `HERDR_*` variable removed, and against a socket path that does not exist.
Nothing was started, stopped or changed. The one real server was untouched.

- With no `HERDR_*` variable set, `herdr agent list` and `herdr status server --json` find the server
  at the default socket, `~/.config/herdr/herdr.sock`, and answer as in a pane. `HERDR_SOCKET_PATH`
  overrides the socket. A consumer on a named Herdr session needs its own socket path.
- `herdr` is on the operator's `PATH` as `~/.local/bin/herdr`, which a systemd user unit's `PATH` does
  not include, so the unit must name the command by absolute path. #63 records a machine that has no
  `herdr` command at all, so the path is configuration, found at install time and checked by doctor.
- When no server runs, `herdr agent list` prints `{"id":..,"error":{"code":"server_not_running",
  "message":"no herdr server is running at <socket>; ..."}}` on standard output and exits 1. A plain
  file at the socket path gives the same answer. The command never starts a server, so Mandem cannot
  start Herdr by asking it something.
- `herdr status server --json` always exits 0. Down, it answers `"status":"not_running","running":false`.
  Up, it answers `running`, `compatible`, `endpoint_compatible`, `version` and `restart_needed`. It is
  the cheap probe for "is Herdr there, and can I talk to it".

### The rules

1. **No pane, no environment.** The adapter stops requiring `HERDR_ENV`, `HERDR_PANE_ID` and
   `HERDR_WORKSPACE_ID`. Herdr is on by default in service mode and off only when the operator says
   `--no-herdr`. The command is `--herdr-command PATH` (default: `HERDR_BIN_PATH`, then `herdr` on the
   `PATH`) and the socket is `--herdr-socket PATH` (default: Herdr's own default). Run inside a pane,
   it still works as before. The old pane-splitting launch keeps its clear refusal without a parent pane.
2. **Herdr may be absent, at start or later. Only the probe changes the state.** The service never exits
   for want of Herdr. It keeps a connection state, `connected` or `disconnected`, with the time of the last
   change and the reason. Only a probe sets it, every 5 seconds. The probe asks `herdr status server --json`
   and then lists the agents and the panes, because every wake needs both listings and a Herdr whose status
   answers while a listing hangs is not usable. An
   answer of `server_not_running`, a missing command, a timeout, `compatible: false` or a failing listing is
   `disconnected`, each with its own reason. A call that fails as unavailable does not set the state: it asks
   for an immediate probe, which runs at most once at a time. A call that succeeds changes nothing, so a slow
   or half-working Herdr cannot make the state flap, and `compatible: false` stays `disconnected` until a
   probe says otherwise. There is no cached failure, so a Herdr that returns is picked up without a restart.
   Each change is logged with its reason, so the journal shows an outage.
3. **Wakes missed while disconnected are not lost, and each session is prompted once.** A wake that fails is
   recorded in SQLite in `session_wakes`, one row per session topic (first and newest message ID, how many
   messages, whether one was a `stream.need`, first failure, attempts, last error). A prompt only says to read
   the inbox, so one prompt per session is enough, and the rows are bounded by the number of sessions. When a
   probe changes the state to `connected`, and when the service starts, each row is tried once, oldest first,
   with one prompt per session. `wakeRoute` decides who is prompted, as for a live wake: a session that was
   never registered but owns a pane is woken, and a row whose route says nobody is dropped. A row is dropped,
   without a prompt, when every message from its first failed one on has been acknowledged. A prompt that
   succeeds, live or in a retry, also removes the row, but only a row no newer than the message it covered: a
   retry removes the row it read, never one that a newer message has updated meanwhile. A row whose messages
   are all acknowledged is not counted in health and is cleared. A wake that failed as unavailable (not a stale
   pane, not a timed-out prompt) is also tried once more by the next successful probe, so one slow listing
   while Herdr is healthy does not leave it waiting for the next outage; a retry that fails does not ask again.
   A prompt that times out may have arrived, so it is recorded as
   possibly delivered: logged and shown in health, removed from the rows, and never sent again by itself. The
   message stays in the inbox. Nothing loops: a wake that fails otherwise stays for the next reconnect and
   shows in health. A pending wake has no timer and no time limit: it waits until the next reconnect or
   restart, and the README says so. A retry stops between wakes when the service stops, and a failing database
   write while recording a wake is logged, never fatal.
4. **Health tells the truth.** `/health` reports `herdr` as `"connected"`, `"disconnected"` or
   `"disabled"`, with `herdrSince`, `herdrReason`, `pendingWakes` (sessions waiting) and
   `possiblyDeliveredWakes`. When Herdr is expected and
   `disconnected`, it answers `ok: false` with HTTP 503, so `mandem health` exits non-zero, prints the answer
   with its reason, and a supervisor sees it. `disabled` is ok. A reachable service with a Herdr problem is not
   `ok: true`; this is the case #63 recorded. Missing SQLite stays `ok: false` as today. `isCoordServiceHealthy`
   is false while Herdr is away, so a caller that wants "is anything listening" must not use it to decide to
   start a second service.
5. **One name, one port, one database per consumer.** `mandem serve --consumer NAME` takes a name
   (`[a-z][a-z0-9-]{0,31}`) and has no default port or database for it: `--port` is required, and the
   database is `$XDG_STATE_HOME/mandem/consumers/NAME/coordination.sqlite`, `0600`, in a `0700` folder.
   The port is bound on `127.0.0.1` only (already so in code; a test pins it). A service without a name is
   the existing consumer's: port 8991 or `COORD_SERVICE_PORT`, `$XDG_STATE_HOME/mandem/coordination.sqlite`,
   unchanged.
6. **A label has an owner, and an agent in another owner's pane is not ours.** A named service labels its
   panes `mandem[NAME]:SESSION`; an unnamed service keeps `mandem:SESSION`. One function parses every Mandem
   label into `{consumer, session}`, with the unnamed consumer as its own value. The two forms cannot be
   confused, because `mandem:` never begins `mandem[`. A service owns only the panes whose consumer is its
   own, so an existing consumer's labels keep working with no change, and at most one service on a Herdr
   server may be unnamed. A pane owned by another consumer is foreign. A launch refuses a foreign pane. Wakes,
   name matching, stall checks and kills skip the agents in foreign panes, so a service never prompts, counts
   or closes another consumer's agent. A foreign agent still counts for one thing: a launch refuses a session
   name that a foreign agent already has, because Herdr's names are unique on a server. Agent names are unique
   on a Herdr server, so two consumers must not give two agents one session name; a consumer prefixes its
   names. A pane with a label that no consumer parses (blank, or a bracketed name that is not valid) is
   logged and ignored. `mandem launch` does not label its pane, so an agent it started has no owner until a
   person labels the pane: "never prompt, count or close another consumer's agent" holds only for labelled
   panes. A foreign pane's refusal says that a person can relabel or close the pane in Herdr, so a label left by
   a consumer that no longer runs locks nobody out.
   **Two questions, kept apart.** A service reads the whole server, and its listing answers two different
   questions, with two sets of names in the code. *"May I act on this agent?"* is answered by `agents`
   (only agents outside another consumer's pane) for: the wake route, the stall and claim checks of the stream
   monitor, name matching for those, and kills (which use owned labels). *"Could an agent be running here?"* is
   answered by `agentInPane` and `agentNamed`, which also see the foreign agents, for: the launch's name check
   and its pane check, the registered-session check (a registered pane on the stream, and a live agent with the
   session's name), `recover` on a confirmed launch, `recoveryFor`, and `release`. Any agent in the launch's pane,
   or in a registered pane on the stream, or with the session's name, refuses; `recover` never says a pane is
   empty while any agent is in it. The message names the pane's label and gives both ways out: relabel the pane
   in Herdr, or end the agent. Naming an existing service is therefore: stop it, relabel its panes
   `mandem[NAME]:SESSION`, then start it with the name.
7. **Install, update, remove and status, with one command (pull request 4b).** `mandem service
   install|update|remove|status --consumer NAME`. `install`, `update` and `remove` first print what they will
   do (the files they write, the unit text, the commands they run, and the backup they take) and change
   nothing until they are run again with `--apply`. `status` only reads. This is the smaller version: rollback
   by command, `remove --delete-data` and the backup comparison are #63's (rule 9). `service` commands print
   text, not JSON, and exit non-zero when they refuse or fail.
   - **The printed plan is complete.** It lists, in order: the checks it made and their results; every folder it
     would create (with its mode); every file it would copy (source, destination, mode, SHA-256); every file it
     would write (path, mode, and the whole text of the unit); every link it would move (path, old target, new
     target); every command it would run (`systemctl --user ...`, exactly as run); the database backup (source,
     destination); and, for `update`, the wait for health and what happens if it fails. A step already in place is
     listed as "already in place" and not run, so a second `install` prints "Nothing to change". The same code
     that prints a step runs it, so the plan cannot differ from what `--apply` does. The one thing the plan
     runs before `--apply` is `DIST/mandem-server --version`, which reads the operator's own build and changes
     nothing; the plan says so.
   - **What runs is what the service says runs (review of #82).** `/health` reports `build`: `version` (what
     `mandem-server --version` prints) and `sha256` (of the executable file the process runs, so the same
     value as `sha256sum DIST/mandem-server` for the copy that was installed). `install`, `update` and `status`
     compare that with the target and never trust the `current` link alone. "Already runs" and "Nothing to
     change" need a match **and** good health; a link that names the new version while the old process still
     runs, or while nothing answers, is an unfinished update, not a finished one. `status` prints the linked and
     the running version side by side.
   - **An update leaves a record while it is in progress.** `update.json` sits beside the database that the
     unit names (so does `backups/`; every command finds them from the unit's `--db`, never from its own
     environment) and is written (one rename) before the update changes anything. It is removed when the update
     succeeds or the return to the previous version has completed. It holds: the previous and the new link target and
     the SHA-256 of each `mandem-server`; the launch file's path, its text before and the SHA-256 of the new one
     (when `--launch-config` replaces it); the backup path and the schema digest; the `phase` (`started`, then
     `restarted` once the restart command has returned); and the `owner`, the process id and start time of the
     process that runs the update. One function reads it for `install`, `update`, `remove` and `status`.
     - A record whose owner process still lives is an update that is going on, not one that did not finish:
       `update`, `install` and `remove` refuse ("still running (process N)") and `status` says UPDATE RUNNING. The
       same process id with another start time is another process.
     - A rerun of `update` (no `--from` needed) settles an unfinished record first. It is finished only when the new
       version is linked and runs (the build `/health` reports), the new launch file is in place, and, for an update
       that keeps the same build (only the launch file changed), the phase is `restarted`. Then the record is
       deleted. Otherwise the previous version is put back (link, launch file, restart, wait for the previous
       build), the record is deleted, the command exits non-zero, and it says to run `update` again to retry.
       A build given with `--from` that is not the build of the unfinished update is never installed by settling:
       the command says "was NOT installed" and exits non-zero. When the previous folder is gone and the new version
       does not run, it says so before changing anything and names the way out that keeps the database:
       `remove --force`, then `install` with a build that works.
     - `status` prints an unfinished update. A record with no unit and no link is left over: `install` and `update`
       say to run `remove`, which deletes it without `--force`. With a unit or a link, `install` refuses and
       `remove` refuses unless `--force`, which also deletes the record. The launch file named by `--launch-config`
       is replaced next to the link move, after the backup, and goes back with the version.
   - **Paths.** All from `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CONFIG_HOME` (defaults under `$HOME`). Versions
     are shared: `$XDG_DATA_HOME/mandem/versions/<version>-<hash>/`. `current` is per consumer, so one consumer
     updates without the other: `$XDG_DATA_HOME/mandem/consumers/NAME/current`, and the unit's `ExecStart` goes
     through it. The database, `0600` in a `0700` folder, is `$XDG_STATE_HOME/mandem/consumers/NAME/`.
   - `install --from DIR --port N [--launch-config FILE | --no-launch] [--herdr-command PATH]
     [--herdr-socket PATH]`: copies `mandem` and `mandem-server` from a built `dist` folder to
     `$XDG_DATA_HOME/mandem/versions/<version>-<hash>/`, where `<version>` is what `mandem-server --version`
     prints and `<hash>` is the first 12 hex digits of the SHA-256 of the `SHA256SUMS` text, which names both
     binaries, so a build where only `mandem` changed gets its own folder. `SHA256SUMS` is written there. The same input gives the same folder, so a second `install` changes nothing. It links
     `current` to the folder, writes `~/.config/systemd/user/mandem-NAME.service`, runs `systemctl --user
     daemon-reload` and `enable --now`. Mandem verifies no download: the folder is built locally.
   - The unit: `ExecStart` is the absolute path `.../current/mandem-server serve --consumer NAME --port N
     --db ABSOLUTE_DATABASE_PATH --herdr-command PATH [--herdr-socket PATH] [--launch-config FILE]`; `Restart=on-failure`, `RestartSec=5`
     (longer than the lock's one-second retry, so a refused claim never spins); the database is named in the
     unit with `--db`, so the installer and systemd's own environment cannot disagree about it, and `update`
     reads it from the unit; an empty `XDG_*` value counts as unset; `WantedBy=default.target`;
     `UMask=0077`; logs go to the journal (`journalctl --user -u mandem-NAME`, printed by `install`). The
     Herdr command is found at install time from `--herdr-command`, then `HERDR_BIN_PATH`, then `PATH`, and
     written as an absolute path, because a unit's `PATH` does not hold it. When none is found, `install`
     stops and says to pass `--herdr-command` or `--no-herdr` (which writes `--no-herdr` in the unit, and is
     refused together with a launch file, because a launching service needs Herdr).
   - `install` on a consumer that is already installed with the same input changes nothing, unless the service does
     not run as installed. `enable --now` starts a unit that is not running and leaves one that runs alone, so an
     active unit that runs another build is restarted (`systemctl --user restart`).
   - `install` on a consumer that is already installed with the same input changes nothing. With different input
     (another port, Herdr command, launch file or dist) it refuses and points to `update` or `remove`. Before it
     writes anything it refuses a port or database that another `mandem-*.service` unit names, and a port that
     cannot be bound now.
   - Boot without a login needs `loginctl enable-linger`. `install` and `status` read `Linger=` and print the
     command if it is `no`; they do not change it.
   - `update --from DIR`, in this order, each step printed in the plan:
     1. Refuse while a launch is `starting`, unless `--force` (rule 8). Asked again just before `current` moves.
     2. Take an SQLite backup with `VACUUM INTO`, which is safe while the service runs, to
        `$XDG_STATE_HOME/mandem/consumers/NAME/backups/coordination-<UTC time>-<old version>.sqlite`, and
        record a digest of the database's schema (`sqlite_master`). The `DATABASE.owner` file is never copied.
     3. Validate the launch file again with the service's own loader. `update --launch-config FILE` replaces the
        installed copy; without it the installed copy is validated and kept.
     4. Install the new version beside the old, move `current` to it (replacing the link in one rename), and
        restart the unit.
     5. Wait up to 30 seconds for the service to answer `/health` with its database working. The service is
        ready when `/health` answers with HTTP 200 or 503 and a body without an `error` field (an `error` means
        its SQLite is unavailable). A Herdr that is away is not a reason to roll
        back: the update then succeeds and warns that Herdr is away. Waiting for `ok: true` would put a
        good version back whenever Herdr was down.
     6. If the service does not become ready, put the previous version back by itself: move `current` back,
        restart, wait for health again, exit non-zero and say what happened. The message always names the
        backup and prints the exact commands to restore it by hand (stop the unit, copy the backup over the
        database, delete the `-wal` and `-shm` files beside it, start the unit). It says whether the
        database schema changed while the new version ran, by comparing the digest: if it did, the older
        version may not read the database and the restore is needed; if not, the older version is running
        on a database it can read, and the restore is only for undoing data changes. Restoring a backup
        loses what was written after it, and the message says so. If the old version does not come back
        either, it says that too and leaves the unit stopped.
   - **Folders and links.** The plan names every folder it creates, parents included, each with its mode. A
     folder that exists is never changed (a symbolic link to a folder counts as a folder); a private folder
     (state, backups, config) that exists with a looser mode is reported in the plan and left as it is.
     "Is this a link?" and "what is at this path?" are two questions with two functions.
   - **Waits end by the clock.** "Waits up to 30 seconds" is a deadline: it counts the time each health request
     takes, not only the sleeps.
   - `remove`: refuses while a launch is `starting` unless `--force`, then stops and disables the unit and
     deletes the unit file and the `current` link, and always runs `daemon-reload`, even when the unit file is
     already gone, so a reload that failed the first time is done the second. It keeps the database, backups, versions and config, and
     prints where they are. Deleting data is the operator's own `rm`, and #63 may add a command for it.
   - `status`: prints whether the unit is active, the version `current` names, the health answer (`ok`,
     `herdr` state and reason, pending and possibly delivered wakes, launch counts and `earliestRelease`), the `Linger=` value, and the
     journal command. It reads, writes nothing and works when the service is down.
   - The service manager sits behind one interface (write and remove the unit, reload, enable, disable,
     start, restart, stop, ask active, ask linger) with one systemd implementation and one test fake.
   - Not Linux: every `service` command stops with a clear message. See macOS below.
8. **Launches, profiles and the database lock in the installer (pull request 4b).** Part 3 gave a launching
   service a lock, profiles and start deadlines. The service already keeps them true across a restart
   (4a: a restart settles `starting` rows and keeps each stored deadline; `recover` and `release` fail while
   Herdr is away; `/health` counts launches). The installer must not break them:
   - *The lock.* A service takes `DATABASE.owner` when it has a launch configuration, so every service that
     starts agents must have one. `install` takes `--launch-config FILE`, validates it with the service's own
     loader, copies it to `$XDG_CONFIG_HOME/mandem/consumers/NAME/launch.json`, passes it with
     `--launch-config`, and prints each profile's name and kind. An unreadable or invalid file stops the
     install. `--no-launch` installs a service that never starts agents: `POST /launches` answers 503 and it
     takes no lock. `install` reads the other `mandem-*.service` units and refuses a port or database that
     one of them already names, comparing real paths. Systemd restarts are safe because the lock dies with the
     old process. `DATABASE.owner` is never copied by a backup and never deleted by any command here.
     The older pane launch (`POST /panes/launch`) is not covered by the lock; the README says so.
   - *Profiles.* The file is read when the service starts, so a bad profile fails the start and the journal
     says why. A change takes effect at the next restart. `update` validates the file before it restarts
     anything.
   - *The restart guard.* `update` and `remove` refuse while any launch is `starting`: the caller waiting on
     it would lose its answer, and the row would turn `uncertain`. The guard asks the running service
     (`GET /launches`). The guard passes only when the connection is refused (nothing runs) or the answer is
     readable and nothing is `starting`. A timeout, an error status or an unreadable answer refuses unless
     `--force`. It asks once at the start and again just before `current` moves, because the copies and the
     backup take time. They
     print the rows and, with `--force`, go on. They also print `uncertain` launches and when each can be
     released. A restart never shortens the wait before a release: the stored deadline stays.
9. **What #63 keeps, and what moved there.** Part 4 builds the generated unit, install from a built folder,
   update with a backup and an automatic return to the previous version, remove, and status. #63 keeps
   release binaries and hash verification of downloads, `mandem doctor` beyond the checks above, `hc` and
   other Herdr command sets, the consumer's version pin, and the clean-machine acceptance test. **Moved to
   #63 from the first plan for part 4:** a `rollback` command (the previous version is put back
   automatically when an update fails, and the old version folders stay for a hand rollback);
   `remove --delete-data`; the comparison of a backup with the launches and registrations made after it
   (the update's failure message names the backup and says that restoring loses what came after);
   listing confirmed launches whose pane is empty after a Herdr restart (`mandem launch recover SESSION`
   already says so for each); copying the launch file into a backup. Doctor's Herdr and linger checks are
   written as functions that `mandem service status` calls, so #63 can reuse them.

### macOS stays out of this part

macOS has launchd, not systemd. This part does not write a launchd property list, run `launchctl`,
choose a log location there, or handle login sessions. Everything that is not the service manager
(Herdr connection state, health, labels, pending wakes, backup, the version layout) is written
without systemd in it, and the service manager sits behind one small interface with one
implementation, so a launchd one is later work and not a rewrite. Until then, `mandem service` on
macOS prints that it is not supported, and `mandem serve` still runs by hand there.

### Tests (all against fakes and temporary directories; none starts a live service or touches Herdr)

- The fake Herdr gains a down mode that answers like the real one (`server_not_running` on standard
  output, exit 1; `status` exits 0 with `running:false`), a back-up switch, and `compatible:false`.
- Written first: health is `ok:false`, 503, with a reason while down, and `ok:true` after it returns, with
  no restart; the service starts and serves with Herdr down; a wake missed while down is retried once on
  reconnect and not again if it fails; a restart retries pending wakes; `--no-herdr` is `disabled` and ok;
  no `HERDR_*` variable is needed; a missing command and an incompatible version have their own reasons.
- Labels: two services with different names on one fake server launch `engineer` with `fresh: true` and
  neither closes the other's pane; an unnamed service ignores `mandem[x]:` labels and a named one ignores
  `mandem:` labels; the existing label tests pass unchanged for the unnamed service.
- Launching and the installer (4b), with the real service as a process and the fake `herdr` program from part 3:
  `update` refuses while a launch is `starting` and `--force` overrides; when the service does not answer
  the guard passes; the new process gets the lock after the old one is killed, and `install` refuses a
  second unit that names the same port or database, comparing real paths; `install` stops on an invalid
  launch file, prints profile names, and `--no-launch` takes no lock and answers 503 on `POST /launches`.
- Unit and installer (4b), with a fake service manager and a temporary home: the unit text has an absolute
  `ExecStart`, the consumer's port and database, the Herdr command as an absolute path, and `RestartSec=5`;
  a plan run writes nothing; `--apply` writes the files and calls the manager in the right order; a second
  `install` changes nothing; no Herdr command found stops the install; `update` takes the backup before it
  moves `current`, the backup holds the data and the `DATABASE.owner` file is not copied, a ready service
  keeps the new version, and a Herdr that is away still counts as ready; an update whose new version never
  answers puts `current` back, restarts the old version, exits non-zero, names the backup, prints the
  restore commands and says whether the schema changed; an update whose old version does not return either
  says so and leaves the unit stopped; `remove` keeps data, backups, versions and config and prints where;
  `status` works with the service down and prints the launch counts.
- Bun tests run the real server on a spare port with a fake `herdr` script on `PATH` whose behavior the
  test flips between down and up.

### For the coordinating session and the operator: the live installation

The builder installs nothing. After part 4 merges, these steps are for the coordinating session with
the operator. Do not stop or restart the real Herdr server to test reconnecting: that ends every agent.

1. Build the merged `main` (`bun run build`) and note the commit. Expect `dist/mandem` and
   `dist/mandem-server`. `dist/mandem-server --version` prints the version the folder will be named for.
2. Pick the second consumer's name and a free port that is not 8991. `ss -ltn` shows nothing on that port.
   Write the launch file for the consumer (profiles by name), or decide on `--no-launch`.
3. Run `mandem service install --consumer NAME --port N --from dist --launch-config FILE` (or `--no-launch`)
   with no `--apply`, and have the operator read the plan. Expect: the checks (version, launch profiles, the
   Herdr command as an absolute path, no other unit on the port or database, linger, journal), every folder,
   copy, write (with the whole unit text), link and `systemctl --user` command, and "Nothing was changed".
   Expect nothing written: `ls ~/.config/systemd/user` shows no `mandem-NAME.service`.
4. If the plan says linger is off, the operator runs `loginctl enable-linger "$USER"` once. Expect
   `loginctl show-user "$USER" -p Linger` to say `Linger=yes`. Mandem never changes it.
5. Run the same command with `--apply`. Expect each step as `done:` and "The service answers on port N".
   `systemctl --user is-active mandem-NAME` says `active`. Run it once more: expect "Nothing to change."
6. Run `mandem service status --consumer NAME` and `MANDEM_COORD_URL=http://127.0.0.1:N mandem health`.
   Expect `ok: true` and `herdr: connected`. `mandem health` on a service whose Herdr is away prints the
   answer with its reason and exits non-zero.
7. Prove the disconnected state without touching the real Herdr: install a second throwaway consumer with
   `--herdr-command` set to a script that prints `{"running":false}` for `status server --json`, on its own port,
   then `status` it. Expect `herdr: disconnected` and HTTP 503; remove it afterwards with its own name
   (`mandem service remove --consumer NAME2 --apply`).
8. Confirm the existing consumer is unchanged: its health on 8991 and its labels before and after.
9. Register one real session of the second consumer with its pane, post a message to it, and expect the
   agent to be prompted and the message to stay until acknowledged.
10. Have the operator log out and in, or reboot at a convenient time. Expect the unit `active` and `status`
    showing `ok true` without anyone starting anything.
11. Before every update run `mandem service status --consumer NAME` and `mandem launches`: expect no
    `starting` row; if there is one, wait, or have the operator decide on `--force`.
12. Rehearse an update: build again, run `service update --consumer NAME --from dist` (plan), read it, then
    `--apply`. Expect a backup file in `$XDG_STATE_HOME/mandem/consumers/NAME/backups/`, a new folder in
    `versions/`, `current` moved, and "now runs"; `status` then shows the running build equal to the linked one.
    Then rehearse the failure: update from a scratch `dist`
    folder whose `mandem-server --version` works and whose `serve` exits at once. Expect the old version back,
    a non-zero exit, and the message naming the backup and the restore commands. Never run the restore
    commands unless the operator decides to. Then rehearse an interrupted update on the scratch consumer only:
    start the update and close the terminal (or press Ctrl-C) after "move link" is printed; `status` must say
    UPDATE NOT FINISHED; run `update` again and expect the update to be settled (finished, or undone), never
    "Nothing to update".
13. Rehearse a launch on a pane the coordinating session creates for the purpose, in a scratch worktree,
    never on a pane that holds a working agent: `mandem launch` with a harmless profile. Expect `confirmed`,
    the agent named like the session, and `mandem launches` showing the row. Then close the pane and run
    `mandem launch release`; expect it to be refused until the deadline has passed, then to succeed.
14. Hand the consumer its URL and name: `MANDEM_COORD_URL`, and `mandem[NAME]:` for labels.

- [x] 4a: #77, then the fake Herdr down and up, then the failing tests for rules 1 to 4.
- [x] 4a: rules 1 to 4: no environment, connection state and probe, pending wakes, honest health.
- [x] 4a: failing tests for rules 5 and 6, then the consumer name, port, database and label owner.
- [x] 4b: rule 7: the unit generator, the version layout, the fake systemctl, then `install`, `update` with the
  backup and the automatic return, `remove` and `status`.
- [x] 4b: rule 8: the launch file at install, the other-unit check, the restart guard, the README, the live steps.
- [x] 4b: the leftovers of #79 (small wake and refusal edges).
- [x] 4a: README and plan update for the service.
- [x] 4b plan: the smaller version written, and the note on #63 with what moved there.

## Surprises and decisions log

- 2026-12-23: the existing wake reads a registered pane ID without checking that it is live, and the
  existing activity read drops every agent outside the service's workspace. Part 2 repairs both.

- 2026-12-24: the review of #78 (four must-fix) changed four rules. A label has an owner, and a service skips
  agents in panes that another consumer owns (rule 6). An open launch row on a pane vouches only for an agent
  with the launch's session name (rule 8, #77). Only the probe changes the connection state, and the probe also
  lists agents; a prompt that timed out is never sent again by itself (rule 2). Kept wakes are one row per
  session, and `wakeRoute` decides who is woken (rule 3). Also fixed: stream claims while Herdr is unreadable,
  shutdown between wakes, a failing database write while keeping a wake, `mandem health` showing the reason, an
  empty `--port`, and the label in the shared-label message. The Herdr pane-ID statement is now "observed, not promised".

- 2026-12-24: round 2 of the #78 review found that skipping foreign agents (right for wakes, stalls and kills) also
  made launch, recover and release read a live agent in a foreign-labelled pane as "no agent". One list had served
  two questions, so the plan now names them and the code has `agentInPane` and `agentNamed` for "could an agent be
  running here?" (rule 6). Also: the probe lists panes too and a wake that failed as unavailable is retried once by
  the next good probe; a live wake clears its row; a retry removes only the row it read (rule 3).

- 2026-12-24: the local reporter found two flaky tests from #78 while 4b was built. One was a real race: the probe
  that a failed live wake asks for can finish before the dispatcher knows the wake failed, so the "retry at the next
  good probe" waited for the periodic probe. The dispatcher now asks for a probe after it sets the flag. The other
  was a test that sampled health once while a freshly written script could fail one exec; it now waits.

- 2026-12-24: the review of #82 found that the installer decided "already runs" from the `current` link, which
  moves before the restart. The cause was one: no record of the state an update was replacing, and no way to ask the
  service which binary runs. Fixed by `/health` `build` (the hash of the running executable) and `update.json`
  (rule 7). The other findings (folder named from one binary, database path worked out twice, guard that passed on a
  timeout, `lstat` used for two questions, unlisted parent folders, a wait counted in sleeps, a reload skipped on
  rerun, a kept wake that could prompt again) are fixed in the same pull request, each with a test. The kill tests
  run the real compiled binaries with a fake `systemctl` that starts them, and kill `update` at each step.

## Current result

All four parts of #64 are merged: part 1 (#65, #72), part 2 (#73), part 3 (#76), part 4a (#78) and part 4b (#82,
at 1258bb0). The live installation (the steps above) is with the coordinating session and the operator. The
remaining edges of the installer's update, found by the review of #82, are fixed in the pull request for #83
(rule 7: the record's phase, owner and launch file hash, one reader, the record beside the database, a restart of an
active unit on install, and numeric message ids in the wake dispatcher).

Next step: none for #64's builder part. Follow-ups are their own issues: #70 (the `independent-review` required
check) and #81 (typed review findings).
