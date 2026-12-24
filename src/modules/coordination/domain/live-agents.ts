/** @fileoverview The one rule that matches a registered session to a live Herdr agent in any workspace. */
import { labelFor } from "./pane-labels";
import type { LiveAgent } from "./streams";

/**
 * What Mandem reads from one Herdr server. The listing answers two questions, and each has its own names:
 *
 * - "May I act on this agent?" (wake, stall and claim checks, name matching for those): `agents`, which holds only
 *   the agents outside another consumer's pane.
 * - "Could an agent be running here?" (launch, recover, release, the registered-session check): `agentInPane` and
 *   `agentNamed`, which also see the foreign agents. A foreign agent is not ours to act on, and is still running.
 */
export interface LiveServer {
  /** Agents this service may act on: not those in a pane another consumer owns. */
  readonly agents: readonly LiveAgent[];
  /** Panes labelled `mandem:LABEL`. More than one pane for a label means that label is shared. */
  readonly owned: Readonly<Record<string, readonly string[]>>;
  /**
   * Agents in panes that another consumer's label owns. They are not this service's: a wake, a kill, a stall check
   * and a name match skip them. Their names still count for one thing, because Herdr's names are unique on a server.
   */
  readonly foreign?: readonly ForeignAgent[];
  /** Panes another consumer's label owns, with or without an agent. A launch never uses one. */
  readonly foreignPanes?: readonly ForeignPane[];
  /** The consumer this server was read for, so a message can name the label the service really uses. */
  readonly consumer?: string;
  /**
   * Records in the listing that could not be read and were skipped, one message each. Wakes ignore them. A launch or a
   * release must not, because a skipped record could be the agent that decides the answer. Absent means none.
   */
  readonly unreadable?: readonly string[];
}

export interface ForeignAgent {
  readonly paneId: string;
  /** The pane's label, as Herdr has it. */
  readonly label: string;
  readonly consumer?: string;
  readonly name?: string;
}

export interface ForeignPane {
  readonly paneId: string;
  readonly label: string;
  readonly consumer?: string;
}

/** An agent that could be running, whoever owns its pane. `label` is present only for an agent in another consumer's pane. */
export interface PresentAgent {
  readonly paneId: string;
  readonly name?: string;
  readonly label?: string;
}

/** The agent in a pane, of any owner. Use it where the question is whether something could be running there. */
export function agentInPane(server: LiveServer, paneId: string): PresentAgent | undefined {
  const own = server.agents.find((agent) => agent.paneId === paneId);
  if (own) return { paneId, ...(own.name === undefined ? {} : { name: own.name }) };
  const other = server.foreign?.find((agent) => agent.paneId === paneId);
  return other ? { paneId, label: other.label, ...(other.name === undefined ? {} : { name: other.name }) } : undefined;
}

/** The first agent with this name, of any owner. */
export function agentNamed(server: LiveServer, name: string): PresentAgent | undefined {
  const own = server.agents.find((agent) => agent.name === name);
  if (own) return { paneId: own.paneId, name };
  const other = server.foreign?.find((agent) => agent.name === name);
  return other ? { paneId: other.paneId, name, label: other.label } : undefined;
}

/**
 * The way out for an agent in another consumer's pane. When the pane blocks, a person relabels the pane or ends the
 * agent. When the agent's name blocks, relabelling does nothing: the agent is renamed or ended.
 */
export function foreignNote(agent: PresentAgent, blocker: "pane" | "name" = "pane"): string {
  if (agent.label === undefined) return "";
  return ` The pane is labelled ${agent.label}, which this service does not own: ${blocker === "pane" ? "relabel the pane in Herdr, or end the agent" : "rename or end the agent"}`;
}

export type AgentMatch =
  | { readonly kind: "found"; readonly agent: LiveAgent; readonly nameMatches: boolean }
  | { readonly kind: "missing" }
  | { readonly kind: "ambiguous"; readonly duplicateLabel?: string };

/**
 * A session registered with a pane matches the live agent in that pane. A session registered without one
 * matches the live agent with the same name. A stale pane ID is missing, not another agent, because Herdr was not seen to reuse a pane ID
 * (observed, not promised: see the plan). `nameMatches` is false when the agent has a name that differs from the
 * session name: the stream monitor treats that as an identity mismatch, and a wake follows the pane the
 * session registered. A session without a registered pane is ambiguous when two owned panes share its
 * label, whatever else is named like it.
 */
