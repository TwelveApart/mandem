/** @fileoverview SQLite pending wakes, one row per session, so a restart keeps them and the rows stay as few as the sessions. */
import type { Database } from "bun:sqlite";
import type { PendingWake, WakeStore } from "../application/ports/wake-store";

interface Stored { topic: string; first_id: string; last_id: string; messages: number; urgent: number; first_failure_at: string; attempts: number; last_error: string }

export function createSqliteWakeStore(db: Database): WakeStore {
  db.exec(`CREATE TABLE IF NOT EXISTS session_wakes (
    topic TEXT PRIMARY KEY, first_id TEXT NOT NULL, last_id TEXT NOT NULL, messages INTEGER NOT NULL, urgent INTEGER NOT NULL,
    first_failure_at TEXT NOT NULL, attempts INTEGER NOT NULL, last_error TEXT NOT NULL)`);
  return {
    async keep(wake, at, error) {
      db.query(`INSERT INTO session_wakes(topic, first_id, last_id, messages, urgent, first_failure_at, attempts, last_error) VALUES (?, ?, ?, 1, ?, ?, 1, ?)
        ON CONFLICT(topic) DO UPDATE SET last_id = excluded.last_id, messages = messages + 1, urgent = MAX(urgent, excluded.urgent),
          attempts = attempts + 1, last_error = excluded.last_error`).run(wake.topic, wake.id, wake.id, wake.type === "stream.need" ? 1 : 0, at, error);
    },
    async failedAgain(topic, error) { db.query("UPDATE session_wakes SET attempts = attempts + 1, last_error = ? WHERE topic = ?").run(error, topic); },
    async remove(topic, upToId) { db.query("DELETE FROM session_wakes WHERE topic = ? AND CAST(last_id AS INTEGER) <= CAST(? AS INTEGER)").run(topic, upToId); },
    async list() {
      return db.query<Stored, []>("SELECT * FROM session_wakes ORDER BY first_failure_at, rowid").all()
        .map((row): PendingWake => ({ topic: row.topic, firstId: row.first_id, lastId: row.last_id, messages: row.messages, urgent: row.urgent === 1,
          firstFailureAt: row.first_failure_at, attempts: row.attempts, lastError: row.last_error }));
    },
  };
}
