/** @fileoverview What a launch needs from Herdr, the consumer's configuration and the session registry. */
import type { LaunchRequest, LaunchSpec, PaneFacts } from "../../domain/launches";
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
  /** The pane the session is registered to, if any. */
  registeredPane(session: string): Promise<string | undefined>;
  register(input: { readonly session: string; readonly role: string; readonly pane: string; readonly data?: Record<string, unknown> }): Promise<void>;
}
