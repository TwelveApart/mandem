# Coordination

This module ports Strategy Builder Pro's topic message bus, session registry and TTL
merge lock into Mandem. SQLite stores require Bun 1.3.14 and no database server.
The initial ports and their 27 tests come from its `scripts/agents/coord-service/`
at commit `3b50cb6bf1ff3ac1fba4c19b284efa39876cd3dc`;
Strategy Builder Pro retains its unchanged copy until consumers migrate.

Application ports preserve the existing method and message shapes. Infrastructure
provides SQLite persistence. The API composes adapters for the CLI and local service.

Delivery and operational readiness are tracked in
[issue #51's living plan](../../../docs/coordination-plan-51.md).

## Run

Build with `bun run build`. Run `./dist/mandem serve` in a persistent terminal.
The service binds only to `127.0.0.1:8991`. It stores data in
`$XDG_STATE_HOME/mandem/coordination.sqlite`, defaulting to
`~/.local/state/mandem/coordination.sqlite`. Override with `--db PATH` or
`MANDEM_COORD_DB`. Override the listener with `--port`; clients use `MANDEM_COORD_URL`
or `COORD_SERVICE_PORT`. All clients for one consumer must use the same service.
A second consumer runs its own service: `mandem serve --consumer NAME --port PORT` (`NAME` is a lowercase
letter, then up to 31 lowercase letters, digits or hyphens). A named service has no default port, so
`--port` is required, and port 8991 is refused because it belongs to the existing consumer. Its database
is `$XDG_STATE_HOME/mandem/consumers/NAME/coordination.sqlite` unless `--db` says otherwise, and its pane
labels are `mandem[NAME]:SESSION`. A service without a name is the existing consumer's, unchanged: port
8991 (or `COORD_SERVICE_PORT`), its own database and `mandem:SESSION` labels. At most one service on a
Herdr server should be unnamed. Naming an existing service is: stop it, relabel its panes `mandem[NAME]:SESSION` with `herdr pane rename`,
then start it with `--consumer NAME` and `--db` set to the old database. Started with a name and no `--db`, it
begins with an empty database, and its sessions, messages and launches stay in the old one. Until the panes are
relabelled they are another consumer's: the service neither wakes nor closes their agents, but a launch, `launch
recover` and `launch release` still treat a live agent in them as running.
Stop with SIGINT/SIGTERM; restart with the same database path. Back up the SQLite
database while stopped, including any remaining `-wal` file.

```sh
./dist/mandem session register --session engineer --role engineer
./dist/mandem msg send --topic session:engineer --sender orchestrator --type handoff --subject '#51' --data '{"body":"Implement coordination"}'
./dist/mandem msg inbox --topic session:engineer
./dist/mandem msg ack --id 1 --session engineer
./dist/mandem msg send --topic session:orchestrator --sender engineer --type reply --subject '#51' --data '{"body":"Coordination works"}'
./dist/mandem msg inbox --topic session:orchestrator
```

Use the actual returned message ID for acknowledgements. `--since ID` reads messages
strictly after that ID. Acknowledgements are per logical session; reading a topic
returns acknowledged messages too. Messages and receipts survive service restart.
The initial slice retains messages indefinitely; the owner must monitor disk space.

## Installing the service

`mandem service install|update|remove|status --consumer NAME` installs one consumer's service as a systemd
user unit, from a build you made with `bun run build`. It runs only on Linux. Every command except `status`
first prints a plan and changes nothing until you run it again with `--apply`. The plan lists the checks, every
folder, copy (with its SHA-256), file written (the whole unit text), link that moves, and `systemctl --user`
command; the same code prints a step and runs it. A step already in place is marked so, and a second `install`
says "Nothing to change". The only thing run before `--apply` is `DIST/mandem-server --version`.

```sh
mandem service install --consumer alpha --from dist --port 8201 --launch-config launch.json   # plan
mandem service install --consumer alpha --from dist --port 8201 --launch-config launch.json --apply
mandem service status --consumer alpha
mandem service update --consumer alpha --from dist --apply
mandem service remove --consumer alpha --apply
```

- **Layout.** Versions are shared: `$XDG_DATA_HOME/mandem/versions/<version>-<hash>/` holds `mandem`,
  `mandem-server` and `SHA256SUMS`, where `<hash>` starts the SHA-256 of the `SHA256SUMS` text, which names both
  binaries (a build where only `mandem` changed gets its own folder). Each consumer has its
  own link `$XDG_DATA_HOME/mandem/consumers/NAME/current`, and the unit runs through it. The unit is
  `$XDG_CONFIG_HOME/systemd/user/mandem-NAME.service`, with `Restart=on-failure`, `RestartSec=5` (longer than the
  one-second retry for the database lock), `UMask=0077`, and logs in the journal: `journalctl --user -u
  mandem-NAME.service`. The database is `$XDG_STATE_HOME/mandem/consumers/NAME/coordination.sqlite`, and the unit names it with
  `--db` and an absolute path, so the installer and the service cannot work it out differently. An empty `XDG_*`
  value counts as unset.
- **Launching or not.** `install` needs `--launch-config FILE` (validated with the service's own loader, copied to
  `$XDG_CONFIG_HOME/mandem/consumers/NAME/launch.json`, its profiles printed; the service then takes the database
  lock) or `--no-launch` (the service never starts agents and takes no lock). The older pane launch
  (`POST /panes/launch`) is not covered by the lock. The Herdr command is `--herdr-command`, then
  `HERDR_BIN_PATH`, then `PATH`, written as an absolute path; `--no-herdr` writes `--no-herdr`.
- **What runs is what the service says runs.** `/health` reports `build`: the `version` and the `sha256` of the
  executable the process runs, the same value as `sha256sum` of the installed `mandem-server`. `install`,
  `update` and `status` compare that with the build they expect and never trust the `current` link alone:
  "already runs" and "Nothing to change" need a match and good health. `status` prints the linked and the running
  build side by side, and says NOT the linked version when they differ.
- **Refusals before anything is written.** A port or database that another `mandem-*.service` unit names
  (real paths compared), port 8991, a port in use now, a different input from what is installed (use `update` or
  `remove`), and a `dist` folder whose version folder holds other content.
- **Linger and the journal.** Without `loginctl enable-linger` the service stops at logout and does not start at
  boot. `install` and `status` print the command; they never change it. `install` also warns when the journal is
  not persistent.
- **Update.** In order: refuse while a launch is `starting` (the caller waiting on it would lose its answer; the
  guard passes only when nothing listens, or the launch list is readable and nothing is starting; a timeout or an
  error refuses; `--force` goes on); write `update.json` in the consumer's state folder (the previous and the new
  link target and build, the old launch file text, the backup path, the database schema digest); install the new
  version beside the old; take a backup with `VACUUM INTO` (safe while the service runs; `DATABASE.owner` is never
  copied) to `backups/coordination-<UTC time>-<old version>.sqlite`; ask the guard again; with `--launch-config FILE`,
  replace the installed launch file; move `current` in one rename; restart; wait up to 30 seconds (`--wait-seconds N`,
  by the clock) for `/health` to answer with its database working **as the new build**. HTTP 200, or 503 because Herdr
  is away, counts as ready, and the update says Herdr is away. When it is ready the record is deleted. If it is not,
  the previous version is put back by itself (link, launch file, restart, wait for the previous build), the record
  is deleted, the command exits non-zero, and the message names the backup, says whether the database schema changed
  while the new version ran (then the previous version may not read it), and prints the commands to restore the
  backup by hand: stop the unit, copy the backup over the database, delete the `-wal` and `-shm` files, start the
  unit. Restoring loses what was written after the backup. If the previous version does not come back either, the
  unit is left stopped and the record stays.
- **An update that was interrupted** (a closed terminal, a power cut, Ctrl-C) leaves `update.json`, beside the
  database the unit names (the backups are there too). It holds the previous and the new build, the old launch
  file, the backup, the phase (`started`, then `restarted`), and the process that runs the update. `status` says
  UPDATE NOT FINISHED, or UPDATE RUNNING while that process still lives; `update`, `install` and `remove` refuse
  while it lives. Running `mandem service update --consumer NAME` again (no `--from` needed) settles an unfinished
  update first, printing a plan like any other: when the new build is linked, runs and answers, with the new launch
  file in place (and, for an update that only changed the launch file, the restart done), it deletes the record and
  says the update finished; otherwise it puts the previous version back, as above, exits non-zero, and says to run
  the update again to retry. A build given with `--from` that is not that update's build is not installed by
  settling, and the command says so and exits non-zero. If the previous folder is gone and the new version does not
  run, it says so first; the way out that keeps the database is `remove --force`, then `install` with a good build.
  A record with no unit and no link is deleted by `remove`, without `--force`. With a unit or a link, `install` refuses
  and `remove` refuses unless `--force`, which also deletes the record.
- **Install on a running unit.** `enable --now` leaves a unit that already runs alone, so `install` restarts an active
  unit that does not run the build it installs.
- **Folders.** The plan lists every folder it creates, parents included. A folder that exists is never changed (a
  link to a folder counts as a folder); a private folder that exists with a looser mode is reported in the plan and
  left as it is, and the plan says which `chmod` to run.
- **Remove** stops and disables the unit and deletes the unit file and the `current` link. It keeps the database,
  `DATABASE.owner`, backups, installed versions and configuration, and says where they are; deleting them is your
  own `rm`. Rolling back by command, deleting data by command, and comparing a backup with what was written after it
  are left to #63. A restart of a launching service never shortens the wait before a release: each launch keeps its
  stored deadline.

## Herdr

The service needs no pane and no `HERDR_*` variable. Herdr is on unless `--no-herdr` says otherwise. The
`herdr` command is `--herdr-command PATH`, then `HERDR_BIN_PATH`, then `herdr` on the `PATH`; a unit's `PATH`
does not hold it, so a service names it by absolute path. The socket is `--herdr-socket PATH`, or Herdr's own
default. Run inside a pane, the pane's `HERDR_PANE_ID` is still the parent that the older pane launch splits.

**Connection and health.** The service never exits for want of Herdr. It keeps a state, `connected` or
`disconnected`, and only a probe sets it: every 5 seconds the service runs `herdr status server --json` and then
lists the agents and the panes, because every wake needs both and a Herdr whose status answers while a listing
hangs cannot be used. A call that fails
as unavailable (no server, command missing, timeout) asks for a probe at once but does not change the state, and
a call that works changes nothing, so a slow Herdr cannot make the state flap. Each change and each new reason is
written to the journal. A Herdr that returns is picked up with no restart. `GET /health` reports `herdr` as
`connected`, `disconnected` or `disabled` (`--no-herdr`), with `herdrSince`, `herdrReason` (no server running,
command not found, timeout, not compatible, listing failed), `pendingWakes` (sessions waiting),
`oldestPendingWake` and `possiblyDeliveredWakes`. When Herdr is expected and disconnected, `ok` is `false` and
the answer is HTTP 503, so `mandem health` exits non-zero, and it prints the answer's body, reason included. This
changes the existing consumer too: a service started without `--no-herdr` now answers 503 when Herdr is missing,
where it used to answer `ok: true`. A service that must run without Herdr says `--no-herdr`. For the same reason
`isCoordServiceHealthy` is `false` while Herdr is away, although the service runs: a caller must not use it to decide
whether to start another service. A service with a launch configuration adds `launches`
(`starting`, `uncertain`, and `earliestRelease`, the first time an uncertain launch can be released); an
uncertain launch needs a person but is not a fault, so it does not change `ok`. While Herdr is away, `launch
recover` and `launch release` fail with HTTP 503 and say so: an unreachable Herdr is never read as an empty pane.
Stream checks do not read an unreachable Herdr either: one line in `diagnostics` says so, and there is no
stall, no per-session "missing" line and no missing-claim entry.

**Wakes missed while Herdr is away are kept, one row per session.** A wake that fails is stored in the database
(`session_wakes`) and shown in `/health`. A prompt only says to read the inbox, so a session has one row however
many messages wait, and the rows are as few as the sessions. When a probe finds Herdr `connected`, and when the
service starts, each row is tried once, oldest first, with one prompt per session. The same rule decides who is
woken as for a live message, so a session that was never registered but owns a pane is woken too. A prompt that
goes out for a live message also clears the session's row, and a row whose messages were all acknowledged is not
counted in `pendingWakes`. A wake that failed as unavailable while Herdr stayed healthy (one slow listing) is
tried once more by the next good probe; a stale pane or a failed retry waits for the next reconnect. A row is
dropped, without a prompt, when every message in it has been acknowledged, or when the rule says nobody is to be
woken. One that fails again stays for the next reconnect, and nothing loops. A pending wake has no time limit and no
timer: it waits until the next reconnect or restart, and a wake that failed while Herdr was connected (a stale
pane, a missing agent) waits for the same. A prompt that **timed out may have arrived**, so it is never sent
again by itself: it is written to the journal, counted in `possiblyDeliveredWakes` until the service restarts, and
removed from the rows. The message itself stays in the inbox in every case. A database that ran an earlier build of this branch, which was never merged, may hold kept wakes in a table `pending_wakes`; nothing reads it, and those messages stay in their inboxes. When the service stops, a retry ends
between sessions, and a database write that fails while recording a wake is written to the journal and nothing more.

**Labels.** Every Mandem label has an owner: `mandem:SESSION` belongs to the unnamed consumer and
`mandem[NAME]:SESSION` to the consumer NAME, and one function reads both. A pane owned by another consumer is
foreign to a service. Two questions are kept apart. *May this service act on an agent?* Not on one in a foreign
pane: wakes, name matching, stall checks and kills skip it, so two services on one server never prompt, count or
close each other's agents. *Could an agent be running here?* Yes, whoever owns the pane: a launch refuses a
foreign pane, and a launch's name and registered-session checks, `launch recover` and `launch release` count
every live agent on the server, never read a foreign-labelled pane as empty, and say to relabel the pane in
Herdr or end the agent. A label left by a consumer that no longer runs locks nobody out: a person can relabel or
close the pane in Herdr. `mandem launch` does not label its pane, so an agent it started has no owner until a
person labels the pane, and the protection between consumers holds only for labelled panes. Agent
names are unique on a Herdr server: two consumers must not give two agents one session name, so a consumer
prefixes its names, and a launch refuses a name that a live agent has, wherever that agent is.

The adapter lists panes and agents on the whole Herdr server, so sessions in any workspace
are found, observed and woken. It needs no workspace. Only launching a pane needs a parent
pane, which is the service's own pane when it runs in one. A launch splits without changing
focus and labels the new pane `mandem:SESSION` (`mandem[NAME]:SESSION` for a named service). Mandem owns a pane
only when its label starts with the service's own prefix, in any workspace, and rediscovers those labels after restart. The
existing `window` request field remains accepted for compatibility; a launched pane stays
in the parent pane's workspace and tab. `fresh: true` replaces an existing owned pane. Only
owned labels can be killed. Two owned panes with one label are ambiguous: launching or killing
that label fails, and so does a wake or stall check for a session of that name that registered
no pane. A session that registered a pane is judged by its pane, and its agent is named after
the pane's label even when another pane shares it.

A message on `session:SESSION` is delivered by one rule with four cases. A session registered
with `--pane HERDR_PANE_ID` wakes the agent in that pane, whatever its name; the registration
is trusted, so a different agent started in that pane is prompted too, and stream checks report
it as an identity mismatch. A session registered without a pane wakes the one live agent whose
name equals the session ID. A session that is not registered wakes the agent in its owned
`mandem:SESSION` pane. An unregistered name that only a live agent happens to carry wakes
nobody. A closed pane's ID was not seen to be reused (observed in Herdr 0.9.0, not promised, and a Herdr restart was not tested), so a stale registration normally fails; Mandem does not rely on it, because a wake trusts the registered pane. Two matches
(including two owned panes with the session's label), or an owned pane whose agent exited,
fail the wake. So does a `stream.need` for a registered session that finds nobody; for a name
that is not registered and has no owned pane, nothing is woken and nothing is reported. A failed wake names the session in
`/health`, counts in `wakeFailures` and leaves the message in the inbox. An ordinary message to
a registered session with no pane and no live agent is not a failure: such a session reads its
inbox by polling. The agent kind (Claude or Codex) does not matter. A pane or agent record
that cannot be read, or a blank `mandem:` label, is skipped and reported as `lastHerdrProblem`
with the time it was last seen in `lastHerdrProblemAt`, and does not affect other sessions.
It is logged when it changes, not on every listing, and it does not clear. A label shared by
two panes is ambiguous only for that label. Other topics are available through polling and
SSE. No pane is required for durable delivery. The adapter runs the supplied shell command; Mandem does not select or call a model provider. Adapter tests use a fake Herdr.

## Launching agents

`mandem launch` starts one agent in an existing Herdr pane and never starts it twice. The consumer
supplies the rules in a configuration file, `mandem serve --launch-config PATH`. Mandem has no
defaults for them, and without the file `POST /launches` answers 503. A service with a launch
configuration owns its database: it takes an exclusive lock on `DATABASE.owner` before it opens the
database, settles anything or binds a port, so a second launching service on the same database, on any
port, exits before it changes anything, after a retry of about a second, so two services that claim at
the same instant yield one winner. The operating system frees the lock if the process dies. The lock is
taken on the database's real path, so a symlink to the database is the same database. Never delete the
`DATABASE.owner` file while a service runs: a second service could then claim the database.

**Every service that starts agents must have a launch configuration.** The configuration is what takes the
lock, so a service without one cannot start agents with `mandem launch` (`POST /launches` answers 503), and
nobody can start a launching service without the lock. Do not start agents for a database through any other
path. The older pane launch (`POST /panes/launch`) runs a command in a pane without a launch row, so the lock and
the rules below do not cover it.

The file holds named profiles. A request picks one by name and never carries a command, so one
service can start Claude and Codex builders and keeps one set of reservations.

    {"version": 1, "profiles": {
      "codex-builder": {"kind": "codex", "args": ["-c", "model_instructions_file={briefFile}", "--cd", "{worktree}"],
                        "trustCheck": ["/abs/path/to/check-trust", "{worktree}"], "timeoutMs": 60000, "startMarginMs": 30000},
      "claude-builder": {"kind": "claude", "args": ["--model", "MODEL"]}}}

`kind` is a Herdr agent kind such as `codex` or `claude`. `args` follow `--` in `herdr agent start`.
Only `{session}`, `{pane}`, `{worktree}` and `{briefFile}` are replaced; any other brace is literal, so
inline JSON settings work. The brief is passed by file, never as positional prompt text. `trustCheck`
is an optional program with an absolute path. It runs in the worktree and must exit 0; its standard
error is the reason a launch is refused. It is killed with SIGKILL after `trustTimeoutMs` (30 seconds
unless set), and a timeout is a refusal. `timeoutMs` (1000 to 300000) is how long Herdr waits for the
agent to be ready, and `startMarginMs` is extra time after it during which a start may still produce an
agent. The worktree and the brief file must be absolute, the worktree a directory and the brief a
non-empty file.

    mandem launch --session builder-a --stream issue:64 --profile codex-builder --pane w4:p1 \
      --worktree /abs/work --brief-file /abs/work/brief.md --role engineer [--data JSON]
    mandem launch recover --session builder-a
    mandem launch release --session builder-a --confirm-no-agent yes
    mandem launches

**What the consumer does.** The consumer creates the workspace, the pane and the worktree before it
launches, and opens the pane in the worktree: Mandem refuses a pane whose folder is not the worktree
the request names. Mandem creates and removes none of them. After a refusal nothing changed in Mandem,
so the consumer can fix the cause and ask again, or remove what it made. While a launch is
`uncertain` it must not remove them. Mandem sends no brief and no first prompt. A Codex agent given
only an instructions file will wait for input, so the consumer puts the first prompt in the profile's
`args` or sends it with `herdr agent prompt` once the launch is `confirmed`.

A launch is one SQLite row in one of four states. A launch belongs to a stream, and the stream is its
task: the request names the stream, Mandem registers the session on it, and registration data that carries
a stream of its own is refused. The stream is trimmed and checked by the stream rules that registration
has. The database allows one open launch per stream, per session, per pane and per worktree.
`mandem launch` is for agents that work on a stream; an agent with no stream is not launched through it.
A stream has one spelling per consumer: `issue:64` and the issue's full URL count as two streams, and Mandem
cannot tell that they name one task, so the consumer must always use the same one.
Each step has one rule:

1. **Refuse first.** Everything that can refuse runs before any row exists, and a refusal leaves no
   row and no registration: the session name (a Herdr agent name: a lowercase letter, then up to 31
   lowercase letters, digits, `_` or `-`), the registration data (the same check as `session
   register`), the profile, the worktree and brief, the trust check, the pane's folder, a pane label
   of another session (`mandem:other` would give its agent that name), an open launch that holds the
   stream, session, pane or worktree, a live agent that has the name or sits in the pane, and the
   registry: when any registered session, the requested one or any other on the same stream, has a live
   agent (found by its registered pane, or by its name when it has none), the launch is refused, however
   that session was started. A launch is also refused while Herdr's listing holds a record that cannot be
   read, because that record could be the agent that decides the answer; fix the record and ask again.
2. **Reserve, start.** The row is written as `starting` with a deadline: now, plus the profile's
   timeout, plus the margin. Then `herdr agent start` runs once.
3. **Confirm.** Only when Herdr reports success and the agent in the pane is the one that was started:
   of the recorded kind, named like the session or unnamed, and not blocked. Mandem then names it,
   registers the session with `herdrPaneId`, the stream and the `--data` you gave (a stream starts a
   new assignment), and marks the row `confirmed`. Registration happens only here.
4. **Uncertain.** A timeout, an error, an unreadable answer, a registration failure, a blocked or
   different agent, or a restart in the middle moves the row to `uncertain` (HTTP 409 with the row).
   Nothing retries it. Every later launch for that session, stream, pane or worktree is refused with the row's
   state, so a blind retry cannot start a second agent.
5. **Recover or release.** `recover` reads the pane, not the name, because a timed-out start can lose
   the name. An agent in the pane with no name or the session's name, of the recorded kind and ready,
   is adopted: it is named, registered and confirmed, and nothing is started. A blocked agent is
   waiting at a question that a person must answer in its pane; Mandem never answers it. A different
   kind or name, or an empty pane, leaves the row `uncertain` and says why. An empty pane proves
   nothing before the row's deadline, because the `herdr` command can outlive the service: until it
   passes, `release` is refused and `recover` says when it can be released. If the clock was wrong at the
   reservation, the first `recover` or `release` that sees a reservation time in the future restarts the
   deadline from now and stores it. `release` then frees the session, stream, pane and worktree after you have checked that no agent runs there. It refuses while an agent
   runs in the pane or a live agent has the session's name in any pane, and it needs
   `--confirm-no-agent yes`. A confirmed launch can be released the same way once its agent is gone;
   `recover` on one whose pane is empty says so. A finished agent stays in its pane (as `done`), so the
   way out of every message is the same: end the agent in that pane (quit it or close the pane), then
   release the launch. Releasing clears the session's registered pane when that is the launch's pane, so a
   pane ID that Herdr might reuse never points the old session at another agent. A launch's open row on a
   pane vouches only for an agent that has the launch's session name; any other agent there counts as live for
   the stream of a registration that names that pane.

## Operation and verification

The RoughPatch orchestrator owns startup, maintenance and eventual retirement. During
each orchestration cycle, run `./dist/mandem health`, inspect inbox activity and free
disk space, and compare `wakeFailures` with the preceding cycle. HTTP or CLI failures,
an increased wake-failure count, or missing expected inbox activity require an error
report through `herdr agent prompt roughpatch-communicator "<observed failure>"`.
The owner decides whether to retry delivery or restart the service. A failed wake
keeps the message in SQLite; poll and acknowledge it after resolving the failure.

`bun run test:coordination` runs ported behavior tests, fake-Herdr tests, SQLite tests
and the separate-process CLI journey, including restart and failed delivery checks.
SQLite and socket tests run under Bun, while the existing tests run under Vitest.
No provider or database server is used. No hosted CI is used; repository quality
checks are manual and self-hosted. No self-hosted workflow is dispatched by this work.

Public HTTP routes retain the source shapes: `/messages`, `/messages/:id/ack`,
`/messages/stream`, `/topics`, `/sessions/register`, `/sessions`, `/merge-lock`,
`/merge-lock/acquire`, `/merge-lock/release`, `/panes`, `/panes/launch`, `/panes/kill`
and `/health`. The root module exports the existing messaging, session and lock
client functions. GitHub queue and atomic-ID routes are deferred.


## Stream stops and owner routing

Issue #55 adds typed stops and deterministic stream checks. Register one unique
`communicator` and `orchestrator` role with their existing Herdr pane IDs. Register
engineers with the live Herdr agent name as their session ID (or the owned
`mandem:SESSION` label), `--stream` and the accountable `--owner-role` (default `orchestrator`).
Every registration with a stream starts a new assignment. Continue using one shared
service URL and database. Example commands use fixture identities:

```sh
mandem session register --session comm --role communicator --pane w1:p2
mandem session register --session orch --role orchestrator --pane w1:p3
mandem session register --session engineer --role engineer --pane w1:p4 --stream issue:55 --owner-role orchestrator
mandem stream claim --stream issue:55 --session engineer
mandem session stop --id engineer-55-approval --session engineer --kind decision-needed --waiting-on user --need 'Approve the dependency'
mandem streams --idle-minutes 3
mandem msg inbox --topic session:comm
mandem msg ack --id RETURNED_MESSAGE_ID --session comm
mandem stream release --stream issue:55
```

A stop uses `done`, `blocked` or `decision-needed`. Use `done` with no need or
waiting owner. Other kinds require a single-line need and `--waiting-on`:
`user` routes to the unique communicator role, `coordinator` to orchestrator,
`session:NAME` to that registered session, and `external` to the stream's owner role.
Mandem never prompts the user directly. Stop IDs are globally unique caller keys;
repeat the same ID/content to recover an uncertain response, and use a new ID for
a later stop. A true retry returns the original record even after work resumes;
it does not renew the old marker. Conflicting reuse fails. Two simultaneous needs require two records.

`mandem streams` returns JSON and performs a check and once-only routing. Its
`stalled` array reports idle/done sessions without a current stop past the threshold;
`needs` lists stops pending their routed owner's acknowledgement; `claims` reports
staffing mismatches, including another named agent occupying the bound pane; `diagnostics` exposes missing/ambiguous owners, unavailable
Herdr and unrecognized/missing activity. One working agent hides no other stream.
The first observed idle/done state starts the timer; SQLite retains it across restart.
A recorded stop marks an episode boundary. Any subsequent working observation,
including the first observation, resets the timer and invalidates earlier markers. A new assignment also invalidates old markers. Open needs
remain until their original routed owner acknowledges, even if the engineer resumes.
A stalled finding remains visible until a typed stop or resumed work explains it.
Reading is not acknowledgement, and another session's ack does not clear the need.

The consumer must run the command at least once a minute, log the report, and report
command failures or diagnostics to the communicator immediately. Stop recording alone
persists the need; the next check routes it. The check does not create a timer process.
Mailbox insertion and the deduplication key share one SQLite transaction, so concurrent
polls/restarts do not duplicate owner messages. Only the first insert attempts the
existing advisory Herdr wake; failures retain the mailbox message and increment health
wake diagnostics. The operator checks outstanding needs and decides recovery; Mandem
never retries a prompt blindly. A crash after commit can precede the advisory wake;
the durable pending need remains in subsequent reports for recovery.

The communicator owns stream policy, role registration and watchdog diagnostics.
This runtime is partial until the separate RoughPatch watchdog/launch PR consumes it.
Do not switch live peers here. No hosted CI, provider calls or new database server
support this slice. All state shares the existing SQLite backup and disk monitoring.
Stop and delivery persistence uses version 1 with a required stored generation.
Readers parse the complete shape and fail visibly on unsupported versions or corrupt
records. Unknown Herdr states remain explicit values with their original state name.
Report findings distinguish `source: stop` from `source: idle` and `delivery: unresolved`
from `delivery: routed`; routed owner, message ID and acknowledgement always appear
together. Domain tests cover values and unions, application tests cover policy through
typed ports, SQLite contracts cover persistence, and five stream journeys cover wiring.

New HTTP commands: `POST /sessions/stop`, `/streams/check` and `/streams/claim`.

## Review dispatch

Issue #58 adds review decisions over consumer observations. Review effects are
**disabled by default**. This slice is partial until a separate RoughPatch PR
supplies and adopts its adapters. It does not change the running service or launch
a provider. The communicator owns template selection, adoption and recovery.

An operator can pass `serve --review-config /persistent/review-consumer.json` to
both server binaries. The trusted file is loaded at startup:

```json
{
  "version": 1,
  "templates": {
    "full": { "name": "independent-review", "revision": "v1" },
    "delta": { "name": "reconciliation-review", "revision": "v1" }
  },
  "command": ["bun", "/persistent/consumer/review-effects.ts"]
}
```

The command receives one JSON document on stdin, `{ "version": 1, "action": ... }`.
A `launch` action carries a task: immutable PR head/base, effective patch artifact
and SHA-256, template name/revision, and full or delta mode. A delta includes the
prior review result and a separate immutable reconciliation artifact. The consumer
must launch a fresh independent session and return JSON
`{ "session": "reviewer-name", "paneId": "w1:p2" }`; paneId is optional. Mandem
records that session with role `reviewer` atomically with the confirmed run. It
rejects author/reviewer equality and reuse of another task's registered session.
A reviewer can submit its result before the launcher returns: Mandem retains it
but waits for confirmation of the matching session before scheduling follow-up.

A `readiness` action carries the task, current target, CLEAN result and effect ID.
A `findings` action also carries the FIX-NOW findings and current author recipient.
Both commands return `{ "ok": true }` only after completing their action. Commands
must recheck live authorization, eligibility and exact current PR facts immediately
before effects, preserve consumer live/shadow policy, verify artifact bytes against
their digests and retain their own action receipts. The configured executable never
comes from an HTTP request. Output is bounded to 64 KiB; the command deadline is
90 seconds. Publication IDs bind the PR head, effective patch ID, target base
name/SHA and operation. Eligibility changes retain the same reservation and receipt
ID. A timeout, failed command or invalid response becomes a durable uncertainty
diagnostic, including after held/eligible observations or restart. Mandem never launches or publishes it again automatically.

Send versioned events with `mandem review event --data JSON` or
`POST /reviews/events`. Each document contains `version: 1`, `ref` (repository and
positive PR number), and one event:

- `observe` carries `observation`: the target fields above, authorSession,
  eligibility (`eligible` or `held` with reason), activeReviewHeads, mergeRef
  (`null` or SHA and parent SHAs), and delta (`null` or fromPatchId and artifact).
  The consumer computes the stable patch ID from `git diff BASE...HEAD` piped to
  `git patch-id --stable`; it retains the patch and supplies current GitHub facts.
- `result` carries runId, the recorded reviewer session, and result. A result has
  verdict `CLEAN` or `FIX-NOW`, an artifact reference and SHA-256, and findings only
  for FIX-NOW. Repeated identical results are safe; conflicting results fail.
- `adopt` imports an existing completed task, session and result before observation.
  Consumer observations must list externally running review heads to hold duplicate
  launches. Imported delta coverage requires its recorded baseline first.

A new head receives a fresh full review. Reopen/retarget with the same head reuses
coverage only for an equal effective stable patch ID. A different patch requires
one delta reviewer, after its baseline completes; it never triggers another full
review for that head. CLEAN waits until the observed GitHub merge ref names the
current base and head as parents. SQLite retains `waiting-for-merge-ref` across
restart. The consumer sends a later observation when that ref changes; Mandem
runs no polling or retry loop. FIX-NOW routes findings to the author session.

Inspect `mandem reviews`, optionally with `--repository OWNER/REPO --number N`, or
`GET /reviews`. The consumer must inspect results after every submitted event and
report diagnostics, stranded reservations, missing delta artifacts or unexpected
waiting states to the communicator immediately. A crash after reservation can
precede its effect; reservations intentionally remain pending. For uncertain launch,
inspect the actual reviewer and adopt its verified result. For uncertain readiness
or findings, inspect consumer receipts and report the result to the communicator;
this slice provides no automatic replay or reset command. Unreadable stored versions
fail visibly. Review state shares the existing SQLite backup and disk monitoring.

Pure policy tests cover head/patch coverage and merge-ref decisions; SQLite contracts
cover concurrent reservations and session registration; application and separate
CLI/command journeys cover waits, findings and uncertain outcomes. All fixtures run
locally with no provider calls. Slot filling, repair designation and board projection
remain later slices of #58.

## Slot refill

Issue #58's second handler uses recorded issue facts and registered owner
assignments, not a project-board read or model judgment. Effects remain disabled
unless the operator starts either binary with
`serve --slot-config /persistent/slot-consumer.json`. The trusted version-1 file
contains `repository`, `template` (`name` and `revision`) and a fixed `command`
argument array. The command uses the shared bounded JSON transport: one
`{version:1, action}` document on stdin, a 90-second deadline and at most 64 KiB
of stdout. Review dispatch reuses that same transport without changing its
protocol. Requests cannot choose executables, templates or models.

An `observe` action carries the configured lowercase repository and returns a
fresh snapshot with `repository`, UTC `observedAt`, `main`, `issues` and `owners`.
Mandem rejects future snapshots and snapshots older than five minutes. `main`
uses `{state:"green",head}`, `{state:"red",head,repairIssue}` or
`{state:"unknown"}`; exact main heads use 40 lowercase hex characters.
An issue ref contains lowercase `repository` and a positive `number`.

Each issue contains `ref`, `revision`, `state` (open/closed), `kind`
(product/platform), numeric `priority` (0–3), nonnegative finite `estimate`,
nonempty `outcome`, `scope` and `acceptance`, boolean `blocked`, `userDecision`
and `openPull`, and an `openDependencies` ref array. The consumer derives those
facts deterministically from issues, labels, PRs and dependencies. A complete
filed issue needs no separate approval marker. Stable `revision` identifies the
actual scheduling facts, including dependency closure; never use observation
time or a random ID. Mandem skips malformed issue rows with diagnostics while
retaining valid work. The generated task ID must fit the existing 512-character
stream-assignment limit; oversized issue revisions skip that row before launch.

Each owner contains `session`, `assignment`, `ref`, `kind`, `priority` and live
`state` (working/idle/blocked/done/unknown).
The consumer supplies all scoped owners; Mandem retains prior owners and its own
launches rather than treating omission as a free slot. Mandem checks every
session/assignment against the existing registry, then derives release from the
current generation's typed done/blocked stop and stop boundary. A consumer's
`released` property grants no release. A later working observation invalidates
that stop generation. Decision-needed records keep their stream. A blocked
record still keeps its existing need/acknowledgement route; refill never consumes
another owner's messages. Adopt existing engineers through normal session
registration and provide their actual assignment IDs in the consumer snapshot.

Mandem ranks startable issues by priority then repository/issue number, prefers
product work until two product streams run, and reserves at most four total and
two platform streams. Red main requires an active dedicated P0 owner for its exact
repair issue, or selects that startable P0 repair first. A reserved launch does
not count as live P0 staffing. A confirmed fresh launch counts until the next
observation; later observations require a current working owner. Omitted owners
retain capacity but lose live staffing evidence. Unknown main and unknown
owner identity hold starts. Over-capacity observations report a diagnostic; the
handler never kills or checkpoints a peer. Repair PR designation remains the
next separate #58 slice.

A `launch` action carries the immutable `task` with ID, issue facts, repository,
observation time and fixed template. The consumer must recheck current
startability, capacity/ownership, authorization and launch prerequisites before
using its canonical engineer launcher. It returns a fresh unique `{session}` and
optional `paneId`. Mandem commits confirmation and engineer session metadata
atomically, including the task ID as the stream assignment. Later refill
transitions do not re-register or revalidate historical launches against obsolete
assignments; current owner facts track normal session re-registration. The consumer must
not reuse another task's session. Repeated events and concurrent connections
share SQLite reservations; an uncertain launch never retries. The same issue
revision never launches twice. Changed dependency/issue facts can permit a new
revision, but active issue ownership still prevents duplicate work.

A `report` action carries a stable notice with `reason`, malformed-row
`diagnostics` and open user-decision refs. The consumer files or updates its
hygiene record and sends any genuine communicator escalation, then confirms
`{ok:true}`. Mandem retains once-only report reservations across restart,
including uncertain publication. It never runs an LLM to judge completeness,
choose a stream, rank work or interpret release.

After a typed done/blocked stop commits, the server schedules one fresh refill
check and returns the stop acknowledgement without waiting for external
commands. The server tracks that work through shutdown. Source failures retain
the stop and expose `slotFailures`/`lastSlotError` through `/health`. An issue or
dependency event may also call `POST /slots/check` or `mandem slot check`.
`GET /slots` / `mandem slots` inspect durable reservations and diagnostics even
with effects disabled. Mandem adds no polling timer. Explicit checks allow up to
11 minutes for the bounded observation/launch/report sequence; their HTTP request
disables idle timeout while those bounded commands finish.

The communicator owns deployment, consumer configuration, activation and the live
smoke check. After this Mandem PR merges, RoughPatch must supply its observation,
canonical launch and checked-report adapters in a separate PR. Tests use fake
consumers/commands and disable Herdr. No hosted CI, paid calls or live service
change belongs to this implementation. Keep #58 and RoughPatch #676 open until
consumer adoption and actual live verification.

Inspect `mandem slots`, registered sessions and consumer receipts after an
uncertain effect. Never delete reservations or blindly replay a launch/report.
Disabling `--slot-config` stops new callbacks/check effects but preserves all
state, needs and existing sessions. Preserve the existing SQLite backup and disk
monitoring procedure. See [the slot plan](../../../docs/slot-refill-plan-58.md).

## Deterministic P0 repair designation

Repair designation stays off unless the operator supplies
`serve --repair-config /persistent/repair-consumer.json` to either binary. The
trusted file contains version 1, one `repository` and a fixed `command` argument
array. The shared bounded consumer transport sends `{version:1,action}` on stdin
and accepts one JSON response, with a 90-second deadline and 64 KiB output limit.
No event request supplies executables, policy or live facts.

The `observe` action names the lowercase repository. Its response contains:

- `repository`, UTC `observedAt` and `main`: red/green with an exact 40-character
  lowercase-hex `head`, or `{state:"unknown"}`.
- `issue`: null, or `{ref,state,priority}`; refs contain lowercase repository and
  positive number, state uses open/closed and priority uses 0–3.
- `pulls`: rows with `ref`, exact `head`, UTC `createdAt`, booleans `open`,
  `draft`, `ready`, `base` branch name and `linkedIssues` ref array.

The consumer derives readiness from its canonical exact-head source-review and
lightweight-check policy. A PR row's ready flag belongs only to that row's head.
Mandem never grants readiness or calls a merge command. The source supplies the
explicit P0 issue for the current failure; Mandem never chooses an incident.

For red main and an open priority-0 issue, Mandem chooses the oldest ready, open,
non-draft same-repository PR targeting main and linked to that issue. Equal
creation times sort by PR number. The target contains `repository`, exact failing
`main`, `issue` ref, PR `number` and exact PR `head`. Green/unknown main, no
open P0, no linked ready candidate, lost readiness or changed facts removes old
authority through a null target. Malformed/duplicate/wrong-repository PR rows
reject the snapshot. Future snapshots and snapshots older than five minutes hold
writes; older-than-durable observations cannot replace newer facts.

An `apply` action contains `effect`: a durable `id`, immutable `snapshot` and
nullable `target`. Immediately before its atomic write and receipt, the consumer
must recheck current main/P0/PR/head/readiness, reject a stale source, preserve
unrelated policy and remove obsolete repair authority. It returns `{ok:true}`.
The consumer must not weaken the existing exact failing-main and PR/head merge
guard. Even a stale stored designation never authorizes another head's merge.

SQLite reserves effects before execution and serializes them per repository.
Repeated facts produce no duplicate write. Changed observations wait behind an
in-flight effect, then the dispatcher applies only the latest correction.
Uncertain writes remain visible and hold later effects across restart; neither
the dispatcher nor an operator should blindly replay them. Inspect durable
state, actual consumer policy and receipts before any explicit recovery.

The existing consumer event source can call `POST /repairs/check` or
`mandem repair check` for main, issue or PR events; no timer runs here.
`GET /repairs` and `mandem repairs` inspect durable effects even when disabled.
Explicit checks allow five minutes for bounded observation and writes, and the
server drains pending work before closing SQLite. Removing --repair-config stops
new effects but preserves state and policy. Tests use fake consumers and disable
Herdr; no fixture proves live deployment. After integration, RoughPatch must add
its source/policy writer in a separate PR. The communicator owns activation and
records exact-main/PR/head live smoke before closing #58 or RoughPatch #676.
See [the repair plan](../../../docs/repair-designation-plan-58.md).
