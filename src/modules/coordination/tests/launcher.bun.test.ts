/** @fileoverview Safe launch: every refusal before the reservation, one start, a stored deadline, and a confirmation of the right agent. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createLauncher } from "../application/launcher";
import { LaunchRefused, type LaunchRequest } from "../domain/launches";
import { createHerdrPaneIo } from "../infrastructure/herdr-pane";
import { createSqliteLaunchStore } from "../infrastructure/sqlite-launch-store";
import { fakeHerdr, type FakeAgent, type StartBehavior } from "./fakes/herdr";

const request = (extra: Partial<LaunchRequest> = {}): LaunchRequest => ({
  session: "builder-a", task: "issue:1", profile: "codex-builder", pane: "w4:p1", worktree: "/work/a", briefFile: "/work/a/brief.md", role: "engineer", ...extra,
});

function setup(agents: readonly FakeAgent[] = [], panes: readonly { paneId: string; label?: string; cwd?: string }[] = [{ paneId: "w4:p1", cwd: "/work/a" }, { paneId: "w5:p1", cwd: "/work/a" }]) {
  const db = new Database(":memory:");
  let time = Date.parse("2026-12-23T00:00:00Z");
  const store = createSqliteLaunchStore(db, () => new Date(time));
  const herdr = fakeHerdr(agents, panes);
  const io = createHerdrPaneIo({ run: herdr.run, runAsync: herdr.runAsync });
  const registered: { session: string; role: string; pane: string; data?: Record<string, unknown> }[] = [];
  const registeredPanes = new Map<string, string>();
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
      async registeredPane(session) { return registeredPanes.get(session); },
      async register(input) {
        if (failures.register) throw new Error("registry is down");
        registered.push(input);
      },
    },
  });
  return { db, store, herdr, registered, registeredPanes, prepared, failures, launcher: make(), make,
    start: (behavior: StartBehavior) => herdr.setStart(behavior), advance: (ms: number) => { time += ms; } };
}

const afterDeadline = 91_000;

test("a launch reserves, starts once, confirms, names the agent and registers the session", async () => {
  const f = setup();
  const row = await f.launcher.launch(request({ data: { stream: "issue:1", ownerRole: "orchestrator" } }));
  expect(row).toMatchObject({ session: "builder-a", task: "issue:1", profile: "codex-builder", pane: "w4:p1", kind: "codex", state: "confirmed", worktree: "/work/a" });
  expect(f.herdr.starts).toEqual([{ name: "builder-a", kind: "codex", pane: "w4:p1", args: ["--brief-file", "/work/a/brief.md"], timeout: "60000" }]);
  expect(f.registered).toEqual([{ session: "builder-a", role: "engineer", pane: "w4:p1", data: { stream: "issue:1", ownerRole: "orchestrator" } }]);
});

test("every check that can refuse leaves no row, no start and no registration", async () => {
  const f = setup([{ paneId: "w9:p1", kind: "claude", status: "working", name: "taken", cwd: "/work/a" }], [
    { paneId: "w4:p1", cwd: "/work/a" }, { paneId: "w6:p1", cwd: "/elsewhere" }, { paneId: "w7:p1", cwd: "/work/a", label: "mandem:other" }]);
  f.failures.policy = true;
  await expect(f.launcher.launch(request())).rejects.toThrow("not trusted");
  f.failures.policy = false;
  f.failures.validate = true;
  await expect(f.launcher.launch(request({ data: { stream: 64 } }))).rejects.toThrow("nonempty single line");
  f.failures.validate = false;
  await expect(f.launcher.launch(request({ session: "Builder_A" }))).rejects.toThrow(/session name/u);
  await expect(f.launcher.launch(request({ session: `x${"a".repeat(32)}` }))).rejects.toThrow(/session name/u);
  await expect(f.launcher.launch(request({ pane: "w6:p1" }))).rejects.toThrow(/folder of pane w6:p1 is \/elsewhere, not \/work\/a/u);
  await expect(f.launcher.launch(request({ pane: "w7:p1" }))).rejects.toThrow(/labelled mandem:other/u);
  await expect(f.launcher.launch(request({ session: "taken" }))).rejects.toThrow(/live agent named taken/u);
  await expect(f.launcher.launch(request({ pane: "w9:p1" }))).rejects.toThrow(/already has a live agent/u);
  expect(await f.store.list()).toEqual([]);
  expect(f.herdr.starts).toEqual([]);
  expect(f.registered).toEqual([]);
});

test("a session registered to a pane with a live agent is refused, even if Herdr gives that agent no name", async () => {
  const f = setup([{ paneId: "w9:p1", kind: "codex", status: "working" }]);
  f.registeredPanes.set("builder-a", "w9:p1");
  await expect(f.launcher.launch(request())).rejects.toThrow(/registered to pane w9:p1.*live agent/u);
  expect(await f.store.list()).toEqual([]);
  f.registeredPanes.set("builder-a", "w9:p7"); // its old pane has no agent any more
  expect((await f.launcher.launch(request())).state).toBe("confirmed");
});

test("a launch belongs to a task: a second session for the same task, the same session, or the same pane is refused", async () => {
  const f = setup();
  await f.launcher.launch(request());
  await expect(f.launcher.launch(request({ pane: "w5:p1" }))).rejects.toThrow(/launch for builder-a is confirmed/u);
  await expect(f.launcher.launch(request({ session: "builder-b", pane: "w5:p1" }))).rejects.toThrow(/task issue:1 is held by the confirmed launch for builder-a/u);
  await expect(f.launcher.launch(request({ session: "builder-b", task: "issue:2" }))).rejects.toThrow(/Pane w4:p1 is held by the confirmed launch for builder-a/u);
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
  expect(await f.launcher.recover("builder-a")).toMatchObject({ adopted: false, reason: "already confirmed" });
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

test("a restart treats a launch that was reserved or starting as uncertain, with a deadline that still holds the release", async () => {
  const f = setup();
  const deadlineAt = "2026-12-23T00:01:30.000Z";
  const base = { kind: "codex", role: "engineer", profile: "codex-builder", worktree: "/work/a", briefFile: "/work/a/brief.md", reservedAt: "2026-12-23T00:00:00.000Z", deadlineAt };
  const first = await f.store.reserve({ ...base, session: "builder-a", task: "issue:1", pane: "w4:p1" });
  await f.store.move(first.row.id, ["reserved"], "starting");
  await f.store.reserve({ ...base, session: "builder-b", task: "issue:2", pane: "w5:p1" });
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
