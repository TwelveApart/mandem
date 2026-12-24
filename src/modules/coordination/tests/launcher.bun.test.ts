/** @fileoverview Safe launch: every refusal before the reservation, one start, a stored deadline, and a confirmation of the right agent. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createLauncher } from "../application/launcher";
import { LaunchRefused, type LaunchRequest } from "../domain/launches";
import { createHerdrPaneIo } from "../infrastructure/herdr-pane";
import { createSqliteLaunchStore } from "../infrastructure/sqlite-launch-store";
import { fakeHerdr, type FakeAgent, type StartBehavior } from "./fakes/herdr";

const request = (extra: Partial<LaunchRequest> = {}): LaunchRequest => ({
  session: "builder-a", stream: "issue:1", profile: "codex-builder", pane: "w4:p1", worktree: "/work/a", briefFile: "/work/a/brief.md", role: "engineer", ...extra,
});

const defaultPanes = [{ paneId: "w4:p1", cwd: "/work/a" }, { paneId: "w5:p1", cwd: "/work/b" }, { paneId: "w6:p1", cwd: "/work/a" }];

function setup(agents: readonly FakeAgent[] = [], panes: readonly { paneId: string; label?: string; cwd?: string }[] = defaultPanes, malformed: { panes?: unknown[]; agents?: unknown[] } = {}, consumer?: string) {
  const db = new Database(":memory:");
  let time = Date.parse("2026-12-23T00:00:00Z");
  const store = createSqliteLaunchStore(db, () => new Date(time));
  const herdr = fakeHerdr(agents, panes, malformed);
  const io = createHerdrPaneIo({ run: herdr.run, runAsync: herdr.runAsync, ...(consumer ? { consumer } : {}) });
  const registered: { session: string; role: string; pane: string; data?: Record<string, unknown> }[] = [];
  /** The registry as the service sees it: one entry per session, last write wins. */
  const registry = new Map<string, { session: string; stream?: string; paneId?: string }>();
  const prepared: LaunchRequest[] = [];
  const failures = { policy: false, register: false, validate: false };
  const make = () => createLauncher({
    store,
    herdr: io,
    now: () => new Date(time),
    policy: { async prepare(input) {
      prepared.push(input);
      if (failures.policy) throw new Error("The worktree is not trusted");
      return { kind: "codex", args: ["--brief-file", input.briefFile], timeoutMs: 60_000, marginMs: 30_000, worktree: input.worktree };
    } },
    registry: {
      validate() { if (failures.validate) throw new Error("stream must be a nonempty single line"); },
      async registrations(session, stream) { return [...registry.values()].filter((entry) => entry.session === session || entry.stream === stream); },
      async register(input) {
        if (failures.register) throw new Error("registry is down");
        registered.push(input);
        const stream = input.data?.stream;
        registry.set(input.session, { session: input.session, ...(typeof stream === "string" ? { stream } : {}), paneId: input.pane });
      },
      async clearPane(session, pane) {
        const entry = registry.get(session);
        if (entry?.paneId === pane) registry.set(session, { session, ...(entry.stream ? { stream: entry.stream } : {}) });
      },
    },
  });
  return { db, store, herdr, registered, registry, prepared, failures, launcher: make(), make,
    start: (behavior: StartBehavior) => herdr.setStart(behavior), advance: (ms: number) => { time += ms; } };
}

const afterDeadline = 91_000;

test("a launch reserves, starts once, confirms, names the agent and registers the session", async () => {
  const f = setup();
  const row = await f.launcher.launch(request({ data: { ownerRole: "orchestrator" } }));
  expect(row).toMatchObject({ session: "builder-a", stream: "issue:1", profile: "codex-builder", pane: "w4:p1", kind: "codex", state: "confirmed", worktree: "/work/a" });
  expect(f.herdr.starts).toEqual([{ name: "builder-a", kind: "codex", pane: "w4:p1", args: ["--brief-file", "/work/a/brief.md"], timeout: "60000" }]);
  expect(f.registered).toEqual([{ session: "builder-a", role: "engineer", pane: "w4:p1", data: { ownerRole: "orchestrator", stream: "issue:1" } }]);
});

