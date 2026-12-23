/** @fileoverview Launch states, the moves between them, and the pure rules that keep one launch from becoming two. */
import type { LiveServer } from "./live-agents";

export const launchStates = ["reserved", "starting", "confirmed", "uncertain", "released"] as const;
export type LaunchState = (typeof launchStates)[number];

/** What a caller asks for. Every field is explicit: Mandem has no default for any of them, and a request never carries a command. */
export interface LaunchRequest {
  readonly session: string;
  /** The task the agent works on, such as a stream. At most one launch is open for a task. */
  readonly task: string;
  /** The name of a profile in the consumer's configuration. */
  readonly profile: string;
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
  /** Extra time after the timeout during which a start may still produce an agent. */
  readonly marginMs: number;
  /** The worktree as the configuration resolved it, to compare with the pane's folder. */
  readonly worktree: string;
}

export interface NewLaunch {
  readonly session: string;
  readonly task: string;
  readonly profile: string;
  readonly pane: string;
  readonly worktree: string;
  readonly briefFile: string;
  readonly kind: string;
  readonly role: string;
  readonly data?: Record<string, unknown>;
  readonly reservedAt: string;
  /** Until this time an empty pane proves nothing: the start may still be running, or about to finish. */
  readonly deadlineAt: string;
}

export interface LaunchRow extends NewLaunch {
  readonly id: number;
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

/** Herdr's own rule for an agent name. A longer or different name would be reserved, fail to start, and need a release. */
export function sessionNameProblem(name: string): string | undefined {
  return /^[a-z][a-z0-9_-]{0,31}$/u.test(name) ? undefined
    : `The session name ${JSON.stringify(name)} is not a Herdr agent name: use a lowercase letter, then up to 31 lowercase letters, digits, "_" or "-"`;
}

/** What Mandem knows about the pane before it starts anything in it. */
export interface PaneFacts {
  readonly folder?: string;
}

/**
 * Why a request must not reserve, judged from the live server, the pane and the registry alone. Open launches that
 * hold the task, session or pane are the store's concern. The caller runs these before any row exists.
 */
export function refusalBeforeReserve(
  request: LaunchRequest,
  spec: Pick<LaunchSpec, "worktree">,
  server: LiveServer,
  pane: PaneFacts | undefined,
  registeredPane: string | undefined,
): string | undefined {
  if (!pane) return `Pane ${request.pane} does not exist; the consumer creates the pane before it launches`;
  if (pane.folder !== undefined && pane.folder !== spec.worktree) {
    return `The folder of pane ${request.pane} is ${pane.folder}, not ${spec.worktree}; open the pane in the worktree before launching`;
  }
  for (const [label, panes] of Object.entries(server.owned)) {
    if (label !== request.session && panes.includes(request.pane)) {
      return `Pane ${request.pane} is labelled mandem:${label}, so Herdr would name its agent ${label}, not ${request.session}; use another pane`;
    }
  }
  if (server.agents.some((agent) => agent.name === request.session)) {
    return `A live agent named ${request.session} already exists; inspect it before launching`;
  }
  if (server.agents.some((agent) => agent.paneId === request.pane)) {
    return `Pane ${request.pane} already has a live agent; inspect it before launching`;
  }
  if (registeredPane && server.agents.some((agent) => agent.paneId === registeredPane)) {
    return `The session ${request.session} is registered to pane ${registeredPane}, which has a live agent; that agent is running, whatever its name`;
  }
  return undefined;
}

export function blockedBy(row: LaunchRow, request: { readonly session: string; readonly task: string; readonly pane: string }): string {
  const detail = row.detail ? ` (${row.detail})` : "";
  if (row.session === request.session) return `The launch for ${row.session} is ${row.state}${detail}; recover or release it before launching again`;
  if (row.task === request.task) return `The task ${request.task} is held by the ${row.state} launch for ${row.session}${detail}; recover or release that launch first`;
  return `Pane ${request.pane} is held by the ${row.state} launch for ${row.session}${detail}; recover or release that launch first`;
}

function ready(agent: { readonly state: { readonly kind: string } }): boolean {
  return agent.state.kind === "idle" || agent.state.kind === "working" || agent.state.kind === "done";
}

export type Recovery =
  | { readonly kind: "adopt"; readonly paneId: string; readonly rename: boolean }
  | { readonly kind: "wait"; readonly reason: string; readonly empty?: boolean };

/**
 * What to do with a launch whose agent is not yet confirmed, from the reserved pane alone. The name can be lost, so
 * the pane decides. The agent there is the launched one only when it has no name or the session's name, is of the
 * recorded kind, and is ready. A blocked agent waits for a person. An empty pane stays uncertain.
 */
export function recoveryFor(row: LaunchRow, server: LiveServer): Recovery {
  const agent = server.agents.find((candidate) => candidate.paneId === row.pane);
  if (!agent) return { kind: "wait", empty: true, reason: `Pane ${row.pane} has no agent` };
  if (agent.name !== undefined && agent.name !== row.session) {
    return { kind: "wait", reason: `Pane ${row.pane} holds an agent named ${agent.name}, not ${row.session}; inspect it` };
  }
  if (agent.kind !== row.kind) {
    return { kind: "wait", reason: `Pane ${row.pane} holds a ${agent.kind ?? "unknown"} agent, not ${row.kind}, so it is not the one this launch started; inspect it` };
  }
  if (agent.state.kind === "blocked") {
    return { kind: "wait", reason: `The agent in pane ${row.pane} is waiting for an answer; a person must answer it in that pane, then recover again` };
  }
  if (!ready(agent)) {
    return { kind: "wait", reason: `The agent in pane ${row.pane} is not ready (its state is ${agent.state.kind}); look at the pane, then recover again` };
  }
  return { kind: "adopt", paneId: agent.paneId, rename: agent.name === undefined };
}

/** Why a launch cannot be released now, or undefined when it can. */
export function releaseProblem(row: LaunchRow, server: LiveServer, now: Date): string | undefined {
  const deadline = Date.parse(row.deadlineAt);
  if (row.state === "uncertain" && now.getTime() < deadline) {
    return `The launch for ${row.session} cannot be released before ${row.deadlineAt}: its start may still be running, and an empty pane proves nothing yet`;
  }
  if (server.agents.some((agent) => agent.paneId === row.pane)) {
    return `An agent is running in pane ${row.pane}; recover the launch instead of releasing it`;
  }
  const named = server.agents.find((agent) => agent.name === row.session);
  if (named) return `A live agent named ${row.session} is running in pane ${named.paneId}, not in the launch's pane; the pane may have moved. Inspect it before releasing`;
  return undefined;
}
