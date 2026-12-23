/** @fileoverview SQLite launch rows. Partial unique indexes make a reservation atomic for the session and for the pane. */
import type { Database } from "bun:sqlite";
import type { LaunchStore } from "../application/ports/launch-store";
import { canMove, launchStates, type LaunchRow, type LaunchState } from "../domain/launches";

interface Stored {
  id: number; session: string; pane: string; kind: string; role: string; data: string | null;
  state: string; reserved_at: string; updated_at: string; detail: string | null;
}

function parseState(value: string): LaunchState {
  const state = launchStates.find((candidate) => candidate === value);
  if (!state) throw new Error(`Unknown launch state ${value}`);
  return state;
}

function toRow(stored: Stored): LaunchRow {
  const data: unknown = stored.data === null ? undefined : JSON.parse(stored.data);
  return {
    session: stored.session, pane: stored.pane, kind: stored.kind, role: stored.role, state: parseState(stored.state),
    reservedAt: stored.reserved_at, updatedAt: stored.updated_at,
    ...(data && typeof data === "object" && !Array.isArray(data) ? { data: data as Record<string, unknown> } : {}),
    ...(stored.detail === null ? {} : { detail: stored.detail }),
  };
}

export function createSqliteLaunchStore(db: Database, now: () => Date = () => new Date()): LaunchStore {
  db.exec(`CREATE TABLE IF NOT EXISTS launches (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL, pane TEXT NOT NULL, kind TEXT NOT NULL, role TEXT NOT NULL,
      data TEXT, state TEXT NOT NULL, reserved_at TEXT NOT NULL, updated_at TEXT NOT NULL, detail TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS launches_open_session ON launches(session) WHERE state != 'released';
    CREATE UNIQUE INDEX IF NOT EXISTS launches_open_pane ON launches(pane) WHERE state != 'released';`);
  const open = (session: string) => db.query<Stored, [string]>("SELECT * FROM launches WHERE session=? AND state != 'released'").get(session);
  const holding = (session: string, pane: string) => db.query<Stored, [string, string, string]>(
    "SELECT * FROM launches WHERE (session=? OR pane=?) AND state != 'released' ORDER BY (session=?) DESC, id LIMIT 1").get(session, pane, session);
  const reserve = db.transaction((launch: Parameters<LaunchStore["reserve"]>[0]) => {
    const existing = holding(launch.session, launch.pane);
    if (existing) return { created: false as const, row: toRow(existing) };
    const stored = db.query<Stored, [string, string, string, string, string | null, string, string]>(
      "INSERT INTO launches(session, pane, kind, role, data, state, reserved_at, updated_at) VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?) RETURNING *",
    ).get(launch.session, launch.pane, launch.kind, launch.role, launch.data === undefined ? null : JSON.stringify(launch.data), launch.reservedAt, launch.reservedAt);
    if (!stored) throw new Error("SQLite did not return the reserved launch");
    return { created: true as const, row: toRow(stored) };
  });
  return {
    async reserve(launch) { return reserve.immediate(launch); },
    async holding(session, pane) { const stored = holding(session, pane); return stored ? toRow(stored) : undefined; },
    async move(session, from, to, detail) {
      const current = open(session) ?? undefined;
      if (!current || !from.includes(parseState(current.state)) || !canMove(parseState(current.state), to)) return undefined;
      const stored = db.query<Stored, [string, string, string | null, number]>(
        "UPDATE launches SET state=?, updated_at=?, detail=? WHERE id=? RETURNING *").get(to, now().toISOString(), detail ?? null, current.id);
      return stored ? toRow(stored) : undefined;
    },
    async get(session) {
      const stored = open(session) ?? db.query<Stored, [string]>("SELECT * FROM launches WHERE session=? ORDER BY id DESC LIMIT 1").get(session);
      return stored ? toRow(stored) : undefined;
    },
    async list() { return db.query<Stored, []>("SELECT * FROM launches ORDER BY id").all().map(toRow); },
    async settleInterrupted() {
      return db.query("UPDATE launches SET state='uncertain', updated_at=?, detail='interrupted by a restart' WHERE state IN ('reserved','starting')").run(now().toISOString()).changes;
    },
  };
}
