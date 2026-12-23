/** @fileoverview Safe launch: reserve, start, confirm, uncertain and recover, against a fake Herdr and real SQLite. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createLauncher } from "../application/launcher";
import type { LaunchRequest } from "../domain/launches";
import { createHerdrPaneIo } from "../infrastructure/herdr-pane";
import { createSqliteLaunchStore } from "../infrastructure/sqlite-launch-store";
import { fakeHerdr, type FakeAgent, type StartBehavior } from "./fakes/herdr";

const request = (extra: Partial<LaunchRequest> = {}): LaunchRequest => ({
  session: "builder-a", pane: "w4:p1", worktree: "/work/a", briefFile: "/work/a/brief.md", role: "engineer", ...extra,
});

function setup(agents: readonly FakeAgent[] = [], panes: readonly string[] = ["w4:p1", "w5:p1"]) {
  const db = new Database(":memory:");
  const store = createSqliteLaunchStore(db);
  const herdr = fakeHerdr(agents, panes.map((paneId) => ({ paneId })));
  const io = createHerdrPaneIo({ run: herdr.run, runAsync: herdr.runAsync });
  const registered: { session: string; role: string; pane: string; data?: Record<string, unknown> }[] = [];
  const prepared: LaunchRequest[] = [];
  const failures = { policy: false, register: false };
  const make = () => createLauncher({
    store,
    herdr: io,
    policy: { async prepare(input) {
      prepared.push(input);
      if (failures.policy) throw new Error("The worktree is not trusted");
      return { kind: "codex", args: ["--brief-file", input.briefFile], timeoutMs: 60_000 };
    } },
    registry: { async register(input) {
      if (failures.register) throw new Error("registry is down");
      registered.push(input);
    } },
  });
  return { db, store, herdr, registered, prepared, failures, launcher: make(), make, start: (behavior: StartBehavior) => herdr.setStart(behavior) };
}

test("a launch reserves, starts once, confirms, names the agent and registers the session", async () => {
  const f = setup();
  const row = await f.launcher.launch(request({ data: { stream: "issue:1", ownerRole: "orchestrator" } }));
  expect(row).toMatchObject({ session: "builder-a", pane: "w4:p1", kind: "codex", state: "confirmed" });
  expect(f.herdr.starts).toEqual([{ name: "builder-a", kind: "codex", pane: "w4:p1", args: ["--brief-file", "/work/a/brief.md"], timeout: "60000" }]);
  expect(f.registered).toEqual([{ session: "builder-a", role: "engineer", pane: "w4:p1", data: { stream: "issue:1", ownerRole: "orchestrator" } }]);
});

test("a failed prerequisite leaves no row, no start and no registration", async () => {
  const f = setup();
  f.failures.policy = true;
  await expect(f.launcher.launch(request())).rejects.toThrow("not trusted");
  expect(await f.store.list()).toEqual([]);
  expect(f.herdr.starts).toEqual([]);
  expect(f.registered).toEqual([]);
});

test("a second launch for the same session or the same pane is refused and starts nothing", async () => {
  const f = setup();
  await f.launcher.launch(request());
  await expect(f.launcher.launch(request({ pane: "w5:p1" }))).rejects.toThrow(/launch for builder-a is confirmed/u);
  await expect(f.launcher.launch(request({ session: "builder-b" }))).rejects.toThrow(/Pane w4:p1 is held by the confirmed launch for builder-a/u);
  expect(f.herdr.starts).toHaveLength(1);
});

test("two launches at once for one session start one agent", async () => {
  const f = setup();
  const results = await Promise.allSettled([f.launcher.launch(request()), f.launcher.launch(request())]);
  expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(f.herdr.starts).toHaveLength(1);
});

test("a live agent that already has the name, or sits in the pane, is refused before any row exists", async () => {
  const f = setup([{ paneId: "w9:p1", kind: "claude", status: "working", name: "builder-a" }, { paneId: "w5:p1", kind: "codex", status: "idle" }]);
  await expect(f.launcher.launch(request())).rejects.toThrow(/live agent named builder-a/u);
  await expect(f.launcher.launch(request({ session: "builder-c", pane: "w5:p1" }))).rejects.toThrow(/Pane w5:p1 already has a live agent/u);
  expect(await f.store.list()).toEqual([]);
  expect(f.herdr.starts).toEqual([]);
});

test("a timeout after the agent started is uncertain, never retried, and recovery adopts the agent by its pane", async () => {
  const f = setup();
  f.start("timeout-after-start");
  const failure: unknown = await f.launcher.launch(request()).then(() => undefined, (error: unknown) => error);
  expect(String(failure)).toMatch(/uncertain/u);
  expect((await f.store.get("builder-a"))?.state).toBe("uncertain");
  expect(f.registered).toEqual([]);
  // The agent is working in its pane without a name. A second launch is refused and starts nothing.
  await expect(f.launcher.launch(request())).rejects.toThrow(/launch for builder-a is uncertain/u);
  expect(f.herdr.starts).toHaveLength(1);
  const recovered = await f.launcher.recover("builder-a");
  expect(recovered).toMatchObject({ adopted: true, row: { state: "confirmed" } });
  expect(f.registered).toHaveLength(1);
  expect(f.herdr.calls).toContainEqual(["agent", "rename", "w4:p1", "builder-a"]);
  expect(f.herdr.starts).toHaveLength(1);
});

test("a start that fails leaves an uncertain row; recovery of an empty pane waits for an explicit release, and then a launch may reserve again", async () => {
  const f = setup();
  f.start("fails");
  await expect(f.launcher.launch(request())).rejects.toThrow(/uncertain/u);
  const waiting = await f.launcher.recover("builder-a");
  expect(waiting).toMatchObject({ adopted: false, row: { state: "uncertain" } });
  expect(waiting.reason).toContain("no agent");
  await expect(f.launcher.launch(request())).rejects.toThrow(/uncertain/u);
  const released = await f.launcher.release("builder-a", { confirmNoAgent: true });
  expect(released.state).toBe("released");
  f.start("ok");
  expect((await f.launcher.launch(request())).state).toBe("confirmed");
  expect(f.herdr.starts).toHaveLength(2);
});

test("release refuses while an agent runs in the pane, and needs the confirmation", async () => {
  const f = setup();
  f.start("timeout-after-start");
  await f.launcher.launch(request()).catch(() => undefined);
  await expect(f.launcher.release("builder-a", { confirmNoAgent: true })).rejects.toThrow(/agent is running in pane w4:p1/u);
  await expect(f.launcher.release("builder-a", { confirmNoAgent: false })).rejects.toThrow(/confirm/u);
  expect((await f.store.get("builder-a"))?.state).toBe("uncertain");
});

test("recovery leaves the row uncertain when a different agent is in the pane", async () => {
  const f = setup();
  f.start("fails");
  await f.launcher.launch(request()).catch(() => undefined);
  const stranger: FakeAgent = { paneId: "w4:p1", kind: "claude", status: "working", name: "someone-else" };
  const other = fakeHerdr([stranger]);
  const launcher = createLauncher({ store: f.store, herdr: createHerdrPaneIo({ run: other.run, runAsync: other.runAsync }),
    policy: { async prepare() { throw new Error("unused"); } }, registry: { async register() { throw new Error("unused"); } } });
  const result = await launcher.recover("builder-a");
  expect(result).toMatchObject({ adopted: false, row: { state: "uncertain" } });
  expect(result.reason).toContain("someone-else");
  expect(other.calls.filter((call) => call[1] === "rename")).toEqual([]);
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

test("a restart treats a launch that was reserved or starting as uncertain and does not start it again", async () => {
  const f = setup();
  await f.store.reserve({ session: "builder-a", pane: "w4:p1", kind: "codex", role: "engineer", reservedAt: "2026-12-23T00:00:00.000Z" });
  await f.store.move("builder-a", ["reserved"], "starting");
  await f.store.reserve({ session: "builder-b", pane: "w5:p1", kind: "codex", role: "engineer", reservedAt: "2026-12-23T00:00:00.000Z" });
  const restarted = f.make();
  await restarted.settleAfterRestart();
  expect((await f.store.get("builder-a"))?.state).toBe("uncertain");
  expect((await f.store.get("builder-b"))?.state).toBe("uncertain");
  await expect(restarted.launch(request())).rejects.toThrow(/uncertain/u);
  expect(f.herdr.starts).toEqual([]);
});

test("a confirmed launch can be released only after its agent is gone", async () => {
  const f = setup();
  await f.launcher.launch(request());
  await expect(f.launcher.release("builder-a", { confirmNoAgent: true })).rejects.toThrow(/agent is running/u);
  f.herdr.run(["pane", "close", "w4:p1"]);
  expect((await f.launcher.release("builder-a", { confirmNoAgent: true })).state).toBe("released");
});
