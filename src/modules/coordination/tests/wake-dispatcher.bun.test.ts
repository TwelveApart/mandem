/** @fileoverview Wakes that fail are kept per session, and tried once when Herdr is back, unless they no longer matter. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createWakeDispatcher } from "../application/wake-dispatcher";
import type { PlaneMessage } from "../domain/types";
import { createHerdrPaneIo } from "../infrastructure/herdr-pane";
import { createSqliteWakeStore } from "../infrastructure/sqlite-wake-store";
import { fakeHerdr } from "./fakes/herdr";

const message = (id: string, session = "eng", type = "note"): PlaneMessage => ({ id, topic: `session:${session}`, type, subject: "s", sender: "orch", ts: "2026-12-23T00:00:00.000Z", ackedBy: [] });

function setup(options: { registered?: Record<string, { paneId?: string }>; agents?: Parameters<typeof fakeHerdr>[0] } = {}) {
  const db = new Database(":memory:");
  const herdr = fakeHerdr(options.agents ?? [{ paneId: "w1:p1", kind: "codex", status: "idle", name: "eng" }]);
  const io = createHerdrPaneIo({ run: herdr.run, runAsync: herdr.runAsync });
  let time = Date.parse("2026-12-23T00:00:00Z");
  const registered = options.registered ?? { eng: { paneId: "w1:p1" } };
  /** Acknowledged message IDs by topic. */
  const acked = new Set<string>();
  const sent: string[] = [];
  const failures: string[] = [];
  const problems: string[] = [];
  const possibly: string[] = [];
  const state = { probes: 0, stopped: false, dbFails: false, removeFails: false, afterWake: undefined as undefined | (() => Promise<void>) };
  const store = createSqliteWakeStore(db);
  const make = () => createWakeDispatcher({
    store: { ...store, async keep(...args) { if (state.dbFails) throw new Error("database is locked"); return store.keep(...args); }, async remove(...args) { if (state.removeFails) throw new Error("database is locked"); return store.remove(...args); } },
    herdr: { readServer: () => io.readServer(), wake: async (...args) => { await io.wake(...args); await state.afterWake?.(); } }, now: () => new Date(time),
    sessions: { async get(session) { return registered[session] ? { paneId: registered[session]?.paneId } : undefined; } },
    messages: { async unacknowledgedSince(topic, id) { return sent.filter((candidate) => candidate.startsWith(`${topic}#`) && Number(candidate.split("#")[1]) >= Number(id) && !acked.has(candidate)).length; } },
    onFailure: (text) => failures.push(text), onProblem: (text) => problems.push(text), onPossiblyDelivered: (text) => possibly.push(text), stopped: () => state.stopped, askForProbe: () => { state.probes++; },
  });
  /** A message exists in the inbox, then its wake is tried. */
  const post = async (dispatcher: ReturnType<typeof make>, m: PlaneMessage) => { sent.push(`${m.topic}#${m.id}`); await dispatcher.attempt(m); };
  return { db, store, herdr, registered, acked, sent, failures, problems, possibly, state, dispatcher: make(), make, post, advance: (ms: number) => { time += ms; } };
}

const ids = (prompts: readonly { readonly text: string }[]) => prompts.map((prompt) => prompt.text.match(/(?:message|newest is) (\d+)/u)?.[1]);

test("a wake that works is delivered once and kept nowhere", async () => {
  const f = setup();
  await f.post(f.dispatcher, message("1"));
  expect(f.herdr.prompts).toHaveLength(1);
  expect(await f.dispatcher.pending()).toEqual({ count: 0, possiblyDelivered: 0 });
});

test("wakes that fail while Herdr is away are kept per session and sent as one prompt per session when it is back", async () => {
  const f = setup({ registered: { eng: { paneId: "w1:p1" }, qa: { paneId: "w2:p1" } }, agents: [{ paneId: "w1:p1", kind: "codex", status: "idle", name: "eng" }, { paneId: "w2:p1", kind: "codex", status: "idle", name: "qa" }] });
  f.herdr.setDown(true);
  await f.post(f.dispatcher, message("1"));
  f.advance(1000);
  await f.post(f.dispatcher, message("2", "qa"));
  for (const id of ["3", "4", "5"]) await f.post(f.dispatcher, message(id)); // five messages: four for eng, one for qa
  expect(await f.dispatcher.pending()).toEqual({ count: 2, oldest: "2026-12-23T00:00:00.000Z", possiblyDelivered: 0 });
  await f.dispatcher.retryPending(); // still away: both stay
  expect(await f.dispatcher.pending()).toMatchObject({ count: 2 });
  f.herdr.setDown(false);
  await f.dispatcher.retryPending();
  expect(f.herdr.prompts).toHaveLength(2);
  expect(ids(f.herdr.prompts)).toEqual(["5", "2"]); // oldest session first, each told of its newest message
  expect(f.herdr.prompts[0]?.text).toMatch(/4 messages waiting on session:eng/u);
  expect(await f.dispatcher.pending()).toEqual({ count: 0, possiblyDelivered: 0 });
  await f.dispatcher.retryPending();
  expect(f.herdr.prompts).toHaveLength(2);
});

