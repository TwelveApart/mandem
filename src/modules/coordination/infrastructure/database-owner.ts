/** @fileoverview One process owns a database for launching. The claim is an SQLite exclusive lock, so the operating system frees it when the process dies. */
import { Database } from "bun:sqlite";

export interface DatabaseClaim {
  release(): void;
}

/**
 * Claims `DATABASE.owner` before the service opens the database, settles anything or binds a port. A second claim on the
 * same database, from any process, fails at once, and nothing in the database has been touched. The lock lives on its
 * own file, so it never blocks the service's own reads and writes. Closing the connection, or the process ending in
 * any way, releases it.
 */
export function claimDatabase(databasePath: string): DatabaseClaim {
  const db = new Database(`${databasePath}.owner`, { create: true, strict: true });
  try {
    db.exec("PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY); INSERT OR REPLACE INTO owner(id) VALUES (1);");
  } catch (error) {
    db.close();
    const busy = error instanceof Error && /locked|busy/iu.test(error.message);
    throw new Error(busy
      ? `The database ${databasePath} is already owned by another Mandem service that launches agents; stop it first, or use another database. Nothing was changed`
      : `Cannot claim the database ${databasePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { release: () => db.close() };
}