test("every check that can refuse leaves no row, no start and no registration", async () => {
  const f = setup([{ paneId: "w9:p1", kind: "claude", status: "working", name: "taken", cwd: "/work/a" }], [
    { paneId: "w4:p1", cwd: "/work/a" }, { paneId: "w6:p1", cwd: "/elsewhere" }, { paneId: "w7:p1", cwd: "/work/a", label: "mandem:other" }]);
  f.failures.policy = true;
  await expect(f.launcher.launch(request())).rejects.toThrow("not trusted");
  f.failures.policy = false;
  f.failures.validate = true;
  await expect(f.launcher.launch(request({ stream: "bad" }))).rejects.toThrow("nonempty single line");
  await expect(f.launcher.launch(request({ stream: "   " }))).rejects.toThrow(/stream/u);
  await expect(f.launcher.launch(request({ data: { stream: "other" } }))).rejects.toThrow(/must not carry a stream/u);
  f.failures.validate = false;
  await expect(f.launcher.launch(request({ session: "Builder_A" }))).rejects.toThrow(/session name/u);
  await expect(f.launcher.launch(request({ session: `x${"a".repeat(32)}` }))).rejects.toThrow(/session name/u);
  await expect(f.launcher.launch(request({ pane: "w6:p1" }))).rejects.toThrow(/folder of pane w6:p1 is \/elsewhere, not \/work\/a/u);
  await expect(f.launcher.launch(request({ pane: "w7:p1" }))).rejects.toThrow(/labelled for the session other/u);
  await expect(f.launcher.launch(request({ session: "taken" }))).rejects.toThrow(/live agent named taken/u);
  await expect(f.launcher.launch(request({ pane: "w9:p1" }))).rejects.toThrow(/already has a live agent/u);
  expect(await f.store.list()).toEqual([]);
  expect(f.herdr.starts).toEqual([]);
  expect(f.registered).toEqual([]);
});

test("a registered session with a live agent holds its stream and its name, however it was started and whatever the agent is called", async () => {
  const f = setup([{ paneId: "w9:p1", kind: "codex", status: "working" }, { paneId: "w9:p2", kind: "codex", status: "working", name: "unregistered-pane" }]);
  f.registry.set("old", { session: "old", stream: "issue:1", paneId: "w9:p1" }); // registered by hand, never launched through Mandem
  await expect(f.launcher.launch(request({ session: "new" }))).rejects.toThrow(/session old is registered on stream issue:1 to pane w9:p1, where a live agent with no name is running.*end it in pane w9:p1.*register old again with its correct pane or stream/su);
  f.registry.set("builder-a", { session: "builder-a", stream: "issue:9", paneId: "w9:p1" }); // the same session, now on another stream
  await expect(f.launcher.launch(request({ stream: "issue:2" }))).rejects.toThrow(/session builder-a is registered on stream issue:9 to pane w9:p1, where a live agent with no name is running/su);
  f.registry.set("nopane", { session: "nopane", stream: "issue:3" }); // no registered pane: judged by name
  f.herdr.addAgent({ paneId: "w9:p3", kind: "claude", status: "idle", name: "nopane" });
  await expect(f.launcher.launch(request({ session: "new", stream: "issue:3" }))).rejects.toThrow(/session nopane is registered on stream issue:3.*live agent named nopane in pane w9:p3/su);
  expect(await f.store.list()).toEqual([]);
  f.registry.set("old", { session: "old", stream: "issue:1", paneId: "w9:p7" }); // its pane has no agent any more
  f.registry.set("builder-a", { session: "builder-a", stream: "issue:9", paneId: "w9:p8" });
  expect((await f.launcher.launch(request())).state).toBe("confirmed");
});