test("the rows are bounded by the number of sessions, however many messages wait", async () => {
  const f = setup();
  f.herdr.setDown(true);
  for (let id = 1; id <= 30; id++) await f.post(f.dispatcher, message(String(id)));
  expect(f.db.query("SELECT 1 FROM session_wakes").all()).toHaveLength(1);
  f.herdr.setDown(false);
  await f.dispatcher.retryPending();
  expect(f.herdr.prompts).toHaveLength(1);
});

test("a pending wake is dropped, not prompted, when every message in it was acknowledged or the route says nobody is to be woken", async () => {
  const f = setup({ registered: { eng: { paneId: "w1:p1" }, plain: {} } });
  f.herdr.setDown(true);
  await f.post(f.dispatcher, message("1"));
  await f.post(f.dispatcher, message("2", "plain")); // registered with no pane and no agent: a polling session, nobody to wake
  f.acked.add("session:eng#1");
  f.herdr.setDown(false);
  await f.dispatcher.retryPending();
  expect(f.herdr.prompts).toEqual([]);
  expect(await f.dispatcher.pending()).toEqual({ count: 0, possiblyDelivered: 0 });
});

test("a message for a session that was never registered but owns a pane is still woken after an outage", async () => {
  const f = setup({ registered: {}, agents: [{ paneId: "w1:p1", kind: "codex", status: "idle", name: "eng", label: "mandem:eng" }] });
  f.herdr.setDown(true);
  await f.post(f.dispatcher, message("1"));
  expect(await f.dispatcher.pending()).toMatchObject({ count: 1 });
  f.herdr.setDown(false);
  await f.dispatcher.retryPending();
  expect(f.herdr.prompts).toHaveLength(1);
  expect(f.herdr.prompts[0]?.target).toBe("w1:p1");
});

test("a wake that fails again while connected stays pending for the next reconnect and is not looped", async () => {
  const f = setup({ registered: { eng: { paneId: "w9:p9" } } }); // registered to a pane with no agent
  await f.post(f.dispatcher, message("1"));
  expect(await f.dispatcher.pending()).toMatchObject({ count: 1 });
  await f.dispatcher.retryPending();
  expect(f.db.query<{ attempts: number }, []>("SELECT attempts FROM session_wakes").all()).toEqual([{ attempts: 2 }]);
  expect(f.herdr.prompts).toEqual([]);
});

test("a prompt that timed out may have arrived: it is recorded as possibly delivered and never sent again by itself", async () => {
  const f = setup();
  f.herdr.setFault({ promptTimesOut: true });
  await f.post(f.dispatcher, message("1"));
  expect(f.herdr.prompts).toHaveLength(1); // the prompt command ran, and did not return
  expect(f.possibly).toHaveLength(1);
  expect(f.possibly[0]).toContain("for eng");
  expect(await f.dispatcher.pending()).toEqual({ count: 0, possiblyDelivered: 1 });
  f.herdr.setFault({});
  await f.dispatcher.retryPending();
  expect(f.herdr.prompts).toHaveLength(1);
  // The same for a kept wake whose retry times out.
  const g = setup();
  g.herdr.setDown(true);
  await g.post(g.dispatcher, message("1"));
  g.herdr.setDown(false);
  g.herdr.setFault({ promptTimesOut: true });
  await g.dispatcher.retryPending();
  g.herdr.setFault({});
  await g.dispatcher.retryPending();
  expect(g.herdr.prompts).toHaveLength(1);
  expect(await g.dispatcher.pending()).toEqual({ count: 0, possiblyDelivered: 1 });
});

test("a failing database write is reported and never thrown, from a live wake or a retry", async () => {
  const f = setup();
  f.herdr.setDown(true);
  f.state.dbFails = true;
  await expect(f.post(f.dispatcher, message("1"))).resolves.toBeUndefined();
  expect(f.problems.join(" ")).toContain("database is locked");
  f.state.dbFails = false;
  await f.post(f.dispatcher, message("2"));
  f.state.dbFails = true;
  await f.post(f.dispatcher, message("3"));
  f.herdr.setDown(false);
  await expect(f.dispatcher.retryPending()).resolves.toBeUndefined();
});

