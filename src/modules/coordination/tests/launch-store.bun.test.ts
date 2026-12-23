/** @fileoverview The launch store's atomic reservation, ID-based moves and allowed state moves. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createSqliteLaunchStore } from "../infrastructure/sqlite-launch-store";

const row = (session: string, pane: string, stream = `stream-${session}`, worktree = `/w/${session}`) => ({ session, stream, pane, profile: "p", worktree, briefFile: "/w/b.md", kind: "codex", role: "engineer",
  reservedAt: "2026-12-23T00:00:00.000Z", deadlineAt: "2026-12-23T00:01:00.000Z" });

test("a reservation is written as starting, and refused while another launch holds the session, the stream, the pane or the worktree", async () => {
  const store = createSqliteLaunchStore(new Database(":memory:"));
  const a = await store.reserve(row("a", "w1:p1"));
  expect(a).toMatchObject({ created: true, row: { state: "starting" } });
  expect(await store.reserve(row("a", "w2:p1"))).toMatchObject({ created: false, row: { session: "a" } });
  expect(await store.reserve(row("b", "w1:p1"))).toMatchObject({ created: false, row: { session: "a" } });
  expect(await store.reserve(row("b", "w2:p1", "stream-a"))).toMatchObject({ created: false, row: { session: "a" } });
  expect(await store.reserve(row("b", "w2:p1", "stream-b", "/w/a"))).toMatchObject({ created: false, row: { session: "a" } });
  expect((await store.holding("x", "stream-a", "w9:p1", "/w/x"))?.session).toBe("a");
  expect((await store.holding("x", "y", "w9:p1", "/w/a"))?.session).toBe("a");
  expect(await store.holding("x", "y", "w9:p1", "/w/x")).toBeUndefined();
  expect((await store.reserve(row("c", "w3:p1"))).created).toBe(true);
  await store.move(a.row.id, ["starting"], "uncertain", "test");
  await store.move(a.row.id, ["uncertain"], "released");
  expect((await store.reserve(row("a", "w1:p1"))).created).toBe(true);
  expect((await store.list()).map((entry) => `${entry.session}:${entry.state}`)).toEqual(["a:released", "c:starting", "a:starting"]);
  expect((await store.get("a"))?.state).toBe("starting");
});

test("a move happens by row ID, only from an allowed state, and an old launch cannot change the row that replaced it", async () => {
  const store = createSqliteLaunchStore(new Database(":memory:"));
  const first = await store.reserve(row("a", "w1:p1"));
  expect(await store.move(first.row.id, ["uncertain"], "released")).toBeUndefined();
  expect(await store.move(first.row.id, ["starting"], "released")).toBeUndefined();
  expect((await store.move(first.row.id, ["starting"], "uncertain", "timed out"))?.detail).toBe("timed out");
  await store.move(first.row.id, ["uncertain"], "released");
  const second = await store.reserve(row("a", "w1:p1"));
  expect(second.row.id).not.toBe(first.row.id);
  expect(await store.move(first.row.id, ["released", "uncertain", "starting"], "uncertain")).toBeUndefined();
  expect((await store.get("a"))?.state).toBe("starting");
});

test("starting launches become uncertain, and the others are left alone", async () => {
  const store = createSqliteLaunchStore(new Database(":memory:"));
  await store.reserve(row("a", "w1:p1"));
  await store.reserve(row("b", "w2:p1"));
  const c = await store.reserve(row("c", "w3:p1"));
  await store.move(c.row.id, ["starting"], "confirmed");
  expect(await store.settleInterrupted()).toBe(2);
  expect((await store.list()).map((entry) => entry.state)).toEqual(["uncertain", "uncertain", "confirmed"]);
});

test("restarting a deadline changes only the reservation time and the deadline of that row", async () => {
  const store = createSqliteLaunchStore(new Database(":memory:"));
  const a = await store.reserve(row("a", "w1:p1"));
  const moved = await store.restartDeadline(a.row.id, "2026-12-24T00:00:00.000Z", "2026-12-24T00:01:00.000Z");
  expect(moved).toMatchObject({ id: a.row.id, reservedAt: "2026-12-24T00:00:00.000Z", deadlineAt: "2026-12-24T00:01:00.000Z", state: "starting" });
  expect(await store.restartDeadline(9999, "2026-12-24T00:00:00.000Z", "2026-12-24T00:01:00.000Z")).toBeUndefined();
});