test("a stream is trimmed, and two spellings of it cannot hide one launch from the other", async () => {
  const f = setup();
  expect((await f.launcher.launch(request({ stream: "  issue:1 " }))).stream).toBe("issue:1");
  await expect(f.launcher.launch(request({ session: "builder-b", pane: "w5:p1", worktree: "/work/b", stream: "issue:1  " }))).rejects.toThrow(/Stream issue:1 is held by the confirmed launch for builder-a/u);
  expect(f.registered[0]?.data).toMatchObject({ stream: "issue:1" });
});

test("a worktree held by another open launch is refused, and is free again once that launch is released", async () => {
  const f = setup();
  await f.launcher.launch(request());
  await expect(f.launcher.launch(request({ session: "builder-b", stream: "issue:2", pane: "w6:p1" }))).rejects.toThrow(/Worktree \/work\/a is held by the confirmed launch for builder-a/u);
  f.herdr.run(["pane", "close", "w4:p1"]);
  await f.launcher.release("builder-a", { confirmNoAgent: true });
  expect((await f.launcher.launch(request({ session: "builder-b", stream: "issue:2", pane: "w6:p1" }))).state).toBe("confirmed");
});

test("a launch belongs to a stream: a second session for the same stream, the same session, or the same pane is refused", async () => {
  const f = setup();
  await f.launcher.launch(request());
  await expect(f.launcher.launch(request({ pane: "w5:p1", worktree: "/work/b" }))).rejects.toThrow(/launch for builder-a is confirmed/u);
  await expect(f.launcher.launch(request({ session: "builder-b", pane: "w5:p1", worktree: "/work/b" }))).rejects.toThrow(/Stream issue:1 is held by the confirmed launch for builder-a/u);
  await expect(f.launcher.launch(request({ session: "builder-b", stream: "issue:2", worktree: "/work/b" }))).rejects.toThrow(/Pane w4:p1 is held by the confirmed launch for builder-a/u);
  expect(f.herdr.starts).toHaveLength(1);
});

test("two launches at once for one session start one agent", async () => {
  const f = setup();
  const results = await Promise.allSettled([f.launcher.launch(request()), f.launcher.launch(request())]);
  expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(f.herdr.starts).toHaveLength(1);
});

test("a timeout after the agent started is uncertain, never retried, and recovery adopts the agent by its pane", async () => {
  const f = setup();
  f.start("timeout-after-start");
  const failure: unknown = await f.launcher.launch(request()).then(() => undefined, (error: unknown) => error);
  expect(String(failure)).toMatch(/uncertain/u);
  expect((await f.store.get("builder-a"))?.state).toBe("uncertain");
  expect(f.registered).toEqual([]);
  await expect(f.launcher.launch(request())).rejects.toThrow(/launch for builder-a is uncertain/u);
  expect(f.herdr.starts).toHaveLength(1);
  const recovered = await f.launcher.recover("builder-a");
  expect(recovered).toMatchObject({ adopted: true, row: { state: "confirmed" } });
  expect(f.registered).toHaveLength(1);
  expect(f.herdr.calls).toContainEqual(["agent", "rename", "w4:p1", "builder-a"]);
  expect(f.herdr.starts).toHaveLength(1);
});

test("a failed start cannot be released before its deadline, and recovery says when; after it, release frees the launch for a new start", async () => {
  const f = setup();
  f.start("fails");
  await expect(f.launcher.launch(request())).rejects.toThrow(/uncertain/u);
  const waiting = await f.launcher.recover("builder-a");
  expect(waiting).toMatchObject({ adopted: false, row: { state: "uncertain" } });
  expect(waiting.reason).toContain("no agent");
  expect(waiting.reason).toContain("2026-12-23T00:01:30.000Z");
  await expect(f.launcher.release("builder-a", { confirmNoAgent: true })).rejects.toThrow(/before 2026-12-23T00:01:30.000Z/u);
  f.advance(afterDeadline);
  expect((await f.launcher.recover("builder-a")).reason).not.toContain("2026-12-23T00:01:30");
  expect((await f.launcher.release("builder-a", { confirmNoAgent: true })).state).toBe("released");
  f.start("ok");
  expect((await f.launcher.launch(request())).state).toBe("confirmed");
  expect(f.herdr.starts).toHaveLength(2);
});