export function matchLiveAgent(
  agents: readonly LiveAgent[],
  session: { readonly session: string; readonly paneId?: string },
  owned: LiveServer["owned"] = {},
): AgentMatch {
  if (!session.paneId && (owned[session.session]?.length ?? 0) > 1) return { kind: "ambiguous", duplicateLabel: session.session };
  const candidates = agents.filter((agent) => (session.paneId ? agent.paneId === session.paneId : agent.name === session.session));
  if (candidates.length > 1) return { kind: "ambiguous" };
  const [agent] = candidates;
  if (!agent) return { kind: "missing" };
  return { kind: "found", agent, nameMatches: !agent.name || agent.name === session.session };
}

export type WakeRoute =
  | { readonly kind: "wake"; readonly paneId: string }
  | { readonly kind: "fail"; readonly reason: string }
  | { readonly kind: "none" };

/**
 * Decides where a message on `session:NAME` is delivered, from four cases and nothing else:
 *
 * 1. Registered with a pane: the agent in that pane, whatever its name. The registration is trusted, so
 *    a different agent started in that pane is prompted; the stream monitor reports that mismatch.
 *    A pane that is not a live agent is a failure.
 * 2. Registered without a pane: the one live agent named like the session. Agent names already carry an
 *    owned `mandem:` label in place of the provider name. Two, or two owned panes with the label, is a
 *    failure. None is a failure only for an urgent message or when an owned pane has lost its agent;
 *    a session that only polls its inbox is not failing when nobody is there to wake.
 * 3. Not registered, with an owned pane: the agent in that pane. A shared label or a pane whose agent has
 *    exited is a failure.
 * 4. Not registered, no owned pane: none. A live agent that merely has the name is never prompted.
 *
 * `agents` and `owned` come from the whole Herdr server, and nothing in them but the entries named by
 * these cases can change the answer.
 */
export function wakeRoute(input: LiveServer & {
  readonly session: string;
  readonly registered: boolean;
  /** True for a `stream.need` message, which must reach someone or be reported. */
  readonly urgent: boolean;
  readonly paneId?: string;
}): WakeRoute {
  const { session, agents } = input;
  const ownedPanes = input.owned[session] ?? [];
  if (input.registered && input.paneId) {
    const agent = agents.find((candidate) => candidate.paneId === input.paneId);
    if (agent) return { kind: "wake", paneId: agent.paneId };
    const foreign = input.foreignPanes?.find((pane) => pane.paneId === input.paneId);
    return { kind: "fail", reason: foreign
      ? `Registered Herdr pane ${input.paneId} is labelled ${foreign.label}, which another consumer owns; register the session again with its own pane`
      : `Registered Herdr pane ${input.paneId} is not a live agent; register the session again with --pane` };
  }
  if (input.registered) {
    const match = matchLiveAgent(agents, { session }, input.owned);
    if (match.kind === "found") return { kind: "wake", paneId: match.agent.paneId };
    if (match.kind === "ambiguous") return { kind: "fail", reason: match.duplicateLabel ? sharedLabel(match.duplicateLabel, input.consumer) : ambiguous(session) };
    if (!input.urgent && ownedPanes.length === 0) return { kind: "none" };
    return { kind: "fail", reason: "No live Herdr agent has the name of this registered session; name the agent after the session or register --pane" };
  }
  if (ownedPanes.length > 1) return { kind: "fail", reason: sharedLabel(session, input.consumer) };
  const [pane] = ownedPanes;
  if (!pane) return { kind: "none" };
  const agent = agents.find((candidate) => candidate.paneId === pane);
  return agent ? { kind: "wake", paneId: agent.paneId } : { kind: "fail", reason: `The owned Herdr pane ${pane} has no live agent` };
}

function sharedLabel(label: string, consumer?: string): string {
  return `More than one owned Herdr pane is labelled ${labelFor(label, consumer)}; close or relabel the extra panes so a wake reaches the right agent`;
}

function ambiguous(session: string): string {
  return `More than one live Herdr agent is named ${session}; rename one so a wake reaches the right agent`;
}
