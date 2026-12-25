/** @fileoverview Wakes that failed and are waiting for the next reconnect, one row per session. */

export interface PendingWake {
  readonly topic: string;
  /** The first and the newest message whose wake failed. A prompt only says to read the inbox, so one row covers them all. */
  readonly firstId: string;
  readonly lastId: string;
  readonly messages: number;
  /** True when one of the messages was a `stream.need`, which must reach someone or be reported. */
  readonly urgent: boolean;
  readonly firstFailureAt: string;
  readonly attempts: number;
  readonly lastError: string;
}

export interface WakeStore {
  /** A new message whose wake failed: creates the session's row, or adds the message to it. */
  keep(wake: { readonly id: string; readonly topic: string; readonly type: string }, at: string, error: string): Promise<void>;
  /** A retry that failed again: one more attempt, the same messages. */
  failedAgain(topic: string, error: string): Promise<void>;
  /** Removes the row only if its newest message is no newer than `upToId`: a row a newer message has updated stays. */
  remove(topic: string, upToId: string): Promise<void>;
  /** Oldest first. */
  list(): Promise<PendingWake[]>;
}
