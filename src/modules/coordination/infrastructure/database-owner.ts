/** @fileoverview One process owns a database for launching. The claim is an SQLite exclusive lock, so the operating system frees it when the process dies. */
import { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export interface DatabaseClaim {
  release(): void;
}

/** Claims in force. A claim nobody refers to must not be garbage-collected, because closing its connection frees the lock. */
const held = new Set<Database>();

/** The database's real path, so a symlink to it claims the same owner file. The file itself may not exist yet. */
function realDatabasePath(path: string): string {
  try { return realpathSync(path); } catch { return join(realpathSync(dirname(path)), basename(path)); }
}

/**
 * Claims `DATABASE.owner` before the service opens the database, settles anything or binds a port. A second claim on the
 * same database, from any process, fails after a short retry, and nothing in the database has been touched. The retry
 * matters: two claims at the same instant can both be refused by SQLite's deadlock rule, and a randomised retry lets
 * exactly one of them win. The lock lives on its own file, so it never blocks the service's own reads and writes.
 * Closing the connection, or the process ending in any way, releases it. Never delete the owner file while a service runs.
 */
export function claimDatabase(databasePath: string, retryMs = 1000): DatabaseClaim {
  const real = realDatabasePath(databasePath);
  const deadline = Date.now() + retryMs;
  for (;;) {
    const db = new Database(`${real}.owner`, { create: true, strict: true });
    try {
      db.exec("PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY); INSERT OR REPLACE INTO owner(id) VALUES (1);");
      held.add(db);
      return { release: () => { held.delete(db); db.close(); } };
    } catch (error) {
      db.close();
      // Two first claims at once can also fail with a half-made owner table, so any failure is retried until the deadline.
      if (Date.now() >= deadline) {
        const busy = error instanceof Error && /locked|busy/iu.test(error.message);
        throw new Error(busy
          ? `The database ${databasePath} is already owned by another Mandem service that launches agents; stop it first, or use another database. Nothing was changed`
          : `Cannot claim the database ${databasePath}: ${error instanceof Error ? error.message : String(error)}`);
      }
      Bun.sleepSync(20 + Math.random() * 80);
    }
  }
}
