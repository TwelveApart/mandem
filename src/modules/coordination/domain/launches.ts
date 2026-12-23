/** @fileoverview Launch states, the moves between them, and the pure rules that keep one launch from becoming two. */
import type { LiveServer } from "./live-agents";

export const launchStates = ["reserved", "starting", "confirmed", "uncertain", "released"] as const;
export type LaunchState = (typeof launchStates)[number];

/** What a caller asks for. Every field is explicit: Mandem has no default for any of them. */
export interface LaunchRequest {
  readonly session: string;
  readonly pane: string;
  readonly worktree: string;
  readonly briefFile: string;
  readonly role: string;
  /** Registration data, as for `mandem session register --data`. */
  readonly data?: Record<string, unknown>;
}

/** What the consumer's configuration decides for one request. */
export interface LaunchSpec {
  readonly kind: string;
  /** Arguments after `--` for the agent. The brief is passed by file, never as positional prompt text. */
  readonly args: readonly string[];
  readonly timeoutMs: number;
}

export interface NewLaunch {
  readonly session: string;
  readonly pane: string;
  readonly kind: string;
  readonly role: string;
  readonly data?: Record<string, unknown>;
  readonly reservedAt: string;
}

export interface LaunchRow extends NewLaunch {
  readonly state: LaunchState;
  readonly updatedAt: string;
  readonly detail?: string;
}

/** The refused launch started nothing. */
export class LaunchRefused extends Error {}

/** The launch may have started an agent. The row is `uncertain` and nothing will retry it. */
export class LaunchUncertain extends Error {
  constructor(message: string, readonly row: LaunchRow) { super(message); }
}

/** A move not listed here never happens. A released launch is final; a new launch reserves a new row. */
const moves: Readonly<Record<LaunchState, readonly LaunchState[]>> = {
  reserved: ["starting", "uncertain"],
  starting: ["confirmed", "uncertain"],
  uncertain: ["confirmed", "released"],
  confirmed: ["released"],
  released: [],
};

export function canMove(from: LaunchState, to: LaunchState): boolean {
  return moves[from].includes(to);
}

/** Why a request cannot reserve, judged from the live server alone. Rows that block are the store's concern. */
export function liveConflict(request: LaunchRequest, server: LiveServer): string | undefined {
  if (server.agents.some((agent) => agent.name === request.session)) {
    return `A live agent named ${request.session} already exists; inspect it before launching`;
  }
  if (server.agents.some((agent) => agent.paneId === request.pane)) {
    return `Pane ${request.pane} already has a live agent; inspect it before launching`;
  }
  return undefined;
}

export function blockedBy(row: LaunchRow, request: { readonly session: string; readonly pane: string }): string {
  return row.session === request.session
    ? `The launch for ${row.session} is ${row.state}${row.detail ? ` (${row.detail})` : ""}; recover or release it before launching again`
    : `Pane ${request.pane} is held by the ${row.state} launch for ${row.session}; recover or release that launch first`;
}

export type Recovery =
  | { readonly kind: "adopt"; readonly paneId: string; readonly rename: boolean }
  | { readonly kind: "wait"; readonly reason: string };

/**
 * What to do with an uncertain launch, from the reserved pane alone. The name can be lost, so the pane decides:
 * an agent there with no name or the session's name is the launched agent. A different name is someone else.
 * An empty pane stays uncertain until a person says no agent started.
 */
export function recoveryFor(row: LaunchRow, server: LiveServer): Recovery {
  const agent = server.agents.find((candidate) => candidate.paneId === row.pane);
  if (!agent) return { kind: "wait", reason: `Pane ${row.pane} has no agent. If you are sure none started, release the launch` };
  if (agent.name === undefined || agent.name === row.session) return { kind: "adopt", paneId: agent.paneId, rename: agent.name === undefined };
  return { kind: "wait", reason: `Pane ${row.pane} holds an agent named ${agent.name}, not ${row.session}; inspect it` };
}
