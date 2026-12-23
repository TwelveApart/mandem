/** @fileoverview What a launch needs from Herdr, the consumer's configuration and the session registry. */
import type { LaunchRequest, LaunchSpec } from "../../domain/launches";
import type { LiveServer } from "../../domain/live-agents";

export interface LaunchHerdr {
  readServer(): Promise<LiveServer>;
  /** Starts a supported agent in an existing pane that is at a shell prompt. Throws on any failure, including a timeout. */
  startAgent(input: { readonly name: string; readonly kind: string; readonly pane: string; readonly args: readonly string[]; readonly timeoutMs: number }): Promise<void>;
  renameAgent(paneId: string, name: string): Promise<void>;
}

/** The consumer's rules: trust, worktree, brief, agent kind and arguments. Throws when the request must not start. */
export interface LaunchPolicy {
  prepare(request: LaunchRequest): Promise<LaunchSpec>;
}

export interface LaunchRegistry {
  register(input: { readonly session: string; readonly role: string; readonly pane: string; readonly data?: Record<string, unknown> }): Promise<void>;
}
