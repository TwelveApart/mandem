/** @fileoverview Durable launch rows: atomic reservation and guarded state moves, by row ID. */
import type { LaunchRow, LaunchState, NewLaunch } from "../../domain/launches";

export interface LaunchStore {
  /** Inserts a `starting` row unless a launch that is not released holds the session, the stream, the pane or the worktree. Then it returns that row. */
  reserve(launch: NewLaunch): Promise<{ readonly created: true; readonly row: LaunchRow } | { readonly created: false; readonly row: LaunchRow }>;
  /** Moves the row when it is in one of `from` and the move is allowed; otherwise returns undefined and changes nothing. */
  move(id: number, from: readonly LaunchState[], to: LaunchState, detail?: string): Promise<LaunchRow | undefined>;
  /** The open launch that holds the session, the stream, the pane or the worktree, if any. Reading it changes nothing. */
  holding(session: string, stream: string, pane: string, worktree: string): Promise<LaunchRow | undefined>;
  /** Replaces the reservation time and the deadline of one row, after a clock error. Nothing else changes. */
  restartDeadline(id: number, reservedAt: string, deadlineAt: string): Promise<LaunchRow | undefined>;
  /** The session's open launch, else its latest released one. */
  get(session: string): Promise<LaunchRow | undefined>;
  list(): Promise<LaunchRow[]>;
  /** After a restart, no launch that was starting can be trusted: they all become uncertain. Only the process that owns the database calls this. */
  settleInterrupted(): Promise<number>;
}
