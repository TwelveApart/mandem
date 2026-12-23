/** @fileoverview Wakes that fail are kept, and tried once more when Herdr comes back, unless they no longer matter. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createWakeDispatcher } from "../application/wake-dispatcher";
import type { PlaneMessage } from "../domain/types";
import { createHerdrPaneIo } from "../infrastructure/herdr-pane";
import { createSqliteWakeStore } from "../infrastructure/sqlite-wake-store";
import { fakeHerdr } from "./fakes/herdr";

const message = (id: string, session = "eng"): PlaneMessage => ({ id, topic: `session:${session}`, type: "note", subject: "s", sender: "orch", ts: "2026-12-23T00:00:00.000Z", ackedBy: [] });

function setup(options: { registered?: Record<string, { paneId?: string }>; acked?: Set<string> } = {}) {
  const db = new Database(":memory:");
  const herdr = fakeHerdr([{ paneId: "w1:p1", kind: "codex", status: "idle", name: "eng" }]);
  const io = createHerdrPaneIo({ run: herdr.run, runAsync: herdr.runAsync });
  let time = Date.parse("2026-12-23T00:00:00Z");
  const registered = options.registered ?? { eng: { paneId: "w1:p1" } };
  const acked = options.acked ?? new Set<string>();
  const failures: string[] = [];
  const make = () => createWakeDispatcher({
    store: createSqliteWakeStore(db), herdr: io, now: () => new Date(time),
    sessions: { async get(session) { return registered[session] ? { paneId: registered[session]?.paneId } : undefined; } },
    messages: { async isAcknowledged(topic, id) { return acked.has(`${topic}#${id}`); } },
    onFailure: (text) => failures.push(text),
  });
  return { db, herdr, registered, acked, failures, dispatcher: make(), make, advance: (ms: number) => { time += ms; } };
}

test("a wake that works is delivered once and kept nowhere", async () => {
  const f = setup();
  await f.dispatcher.attempt(message("1"));
  expect(f.herdr.prompts).toHaveLength(1);
  expect(await f.dispatcher.pending()).toEqual({ count: 0 });
});

test("a wake that fails while Herdr is away is kept, and is tried once when Herdr is back, oldest first", async () => {
  const f = setup();
  f.herdr.setDown(true);
  await f.dispatcher.attempt(message("1"));
  f.advance(1000);
  await f.dispatcher.attempt(message("2"));
  expect(await f.dispatcher.pending()).toEqual({ count: 2, oldest: "2026-12-23T00:00:00.000Z" });
  expect(f.failures).toHaveLength(2);
  await f.dispatcher.retryPending(); // still away: both stay, each with one more attempt
  expect(await f.dispatcher.pending()).toMatchObject({ count: 2 });
  f.herdr.setDown(false);
  await f.dispatcher.retryPending();
  expect(f.herdr.prompts.map((prompt) => prompt.text.match(/message (\d+)/u)?.[1])).toEqual(["1", "2"]);
  expect(await f.dispatcher.pending()).toEqual({ count: 0 });
  await f.dispatcher.retryPending(); // nothing is delivered twice
  expect(f.herdr.prompts).toHaveLength(2);
});

test("a pending wake is dropped, not delivered, when its message was acknowledged or its session is gone", async () => {
  const f = setup({ registered: { eng: { paneId: "w1:p1" }, gone: { paneId: "w1:p1" } } });
  f.herdr.setDown(true);
  await f.dispatcher.attempt(message("1"));
  await f.dispatcher.attempt(message("2", "gone"));
  await f.dispatcher.attempt(message("3"));
  f.acked.add("session:eng#1");
  delete f.registered.gone;
  f.herdr.setDown(false);
  await f.dispatcher.retryPending();
  expect(f.herdr.prompts.map((prompt) => prompt.text.match(/message (\d+)/u)?.[1])).toEqual(["3"]);
  expect(await f.dispatcher.pending()).toEqual({ count: 0 });
});

test("a wake that fails again while connected stays pending for the next reconnect and is not looped", async () => {
  const f = setup({ registered: { eng: { paneId: "w9:p9" } } }); // registered to a pane with no agent
  await f.dispatcher.attempt(message("1"));
  expect(await f.dispatcher.pending()).toMatchObject({ count: 1 });
  await f.dispatcher.retryPending();
  const rows = f.db.query<{ attempts: number }, []>("SELECT attempts FROM pending_wakes").all();
  expect(rows).toEqual([{ attempts: 2 }]);
  expect(f.herdr.prompts).toEqual([]);
});

test("pending wakes survive a restart of the service", async () => {
  const f = setup();
  f.herdr.setDown(true);
  await f.dispatcher.attempt(message("1"));
  const restarted = f.make();
  f.herdr.setDown(false);
  await restarted.retryPending();
  expect(f.herdr.prompts).toHaveLength(1);
  expect(await restarted.pending()).toEqual({ count: 0 });
});
