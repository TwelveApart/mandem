/** @fileoverview Launch states, the moves between them, and the pure rules that keep one launch from becoming two. */
import { agentInPane, agentNamed, foreignNote, type LiveServer } from "./live-agents";

export const launchStates = ["starting", "confirmed", "uncertain", "released"] as const;
export type LaunchState = (typeof launchStates)[number];

/** What a caller asks for. Every field is explicit: Mandem has no default for any of them, and a request never carries a command. */
export interface LaunchRequest {
  readonly session: string;
  /** The stream the agent works on, which is also the launch's task: at most one launch is open for it. Mandem registers the session on it. */
  readonly stream: string;
  /** The name of a profile in the consumer's configuration. */
  readonly profile: string;
  readonly pane: string;
  readonly worktree: string;
  readonly briefFile: string;
  readonly role: string;
  /** Registration data, as for `mandem session register --data`. It must not carry a stream: the launch's stream is the request's. */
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
  readonly stream: string;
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

/** One registered session, as the registry holds it, however it was started. */
export interface Registration {
  readonly session: string;
  readonly stream?: string;
  readonly paneId?: string;
}

/** The way out for an agent that is finished, or is not the launched one. It is the same in every message. */
export function endAgentThenRelease(pane: string): string {
  return `end the agent in pane ${pane}, then release the launch`;
}

/**
 * The first registered session on the stream (or with the requested name) whose agent is live, as a refusal.
 * An agent in the registered pane counts unless another session's open launch holds that pane and the agent has
 * that launch's session name, which a confirmed launch gives it: then the registration is stale and the agent there
 * is not this session's. Any other agent there counts. A live agent with the session's name counts wherever it is. Both ways out are offered, because a stale registration can be right to refuse too.
 */
function registeredLive(registrations: readonly Registration[], server: LiveServer, open: readonly LaunchRow[]): string | undefined {
  for (const entry of registrations) {
    const on = entry.stream === undefined ? "" : ` on stream ${entry.stream}`;
    const inPane = entry.paneId === undefined ? undefined : agentInPane(server, entry.paneId);
    // An open launch on a pane vouches only for an agent that has the launch's own session name, which a confirmed launch gives it.
    const vouched = inPane !== undefined && open.some((launch) => launch.pane === entry.paneId && launch.session !== entry.session && inPane.name === launch.session);
    if (inPane && !vouched) {
      const who = inPane.name === undefined ? "with no name" : `named ${inPane.name}`;
      return `The session ${entry.session} is registered${on} to pane ${entry.paneId}, where a live agent ${who} is running. If it is ${entry.session}'s agent, end it in pane ${entry.paneId}; if the registration is stale, register ${entry.session} again with its correct pane or stream. Then launch again.${foreignNote(inPane)}`;
    }
    const named = agentNamed(server, entry.session);
    if (named) return `The session ${entry.session} is registered${on} and has a live agent named ${entry.session} in pane ${named.paneId}; end that agent in pane ${named.paneId}, or register ${entry.session} again with its correct pane or stream, then launch again.${foreignNote(named, "name")}`;
  }
  return undefined;
}

/**
 * Why a request must not reserve, judged from the live server, the pane and the registry alone. Open launches that
 * hold the stream, session, pane or worktree are the store's concern. The caller runs these before any row exists.
 */
export function refusalBeforeReserve(
  request: LaunchRequest,
  spec: Pick<LaunchSpec, "worktree">,
  server: LiveServer,
  pane: PaneFacts | undefined,
  registrations: readonly Registration[],
  open: readonly LaunchRow[] = [],
): string | undefined {
  if (server.unreadable && server.unreadable.length > 0) return unreadableMessage(server.unreadable);
  if (!pane) return `Pane ${request.pane} does not exist; the consumer creates the pane before it launches`;
  if (pane.folder !== undefined && pane.folder !== spec.worktree) {
    return `The folder of pane ${request.pane} is ${pane.folder}, not ${spec.worktree}; open the pane in the worktree before launching`;
  }
  const foreign = server.foreignPanes?.find((candidate) => candidate.paneId === request.pane);
  if (foreign) return `Pane ${request.pane} is labelled ${foreign.label}, which ${foreign.consumer === undefined ? "the unnamed consumer" : `the consumer ${foreign.consumer}`} owns, not this service; use another pane. If that consumer no longer runs, a person can relabel or close the pane in Herdr`;
  for (const [label, panes] of Object.entries(server.owned)) {
    if (label !== request.session && panes.includes(request.pane)) {
      return `Pane ${request.pane} is labelled for the session ${label}, so Mandem would name its agent ${label}, not ${request.session}; use another pane`;
    }
  }
  const sameName = agentNamed(server, request.session);
  if (sameName) {
    return `A live agent named ${request.session} already exists; inspect it before launching${foreignNote(sameName, "name") && "."}${foreignNote(sameName, "name")}`;
  }
  if (agentInPane(server, request.pane)) {
    return `Pane ${request.pane} already has a live agent; inspect it before launching`;
  }
  return registeredLive(registrations, server, open);
}

function unreadableMessage(unreadable: readonly string[]): string {
  return `Herdr's listing holds a record that cannot be read (${unreadable[0]}), so Mandem cannot tell whether an agent is running; fix the record, then try again`;
}

export function blockedBy(row: LaunchRow, request: { readonly session: string; readonly stream: string; readonly pane: string }): string {
  const detail = row.detail ? ` (${row.detail})` : "";
  const next = row.state === "uncertain" ? "recover or release it"
    : row.state === "confirmed" ? `if its work is finished, ${endAgentThenRelease(row.pane)}`
      : "wait for it to finish";
  if (row.session === request.session) return `The launch for ${row.session} is ${row.state}${detail}; ${next}`;
  const held = row.stream === request.stream ? `Stream ${request.stream}` : row.pane === request.pane ? `Pane ${request.pane}` : `Worktree ${row.worktree}`;
  return `${held} is held by the ${row.state} launch for ${row.session}${detail}; ${next}`;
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
  if (!agent) {
    const elsewhere = agentInPane(server, row.pane);
    // An agent in a pane that another consumer owns is not ours to adopt, and the pane is not empty.
    if (elsewhere) return { kind: "wait", reason: `Pane ${row.pane} holds a live agent, so it is not empty and this service cannot adopt it.${foreignNote(elsewhere)}, then recover again` };
    return { kind: "wait", empty: true, reason: `Pane ${row.pane} has no agent` };
  }
  if (agent.name !== undefined && agent.name !== row.session) {
    return { kind: "wait", reason: `Pane ${row.pane} holds an agent named ${agent.name}, not ${row.session}, so it is not the one this launch started; ${endAgentThenRelease(row.pane)}` };
  }
  if (agent.kind !== row.kind) {
    return { kind: "wait", reason: `Pane ${row.pane} holds a ${agent.kind ?? "unknown"} agent, not ${row.kind}, so it is not the one this launch started; ${endAgentThenRelease(row.pane)}` };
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
  if (server.unreadable && server.unreadable.length > 0) return unreadableMessage(server.unreadable);
  const deadline = Date.parse(row.deadlineAt);
  if (row.state === "uncertain" && now.getTime() < deadline) {
    return `The launch for ${row.session} cannot be released before ${row.deadlineAt}: its start may still be running, and an empty pane proves nothing yet`;
  }
  const inPane = agentInPane(server, row.pane);
  if (inPane) {
    return `An agent is running in pane ${row.pane}; recover the launch if it is the launched agent, otherwise ${endAgentThenRelease(row.pane)}.${foreignNote(inPane)}`;
  }
  const named = agentNamed(server, row.session);
  if (named) return `A live agent named ${row.session} is running in pane ${named.paneId}, not in the launch's pane; ${endAgentThenRelease(named.paneId)}.${foreignNote(named, "name")}`;
  return undefined;
}