test("release refuses while an agent runs in the pane or has the session's name in any pane, and needs the confirmation", async () => {
  const f = setup();
  f.start("timeout-after-start");
  await f.launcher.launch(request()).catch(() => undefined);
  f.advance(afterDeadline);
  await expect(f.launcher.release("builder-a", { confirmNoAgent: true })).rejects.toThrow(/agent is running in pane w4:p1/u);
  await expect(f.launcher.release("builder-a", { confirmNoAgent: false })).rejects.toThrow(/confirm/u);
  f.herdr.run(["pane", "close", "w4:p1"]);
  f.herdr.addAgent({ paneId: "w8:p2", kind: "codex", status: "working", name: "builder-a" }); // the pane moved and got a new ID
  await expect(f.launcher.release("builder-a", { confirmNoAgent: true })).rejects.toThrow(/live agent named builder-a is running in pane w8:p2/u);
  expect((await f.store.get("builder-a"))?.state).toBe("uncertain");
});

test("recovery does not confirm a different kind of agent, and leaves the launch uncertain", async () => {
  const f = setup();
  f.start("fails");
  await f.launcher.launch(request()).catch(() => undefined);
  f.herdr.addAgent({ paneId: "w4:p1", kind: "claude", status: "idle", cwd: "/work/a" });
  const result = await f.launcher.recover("builder-a");
  expect(result).toMatchObject({ adopted: false, row: { state: "uncertain" } });
  expect(result.reason).toMatch(/claude.*not codex/u);
  expect(f.herdr.calls.filter((call) => call[1] === "rename")).toEqual([]);
  expect(f.registered).toEqual([]);
});

test("a blocked agent is not confirmed: the launch stays uncertain and says a person must answer in the pane", async () => {
  const f = setup();
  f.start("blocked");
  const failure: unknown = await f.launcher.launch(request()).then(() => undefined, (error: unknown) => error);
  expect(String(failure)).toMatch(/uncertain/u);
  const result = await f.launcher.recover("builder-a");
  expect(result).toMatchObject({ adopted: false, row: { state: "uncertain" } });
  expect(result.reason).toContain("waiting for an answer");
  expect(result.reason).toContain("w4:p1");
  expect(f.registered).toEqual([]);
  // Once the person has answered and the agent is idle, recovery confirms it.
  const agent = f.herdr.agents.find((candidate) => candidate.paneId === "w4:p1");
  if (agent) agent.status = "idle";
  expect(await f.launcher.recover("builder-a")).toMatchObject({ adopted: true, row: { state: "confirmed" } });
});

test("recovery leaves the row uncertain when a differently named agent is in the pane", async () => {
  const f = setup();
  f.start("fails");
  await f.launcher.launch(request()).catch(() => undefined);
  f.herdr.addAgent({ paneId: "w4:p1", kind: "codex", status: "working", name: "someone-else", cwd: "/work/a" });
  const result = await f.launcher.recover("builder-a");
  expect(result).toMatchObject({ adopted: false, row: { state: "uncertain" } });
  expect(result.reason).toContain("someone-else");
});

test("recover on a confirmed launch whose agent is gone says the pane is empty and points to release", async () => {
  const f = setup();
  await f.launcher.launch(request());
  expect(await f.launcher.recover("builder-a")).toMatchObject({ adopted: false, reason: expect.stringContaining("already confirmed") });
  f.herdr.run(["pane", "close", "w4:p1"]);
  const result = await f.launcher.recover("builder-a");
  expect(result.reason).toMatch(/confirmed.*pane w4:p1 is empty.*release/su);
});

test("a registry failure after the agent started is uncertain, and recovery registers without starting again", async () => {
  const f = setup();
  f.failures.register = true;
  await expect(f.launcher.launch(request())).rejects.toThrow(/uncertain/u);
  f.failures.register = false;
  expect(await f.launcher.recover("builder-a")).toMatchObject({ adopted: true, row: { state: "confirmed" } });
  expect(f.registered).toHaveLength(1);
  expect(f.herdr.starts).toHaveLength(1);
});

