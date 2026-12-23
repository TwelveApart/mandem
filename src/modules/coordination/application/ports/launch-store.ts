/** @fileoverview Durable launch rows: atomic reservation and guarded state moves. */
import type { LaunchRow, LaunchState, NewLaunch } from "../../domain/launches";

export interface LaunchStore {
  /** Inserts a `reserved` row unless a launch that is not released holds the session or the pane. Then it returns that row. */
  reserve(launch: NewLaunch): Promise<{ readonly created: true; readonly row: LaunchRow } | { readonly created: false; readonly row: LaunchRow }>;
  /** Moves the session's open launch when it is in one of `from`; otherwise returns undefined and changes nothing. */
  move(session: string, from: readonly LaunchState[], to: LaunchState, detail?: string): Promise<LaunchRow | undefined>;
  /** The open launch that holds the session or the pane, if any. Reading it changes nothing. */
  holding(session: string, pane: string): Promise<LaunchRow | undefined>;
  /** The session's open launch, else its latest released one. */
  get(session: string): Promise<LaunchRow | undefined>;
  list(): Promise<LaunchRow[]>;
  /** After a restart, no reserved or starting launch can be trusted: they all become uncertain. Returns how many. */
  settleInterrupted(): Promise<number>;
}