test("a retry stops between wakes when the service stops", async () => {
  const f = setup({ registered: { eng: { paneId: "w1:p1" }, qa: { paneId: "w2:p1" } }, agents: [{ paneId: "w1:p1", kind: "codex", status: "idle", name: "eng" }, { paneId: "w2:p1", kind: "codex", status: "idle", name: "qa" }] });
  f.herdr.setDown(true);
  await f.post(f.dispatcher, message("1"));
  await f.post(f.dispatcher, message("2", "qa"));
  f.herdr.setDown(false);
  f.state.stopped = true;
  await f.dispatcher.retryPending();
  expect(f.herdr.prompts).toEqual([]);
  expect(await f.dispatcher.pending()).toMatchObject({ count: 2 });
});

test("pending wakes survive a restart of the service", async () => {
  const f = setup();
  f.herdr.setDown(true);
  await f.post(f.dispatcher, message("1"));
  const restarted = f.make();
  f.herdr.setDown(false);
  await restarted.retryPending();
  expect(f.herdr.prompts).toHaveLength(1);
  expect(await restarted.pending()).toEqual({ count: 0, possiblyDelivered: 0 });
});

test("a live wake that works clears the session's kept row, so the next reconnect does not send an older prompt", async () => {
  const f = setup();
  f.herdr.setDown(true);
  await f.post(f.dispatcher, message("1"));
  f.herdr.setDown(false);
  await f.post(f.dispatcher, message("2")); // prompted at once: it tells the agent to read the inbox, message 1 included
  expect(f.herdr.prompts).toHaveLength(1);
  expect(await f.dispatcher.pending()).toMatchObject({ count: 0 });
  await f.dispatcher.retryPending();
  expect(f.herdr.prompts).toHaveLength(1);
});

test("a kept row whose messages were all acknowledged is not counted, and is cleared", async () => {
  const f = setup();
  f.herdr.setDown(true);
  await f.post(f.dispatcher, message("1"));
  expect(await f.dispatcher.pending()).toMatchObject({ count: 1 });
  f.acked.add("session:eng#1");
  expect(await f.dispatcher.pending()).toMatchObject({ count: 0 });
  expect(f.db.query("SELECT 1 FROM session_wakes").all()).toHaveLength(0);
});

test("a retry removes only the row it read: a newer message that updated the row meanwhile is still kept", async () => {
  const f = setup();
  f.herdr.setDown(true);
  await f.post(f.dispatcher, message("1"));
  f.herdr.setDown(false);
  f.state.afterWake = async () => { // message 2 fails to be woken while the retry's prompt is going out
    f.state.afterWake = undefined;
    await f.store.keep({ id: "2", topic: "session:eng", type: "note" }, "2026-12-23T00:00:01.000Z", "Herdr went away");
    f.sent.push("session:eng#2");
  };
  await f.dispatcher.retryPending();
  expect(f.herdr.prompts).toHaveLength(1);
  expect(await f.dispatcher.pending()).toMatchObject({ count: 1 });
  expect(f.db.query<{ last_id: string }, []>("SELECT last_id FROM session_wakes").all()).toEqual([{ last_id: "2" }]);
});

test("a wake that failed as unavailable asks for one more try at the next good probe, and a retry never asks again", async () => {
  const f = setup();
  expect(f.dispatcher.needsRetry()).toBe(false);
  f.herdr.setDown(true);
  await f.post(f.dispatcher, message("1"));
  expect(f.dispatcher.needsRetry()).toBe(true);
  expect(f.state.probes).toBe(1); // the service is asked to probe now, after the flag is set
  await f.dispatcher.retryPending(); // still away: this retry fails as unavailable too
  expect(f.dispatcher.needsRetry()).toBe(false);
  // A stale pane is not "unavailable": it asks for nothing.
  const g = setup({ registered: { eng: { paneId: "w9:p9" } } });
  await g.post(g.dispatcher, message("1"));
  expect(g.dispatcher.needsRetry()).toBe(false);
  // A prompt that timed out is possibly delivered, never retried.
  const h = setup();
  h.herdr.setFault({ promptTimesOut: true });
  await h.post(h.dispatcher, message("1"));
  expect(h.dispatcher.needsRetry()).toBe(false);
});