test("a restart treats a launch that was starting as uncertain, with a deadline that still holds the release", async () => {
  const f = setup();
  const deadlineAt = "2026-12-23T00:01:30.000Z";
  const base = { kind: "codex", role: "engineer", profile: "codex-builder", worktree: "/work/a", briefFile: "/work/a/brief.md", reservedAt: "2026-12-23T00:00:00.000Z", deadlineAt };
  await f.store.reserve({ ...base, session: "builder-a", stream: "issue:1", pane: "w4:p1" });
  await f.store.reserve({ ...base, session: "builder-b", stream: "issue:2", pane: "w5:p1", worktree: "/work/b" });
  expect((await f.store.get("builder-a"))?.state).toBe("starting");
  await f.make().settleAfterRestart();
  expect((await f.store.get("builder-a"))?.state).toBe("uncertain");
  expect((await f.store.get("builder-b"))?.state).toBe("uncertain");
  await expect(f.make().launch(request())).rejects.toThrow(/uncertain/u);
  await expect(f.launcher.release("builder-a", { confirmNoAgent: true })).rejects.toThrow(/before 2026-12-23T00:01:30.000Z/u);
  expect(f.herdr.starts).toEqual([]);
});

test("a confirmed launch can be released only after its agent is gone", async () => {
  const f = setup();
  await f.launcher.launch(request());
  f.advance(afterDeadline);
  await expect(f.launcher.release("builder-a", { confirmNoAgent: true })).rejects.toThrow(/agent is running/u);
  f.herdr.run(["pane", "close", "w4:p1"]);
  expect((await f.launcher.release("builder-a", { confirmNoAgent: true })).state).toBe("released");
});

test("a refused launch is a LaunchRefused, so the caller can tell nothing started", async () => {
  const f = setup();
  await f.launcher.launch(request());
  const failure: unknown = await f.launcher.launch(request()).then(() => undefined, (error: unknown) => error);
  expect(failure).toBeInstanceOf(LaunchRefused);
});

test("a finished agent that stays in its pane has one way out in every message: end the agent, then release", async () => {
  const f = setup();
  await f.launcher.launch(request());
  const agent = f.herdr.agents.find((candidate) => candidate.paneId === "w4:p1");
  if (agent) agent.status = "done";
  const way = /end the agent in pane w4:p1, then release/u;
  await expect(f.launcher.launch(request())).rejects.toThrow(way);
  await expect(f.launcher.release("builder-a", { confirmNoAgent: true })).rejects.toThrow(way);
  expect((await f.launcher.recover("builder-a")).reason).toMatch(way);
  // The same for an uncertain launch whose pane holds an agent that is not the launched one.
  const g = setup();
  g.start("fails");
  await g.launcher.launch(request()).catch(() => undefined);
  g.herdr.addAgent({ paneId: "w4:p1", kind: "claude", status: "idle", cwd: "/work/a" });
  expect((await g.launcher.recover("builder-a")).reason).toMatch(way);
  g.advance(afterDeadline);
  await expect(g.launcher.release("builder-a", { confirmNoAgent: true })).rejects.toThrow(way);
});

test("release clears the registered pane of the released session, so a reused pane never points the old session at another agent", async () => {
  const f = setup();
  await f.launcher.launch(request());
  expect(f.registry.get("builder-a")?.paneId).toBe("w4:p1");
  f.herdr.run(["pane", "close", "w4:p1"]);
  await f.launcher.release("builder-a", { confirmNoAgent: true });
  expect(f.registry.get("builder-a")).toEqual({ session: "builder-a", stream: "issue:1" });
  // The pane ID is reused by another builder, and the first session launches again on another pane.
  f.herdr.addAgent({ paneId: "w4:p1", kind: "codex", status: "working", name: "builder-b", cwd: "/work/a" });
  expect((await f.launcher.launch(request({ stream: "issue:2", pane: "w5:p1", worktree: "/work/b" }))).state).toBe("confirmed");
});

