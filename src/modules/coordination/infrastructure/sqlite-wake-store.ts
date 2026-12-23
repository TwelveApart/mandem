/** @fileoverview SQLite pending wakes, one row per message, so a restart keeps them. */
import type { Database } from "bun:sqlite";
import type { PendingWake, WakeStore } from "../application/ports/wake-store";

interface Stored { message_id: string; topic: string; type: string; first_failure_at: string; attempts: number; last_error: string }

export function createSqliteWakeStore(db: Database): WakeStore {
  db.exec(`CREATE TABLE IF NOT EXISTS pending_wakes (
    message_id TEXT PRIMARY KEY, topic TEXT NOT NULL, type TEXT NOT NULL, first_failure_at TEXT NOT NULL, attempts INTEGER NOT NULL, last_error TEXT NOT NULL)`);
  return {
    async fail(wake, at, error) {
      db.query(`INSERT INTO pending_wakes(message_id, topic, type, first_failure_at, attempts, last_error) VALUES (?, ?, ?, ?, 1, ?)
        ON CONFLICT(message_id) DO UPDATE SET attempts = attempts + 1, last_error = excluded.last_error`).run(wake.id, wake.topic, wake.type, at, error);
    },
    async remove(id) { db.query("DELETE FROM pending_wakes WHERE message_id = ?").run(id); },
    async list() {
      return db.query<Stored, []>("SELECT * FROM pending_wakes ORDER BY first_failure_at, rowid").all()
        .map((row): PendingWake => ({ id: row.message_id, topic: row.topic, type: row.type, firstFailureAt: row.first_failure_at, attempts: row.attempts, lastError: row.last_error }));
    },
  };
}
