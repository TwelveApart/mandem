/** @fileoverview The launch store's atomic reservation, ID-based moves and allowed state moves. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createSqliteLaunchStore } from "../infrastructure/sqlite-launch-store";

const row = (session: string, pane: string, task = `task-${session}`) => ({ session, task, pane, profile: "p", worktree: "/w", briefFile: "/w/b.md", kind: "codex", role: "engineer",
  reservedAt: "2026-12-23T00:00:00.000Z", deadlineAt: "2026-12-23T00:01:00.000Z" });

test("a reservation is refused while another launch holds the session, the task or the pane, and allowed again once released", async () => {
  const store = createSqliteLaunchStore(new Database(":memory:"));
  const a = await store.reserve(row("a", "w1:p1"));
  expect(a.created).toBe(true);
  expect(await store.reserve(row("a", "w2:p1"))).toMatchObject({ created: false, row: { session: "a" } });
  expect(await store.reserve(row("b", "w1:p1"))).toMatchObject({ created: false, row: { session: "a" } });
  expect(await store.reserve(row("b", "w2:p1", "task-a"))).toMatchObject({ created: false, row: { session: "a" } });
  expect((await store.reserve(row("c", "w3:p1"))).created).toBe(true);
  await store.move(a.row.id, ["reserved"], "uncertain", "test");
  await store.move(a.row.id, ["uncertain"], "released");
  expect((await store.reserve(row("a", "w1:p1"))).created).toBe(true);
  expect((await store.list()).map((entry) => `${entry.session}:${entry.state}`)).toEqual(["a:released", "c:reserved", "a:reserved"]);
  expect((await store.get("a"))?.state).toBe("reserved");
});

test("a move happens by row ID, only from an allowed state, and an old launch cannot change the row that replaced it", async () => {
  const store = createSqliteLaunchStore(new Database(":memory:"));
  const first = await store.reserve(row("a", "w1:p1"));
  expect(await store.move(first.row.id, ["starting"], "confirmed")).toBeUndefined();
  expect((await store.move(first.row.id, ["reserved"], "starting"))?.state).toBe("starting");
  expect(await store.move(first.row.id, ["starting"], "released")).toBeUndefined();
  expect((await store.move(first.row.id, ["starting"], "uncertain", "timed out"))?.detail).toBe("timed out");
  await store.move(first.row.id, ["uncertain"], "released");
  const second = await store.reserve(row("a", "w1:p1"));
  expect(second.row.id).not.toBe(first.row.id);
  expect(await store.move(first.row.id, ["released", "reserved", "uncertain", "starting"], "uncertain")).toBeUndefined();
  expect((await store.get("a"))?.state).toBe("reserved");
});

test("reserved and starting launches become uncertain, and the others are left alone", async () => {
  const store = createSqliteLaunchStore(new Database(":memory:"));
  await store.reserve(row("a", "w1:p1"));
  const b = await store.reserve(row("b", "w2:p1"));
  await store.move(b.row.id, ["reserved"], "starting");
  const c = await store.reserve(row("c", "w3:p1"));
  await store.move(c.row.id, ["reserved"], "starting");
  await store.move(c.row.id, ["starting"], "confirmed");
  expect(await store.settleInterrupted()).toBe(2);
  expect((await store.list()).map((entry) => entry.state)).toEqual(["uncertain", "uncertain", "confirmed"]);
});