test("release keeps a registered pane that is not the launch's pane", async () => {
  const f = setup();
  await f.launcher.launch(request());
  f.registry.set("builder-a", { session: "builder-a", stream: "issue:1", paneId: "w9:p9" });
  f.herdr.run(["pane", "close", "w4:p1"]);
  await f.launcher.release("builder-a", { confirmNoAgent: true });
  expect(f.registry.get("builder-a")?.paneId).toBe("w9:p9");
});

test("a reservation time in the future restarts the deadline from now, once, so a wrong clock cannot lock a launch", async () => {
  const f = setup();
  const threeYears = 3 * 365 * 24 * 3_600_000;
  f.advance(threeYears); // the clock is wrong at the reservation
  f.start("fails");
  await f.launcher.launch(request()).catch(() => undefined);
  f.advance(-threeYears); // and then corrected
  await expect(f.launcher.release("builder-a", { confirmNoAgent: true })).rejects.toThrow(/before 2026-12-23T00:01:30.000Z/u);
  f.advance(10_000); // asking again does not restart it again
  await expect(f.launcher.release("builder-a", { confirmNoAgent: true })).rejects.toThrow(/before 2026-12-23T00:01:30.000Z/u);
  f.advance(afterDeadline);
  expect((await f.launcher.release("builder-a", { confirmNoAgent: true })).state).toBe("released");
});

test("launch and release refuse when Herdr's listing holds a record that cannot be read", async () => {
  const f = setup([], defaultPanes, { agents: [{ pane_id: "w9:p1", agent_status: "idle", name: null }] });
  await expect(f.launcher.launch(request())).rejects.toThrow(/cannot be read/u);
  expect(await f.store.list()).toEqual([]);
  expect(f.herdr.starts).toEqual([]);
  const g = setup();
  g.start("fails");
  await g.launcher.launch(request()).catch(() => undefined);
  g.advance(afterDeadline);
  const unreadable = fakeHerdr([], defaultPanes, { agents: [{ pane_id: "w4:p1", agent_status: "idle", name: null }] });
  const h = createLauncher({ store: g.store, herdr: createHerdrPaneIo({ run: unreadable.run, runAsync: unreadable.runAsync }), now: () => new Date(Date.parse("2026-12-23T00:05:00Z")),
    policy: { async prepare() { throw new Error("unused"); } }, registry: { validate() { /* unused */ }, async registrations() { return []; }, async register() { /* unused */ }, async clearPane() { /* unused */ } } });
  await expect(h.release("builder-a", { confirmNoAgent: true })).rejects.toThrow(/cannot be read/u);
  expect((await g.store.get("builder-a"))?.state).toBe("uncertain");
});

test("a hand registration with a stale pane still holds its stream when a live agent has its name, and names the agent really in the pane", async () => {
  const f = setup([{ paneId: "w9:p2", kind: "codex", status: "working", name: "old" }, { paneId: "w9:p1", kind: "claude", status: "working", name: "stranger" }]);
  f.registry.set("old", { session: "old", stream: "issue:1", paneId: "w9:p7" }); // a stale pane ID with no agent
  await expect(f.launcher.launch(request({ session: "new" }))).rejects.toThrow(/session old is registered on stream issue:1 and has a live agent named old in pane w9:p2/u);
  f.registry.set("old", { session: "old", stream: "issue:1", paneId: "w9:p1" }); // its pane now holds another agent
  const refusal = await f.launcher.launch(request({ session: "new" })).then(() => "", (error: Error) => error.message);
  expect(refusal).toMatch(/where a live agent named stranger is running/u);
  expect(refusal).toMatch(/end it in pane w9:p1/u);
  expect(refusal).toMatch(/register old again with its correct pane or stream/u);
});

