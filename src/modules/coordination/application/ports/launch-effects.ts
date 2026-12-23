/** @fileoverview What a launch needs from Herdr, the consumer's configuration and the session registry. */
import type { LaunchRequest, LaunchSpec, PaneFacts, Registration } from "../../domain/launches";
import type { LiveServer } from "../../domain/live-agents";

export interface LaunchHerdr {
  readServer(): Promise<LiveServer>;
  /** What Herdr says about one pane, or undefined when no such pane exists. */
  readPane(paneId: string): Promise<PaneFacts | undefined>;
  /** Starts a supported agent in an existing pane that is at a shell prompt. Throws on any failure, including a timeout. */
  startAgent(input: { readonly name: string; readonly kind: string; readonly pane: string; readonly args: readonly string[]; readonly timeoutMs: number }): Promise<void>;
  renameAgent(paneId: string, name: string): Promise<void>;
}

/** The consumer's rules: profile, trust, worktree and brief. Throws when the request must not start. */
export interface LaunchPolicy {
  prepare(request: LaunchRequest): Promise<LaunchSpec>;
}

export interface LaunchRegistry {
  /** Throws when the registration this launch would make cannot be accepted. Called before anything is reserved. */
  validate(session: string, role: string, data: Record<string, unknown> | undefined): void;
  /** Every registered session that is the one named or is on the stream, however it was started. */
  registrations(session: string, stream: string): Promise<Registration[]>;
  /** Forgets the session's registered pane when it is `pane`, so a reused pane never points the session at another agent. */
  clearPane(session: string, pane: string): Promise<void>;
  register(input: { readonly session: string; readonly role: string; readonly pane: string; readonly data?: Record<string, unknown> }): Promise<void>;
}