test("once a prompt has gone out, a failed database write is logged and is not kept as a failed wake, so it is never prompted twice", async () => {
  const f = setup();
  f.herdr.setDown(true);
  await f.post(f.dispatcher, message("1"));
  f.herdr.setDown(false);
  f.state.removeFails = true; // clearing the row fails after the prompt went out
  await f.dispatcher.retryPending();
  expect(f.herdr.prompts).toHaveLength(1);
  expect(f.problems.join(" ")).toContain("database is locked");
  expect(f.failures).toHaveLength(1); // only the first, real failure while Herdr was away
  // The same for a live wake that clears an older kept row.
  const g = setup();
  g.herdr.setDown(true);
  await g.post(g.dispatcher, message("1"));
  g.herdr.setDown(false);
  g.state.removeFails = true;
  await g.post(g.dispatcher, message("2"));
  expect(g.herdr.prompts).toHaveLength(1);
  expect(g.problems.join(" ")).toContain("database is locked");
  expect(g.failures).toHaveLength(1);
  expect(g.db.query<{ messages: number }, []>("SELECT messages FROM session_wakes").all()).toEqual([{ messages: 1 }]); // no kept wake for message 2
});

test("a kept wake that cannot be cleared after its prompt is cleared later without a second prompt", async () => {
  const f = setup();
  f.herdr.setDown(true);
  await f.post(f.dispatcher, message("1"));
  f.herdr.setDown(false);
  f.state.removeFails = true;
  f.state.afterWake = async () => { f.state.afterWake = undefined; void f.dispatcher.retryPending(); }; // a second pass is asked for during the first
  await f.dispatcher.retryPending();
  await f.dispatcher.retryPending(); // and a later reconnect
  expect(f.herdr.prompts).toHaveLength(1); // prompted once, though the row could not be cleared
  f.state.removeFails = false;
  await f.dispatcher.retryPending(); // the database works again: the row is cleared, still without a prompt
  expect(f.herdr.prompts).toHaveLength(1);
  expect(f.db.query<{ messages: number }, []>("SELECT messages FROM session_wakes").all()).toEqual([]);
  // A message that arrives after that prompt is a new wake and is prompted for.
  f.herdr.setDown(true);
  await f.post(f.dispatcher, message("2"));
  f.herdr.setDown(false);
  await f.dispatcher.retryPending();
  expect(f.herdr.prompts).toHaveLength(2);
});

test("an older kept row is not prompted again after a live prompt for a newer message could not clear it", async () => {
  const f = setup();
  f.herdr.setDown(true);
  await f.post(f.dispatcher, message("1")); // the row is kept for message 1
  f.herdr.setDown(false);
  f.state.removeFails = true;
  await f.post(f.dispatcher, message("2")); // the live prompt covers message 1 too; the row cannot be cleared
  expect(f.herdr.prompts).toHaveLength(1);
  await f.dispatcher.retryPending();
  await f.dispatcher.retryPending();
  expect(f.herdr.prompts).toHaveLength(1); // no repeat
  f.state.removeFails = false;
  await f.dispatcher.retryPending();
  expect(f.herdr.prompts).toHaveLength(1);
  expect(f.db.query<{ messages: number }, []>("SELECT messages FROM session_wakes").all()).toEqual([]);
});

test("a wake kept while a retry pass is running is retried by one more pass, not left for the next reconnect", async () => {
  const f = setup({ registered: { eng: { paneId: "w1:p1" }, qa: { paneId: "w2:p1" } }, agents: [{ paneId: "w1:p1", kind: "codex", status: "idle", name: "eng" }, { paneId: "w2:p1", kind: "codex", status: "idle", name: "qa" }] });
  f.herdr.setDown(true);
  await f.post(f.dispatcher, message("1"));
  await f.post(f.dispatcher, message("2", "qa"));
  f.herdr.setDown(false);
  f.state.afterWake = async () => { // while the pass is between its first and second prompt, a live wake for eng fails as unavailable
    f.state.afterWake = undefined;
    f.herdr.setDown(true);
    await f.post(f.dispatcher, message("3"));
    f.herdr.setDown(false);
    f.dispatcher.retryPending(); // the probe that sees Herdr usable again asks for a pass while one runs
  };
  await f.dispatcher.retryPending();
  while (f.dispatcher.needsRetry()) await Bun.sleep(5);
  await f.dispatcher.retryPending();
  expect(f.herdr.prompts.map((prompt) => prompt.target)).toEqual(["w1:p1", "w2:p1", "w1:p1"]);
  expect(await f.dispatcher.pending()).toMatchObject({ count: 0 });
});