test("a stale registration whose pane another open launch now holds does not hold its stream, and its agent is not counted", async () => {
  const f = setup();
  await f.launcher.launch(request({ session: "builder-b", stream: "issue:2", pane: "w5:p1", worktree: "/work/b" }));
  f.registry.set("old", { session: "old", stream: "issue:1", paneId: "w5:p1" }); // builder-b's agent now sits where old once was
  const row = await f.launcher.launch(request());
  expect(row.state).toBe("confirmed");
  expect(f.herdr.starts).toHaveLength(2);
});

test("an open launch row on a pane is no proof that the agent there is the launch's: a hand-started agent in it holds its stream", async () => {
  for (const name of [undefined, "hand"]) {
    const f = setup();
    await f.launcher.launch(request({ session: "old-b", stream: "issue:2", pane: "w5:p1", worktree: "/work/b" }));
    const agent = f.herdr.agents.find((candidate) => candidate.paneId === "w5:p1");
    if (agent) { if (name) agent.name = name; else delete agent.name; } // the launched agent ended; a person started another there
    f.registry.set("hand-a", { session: "hand-a", stream: "issue:1", paneId: "w5:p1" });
    const refusal = await f.launcher.launch(request({ session: "new-c" })).then(() => "", (error: Error) => error.message);
    expect(refusal, `agent name ${name ?? "none"}`).toMatch(/session hand-a is registered on stream issue:1 to pane w5:p1, where a live agent/u);
    expect(refusal).toMatch(/register hand-a again with its correct pane or stream/u);
    expect(f.herdr.starts).toHaveLength(1);
  }
});

test("release refuses a starting launch before it reads Herdr, and moves only from the state it read", async () => {
  const f = setup();
  const deadlineAt = "2026-12-23T00:01:30.000Z";
  await f.store.reserve({ session: "builder-a", stream: "issue:1", pane: "w4:p1", kind: "codex", role: "engineer", profile: "codex-builder", worktree: "/work/a", briefFile: "/work/a/brief.md", reservedAt: "2026-12-23T00:00:00.000Z", deadlineAt });
  f.advance(afterDeadline);
  const callsBefore = f.herdr.calls.length;
  await expect(f.launcher.release("builder-a", { confirmNoAgent: true })).rejects.toThrow(/launch for builder-a is starting; wait for it/u);
  expect(f.herdr.calls.length).toBe(callsBefore);
  // A launch that was uncertain when read, and is confirmed by the time release moves it, is not released.
  const row = await f.store.get("builder-a");
  await f.store.move(row?.id ?? 0, ["starting"], "uncertain", "test");
  const io = createHerdrPaneIo({ run: f.herdr.run, runAsync: f.herdr.runAsync });
  const racing = createLauncher({ store: f.store, herdr: { ...io, readServer: async () => { await f.store.move(row?.id ?? 0, ["uncertain"], "confirmed"); return io.readServer(); } }, now: () => new Date(Date.parse("2026-12-23T00:05:00Z")),
    policy: { async prepare() { throw new Error("unused"); } }, registry: { validate() { /* unused */ }, async registrations() { return []; }, async register() { /* unused */ }, async clearPane() { /* unused */ } } });
  await expect(racing.release("builder-a", { confirmNoAgent: true })).rejects.toThrow(/cannot be released/u);
  expect((await f.store.get("builder-a"))?.state).toBe("confirmed");
});

test("a pane with a blank mandem: label does not stop a launch or a release", async () => {
  const f = setup([], [...defaultPanes, { paneId: "w8:p1", label: "mandem: " }]);
  const row = await f.launcher.launch(request());
  expect(row.state).toBe("confirmed");
  f.herdr.run(["pane", "close", "w4:p1"]);
  expect((await f.launcher.release("builder-a", { confirmNoAgent: true })).state).toBe("released");
});

/** The service is named, so every old `mandem:` pane is foreign to it: a live agent there must still count as running. */
const foreignWay = /labelled mandem:eng-a.*relabel the pane.*or end the agent/su;

