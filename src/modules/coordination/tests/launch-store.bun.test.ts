/** @fileoverview The launch store's atomic reservation and its allowed state moves. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createSqliteLaunchStore } from "../infrastructure/sqlite-launch-store";

const row = (session: string, pane: string) => ({ session, pane, kind: "codex", role: "engineer", reservedAt: "2026-12-23T00:00:00.000Z" });

test("a reservation is refused while another launch holds the session or the pane, and allowed again once released", async () => {
  const store = createSqliteLaunchStore(new Database(":memory:"));
  expect((await store.reserve(row("a", "w1:p1"))).created).toBe(true);
  expect(await store.reserve(row("a", "w2:p1"))).toMatchObject({ created: false, row: { session: "a" } });
  expect(await store.reserve(row("b", "w1:p1"))).toMatchObject({ created: false, row: { session: "a" } });
  expect((await store.reserve(row("c", "w3:p1"))).created).toBe(true);
  await store.move("a", ["reserved"], "uncertain", "test");
  await store.move("a", ["uncertain"], "released");
  expect((await store.reserve(row("a", "w1:p1"))).created).toBe(true);
  expect((await store.list()).map((entry) => `${entry.session}:${entry.state}`)).toEqual(["a:released", "c:reserved", "a:reserved"]);
  expect((await store.get("a"))?.state).toBe("reserved");
});

test("a move happens only from an allowed state, and a released launch cannot move", async () => {
  const store = createSqliteLaunchStore(new Database(":memory:"));
  await store.reserve(row("a", "w1:p1"));
  expect(await store.move("a", ["starting"], "confirmed")).toBeUndefined();
  expect((await store.move("a", ["reserved"], "starting"))?.state).toBe("starting");
  expect(await store.move("a", ["starting"], "released")).toBeUndefined();
  expect((await store.move("a", ["starting"], "uncertain", "timed out"))?.detail).toBe("timed out");
  expect(await store.move("a", ["uncertain"], "starting")).toBeUndefined();
});

test("reserved and starting launches become uncertain, and the others are left alone", async () => {
  const store = createSqliteLaunchStore(new Database(":memory:"));
  await store.reserve(row("a", "w1:p1"));
  await store.reserve(row("b", "w2:p1"));
  await store.move("b", ["reserved"], "starting");
  await store.reserve(row("c", "w3:p1"));
  await store.move("c", ["reserved"], "starting");
  await store.move("c", ["starting"], "confirmed");
  expect(await store.settleInterrupted()).toBe(2);
  expect((await store.list()).map((entry) => entry.state)).toEqual(["uncertain", "uncertain", "confirmed"]);
});
