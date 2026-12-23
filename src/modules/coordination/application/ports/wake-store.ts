/** @fileoverview Wakes that failed and are waiting for the next reconnect. */

export interface PendingWake {
  readonly id: string;
  readonly topic: string;
  /** The message type, which decides whether a missing agent is a failure (`stream.need`). */
  readonly type: string;
  readonly firstFailureAt: string;
  readonly attempts: number;
  readonly lastError: string;
}

export interface WakeStore {
  /** Records a failed attempt: the first one creates the row, later ones add an attempt and keep the first failure time. */
  fail(wake: { readonly id: string; readonly topic: string; readonly type: string }, at: string, error: string): Promise<void>;
  remove(id: string): Promise<void>;
  /** Oldest first. */
  list(): Promise<PendingWake[]>;
}