test("a launch, recover and release read a live agent in a foreign-labelled pane as running, never as an empty pane", async () => {
  const f = setup([], defaultPanes, {}, "alpha");
  await f.launcher.launch(request());
  const agent = f.herdr.agents.find((candidate) => candidate.paneId === "w4:p1");
  if (agent) agent.label = "mandem:eng-a"; // a person labelled the pane after the launch, or the service was named after it
  const recovered = await f.launcher.recover("builder-a");
  expect(recovered.reason).toMatch(foreignWay);
  expect(recovered.reason).not.toMatch(/is empty/u);
  await expect(f.launcher.release("builder-a", { confirmNoAgent: true })).rejects.toThrow(foreignWay);
  expect((await f.store.get("builder-a"))?.state).toBe("confirmed");
});

test("an uncertain launch whose pane holds an agent with a foreign label is not recovered as empty and is not released", async () => {
  const f = setup([], defaultPanes, {}, "alpha");
  f.start("fails");
  await f.launcher.launch(request()).catch(() => undefined);
  f.herdr.addAgent({ paneId: "w4:p1", kind: "codex", status: "idle", name: "builder-a", label: "mandem:eng-a", cwd: "/work/a" });
  const recovered = await f.launcher.recover("builder-a");
  expect(recovered.adopted).toBe(false);
  expect(recovered.reason).toMatch(foreignWay);
  f.advance(afterDeadline);
  await expect(f.launcher.release("builder-a", { confirmNoAgent: true })).rejects.toThrow(foreignWay);
});

test("release refuses when an agent that has the session's name runs in another pane with a foreign label", async () => {
  const f = setup([], defaultPanes, {}, "alpha");
  f.start("fails");
  await f.launcher.launch(request()).catch(() => undefined);
  f.advance(afterDeadline);
  f.herdr.addAgent({ paneId: "w9:p1", kind: "codex", status: "idle", name: "builder-a", label: "mandem:eng-a", cwd: "/elsewhere" });
  await expect(f.launcher.release("builder-a", { confirmNoAgent: true })).rejects.toThrow(/named builder-a.*pane w9:p1.*labelled mandem:eng-a.*rename or end the agent/su);
});

test("a registered session whose live agent sits in a foreign-labelled pane still holds its stream, and so does a live agent that has its name there", async () => {
  const f = setup([{ paneId: "w9:p2", kind: "codex", status: "working", name: "old", label: "mandem:old" }], defaultPanes, {}, "alpha");
  f.registry.set("old", { session: "old", stream: "issue:1", paneId: "w9:p2" });
  await expect(f.launcher.launch(request({ session: "new" }))).rejects.toThrow(/session old is registered on stream issue:1 to pane w9:p2.*labelled mandem:old.*relabel the pane.*or end the agent/su);
  f.registry.set("old", { session: "old", stream: "issue:1", paneId: "w9:p7" }); // a stale pane ID, the agent has the name
  await expect(f.launcher.launch(request({ session: "new" }))).rejects.toThrow(/live agent named old in pane w9:p2.*labelled mandem:old.*rename or end the agent/su);
  expect(f.herdr.starts).toHaveLength(0);
});

test("the refusal for a foreign pane says how a person gets out, when the consumer that owns the label no longer runs", async () => {
  const f = setup([], [{ paneId: "w4:p1", cwd: "/work/a", label: "mandem:other" }], {}, "alpha");
  await expect(f.launcher.launch(request())).rejects.toThrow(/mandem:other.*owns.*relabel or close the pane in Herdr/su);
});

test("when the agent's name is what blocks a launch, the message says rename or end the agent, and not relabel the pane", async () => {
  const f = setup([{ paneId: "w9:p2", kind: "codex", status: "working", name: "builder-a", label: "mandem:other" }], defaultPanes, {}, "alpha");
  const refusal = await f.launcher.launch(request()).then(() => "", (error: Error) => error.message);
  expect(refusal).toMatch(/named builder-a already exists.*labelled mandem:other.*rename or end the agent/su);
  expect(refusal).not.toMatch(/relabel/u);
});
