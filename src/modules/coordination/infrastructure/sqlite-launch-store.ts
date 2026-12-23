/** @fileoverview SQLite launch rows. Partial unique indexes make a reservation atomic for the session, the task and the pane. */
import type { Database } from "bun:sqlite";
import type { LaunchStore } from "../application/ports/launch-store";
import { canMove, launchStates, type LaunchRow, type LaunchState } from "../domain/launches";

interface Stored {
  id: number; session: string; stream: string; profile: string; pane: string; worktree: string; brief_file: string; kind: string; role: string;
  data: string | null; state: string; reserved_at: string; deadline_at: string; updated_at: string; detail: string | null;
}

function parseState(value: string): LaunchState {
  const state = launchStates.find((candidate) => candidate === value);
  if (!state) throw new Error(`Unknown launch state ${value}`);
  return state;
}

function toRow(stored: Stored): LaunchRow {
  const data: unknown = stored.data === null ? undefined : JSON.parse(stored.data);
  return {
    id: stored.id, session: stored.session, stream: stored.stream, profile: stored.profile, pane: stored.pane, worktree: stored.worktree, briefFile: stored.brief_file,
    kind: stored.kind, role: stored.role, state: parseState(stored.state), reservedAt: stored.reserved_at, deadlineAt: stored.deadline_at, updatedAt: stored.updated_at,
    ...(data && typeof data === "object" && !Array.isArray(data) ? { data: data as Record<string, unknown> } : {}),
    ...(stored.detail === null ? {} : { detail: stored.detail }),
  };
}

export function createSqliteLaunchStore(db: Database, now: () => Date = () => new Date()): LaunchStore {
  db.exec(`CREATE TABLE IF NOT EXISTS launches (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL, stream TEXT NOT NULL, profile TEXT NOT NULL, pane TEXT NOT NULL,
      worktree TEXT NOT NULL, brief_file TEXT NOT NULL, kind TEXT NOT NULL, role TEXT NOT NULL, data TEXT, state TEXT NOT NULL,
      reserved_at TEXT NOT NULL, deadline_at TEXT NOT NULL, updated_at TEXT NOT NULL, detail TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS launches_open_session ON launches(session) WHERE state != 'released';
    CREATE UNIQUE INDEX IF NOT EXISTS launches_open_stream ON launches(stream) WHERE state != 'released';
    CREATE UNIQUE INDEX IF NOT EXISTS launches_open_worktree ON launches(worktree) WHERE state != 'released';
    CREATE UNIQUE INDEX IF NOT EXISTS launches_open_pane ON launches(pane) WHERE state != 'released';`);
  const holding = (session: string, stream: string, pane: string, worktree: string) => db.query<Stored, [string, string, string, string, string]>(
    "SELECT * FROM launches WHERE (session=? OR stream=? OR pane=? OR worktree=?) AND state != 'released' ORDER BY (session=?) DESC, id LIMIT 1").get(session, stream, pane, worktree, session);
  const reserve = db.transaction((launch: Parameters<LaunchStore["reserve"]>[0]) => {
    const existing = holding(launch.session, launch.stream, launch.pane, launch.worktree);
    if (existing) return { created: false as const, row: toRow(existing) };
    const stored = db.query<Stored, [string, string, string, string, string, string, string, string, string | null, string, string, string]>(
      `INSERT INTO launches(session, stream, profile, pane, worktree, brief_file, kind, role, data, state, reserved_at, deadline_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?, ?) RETURNING *`,
    ).get(launch.session, launch.stream, launch.profile, launch.pane, launch.worktree, launch.briefFile, launch.kind, launch.role,
      launch.data === undefined ? null : JSON.stringify(launch.data), launch.reservedAt, launch.deadlineAt, launch.reservedAt);
    if (!stored) throw new Error("SQLite did not return the reserved launch");
    return { created: true as const, row: toRow(stored) };
  });
  return {
    async reserve(launch) { return reserve.immediate(launch); },
    async holding(session, stream, pane, worktree) { const stored = holding(session, stream, pane, worktree); return stored ? toRow(stored) : undefined; },
    async restartDeadline(id, reservedAt, deadlineAt) {
      const stored = db.query<Stored, [string, string, string, number]>("UPDATE launches SET reserved_at=?, deadline_at=?, updated_at=? WHERE id=? RETURNING *").get(reservedAt, deadlineAt, now().toISOString(), id);
      return stored ? toRow(stored) : undefined;
    },
    async move(id, from, to, detail) {
      const current = db.query<Stored, [number]>("SELECT * FROM launches WHERE id=?").get(id);
      if (!current || !from.includes(parseState(current.state)) || !canMove(parseState(current.state), to)) return undefined;
      const stored = db.query<Stored, [string, string, string | null, number, string]>(
        "UPDATE launches SET state=?, updated_at=?, detail=? WHERE id=? AND state=? RETURNING *").get(to, now().toISOString(), detail ?? null, id, current.state);
      return stored ? toRow(stored) : undefined;
    },
    async get(session) {
      const stored = db.query<Stored, [string]>("SELECT * FROM launches WHERE session=? AND state != 'released'").get(session)
        ?? db.query<Stored, [string]>("SELECT * FROM launches WHERE session=? ORDER BY id DESC LIMIT 1").get(session);
      return stored ? toRow(stored) : undefined;
    },
    async list() { return db.query<Stored, []>("SELECT * FROM launches ORDER BY id").all().map(toRow); },
    async settleInterrupted() {
      return db.query("UPDATE launches SET state='uncertain', updated_at=?, detail='interrupted by a restart' WHERE state='starting'").run(now().toISOString()).changes;
    },
  };
}
