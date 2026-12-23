/** @fileoverview The one rule that matches a registered session to a live Herdr agent in any workspace. */
import type { LiveAgent } from "./streams";

export type AgentMatch =
  | { readonly kind: "found"; readonly agent: LiveAgent; readonly nameMatches: boolean }
  | { readonly kind: "missing" }
  | { readonly kind: "ambiguous" };

/**
 * A session registered with a pane matches the live agent in that pane. A session registered without one
 * matches the live agent with the same name. Herdr never reuses a closed pane ID, so a stale pane ID is
 * missing, not another agent. `nameMatches` is false when the agent has a name that differs from the
 * session name: the stream monitor treats that as an identity mismatch, and a wake follows the pane the
 * session registered.
 */
export function matchLiveAgent(agents: readonly LiveAgent[], session: { readonly session: string; readonly paneId?: string }): AgentMatch {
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
 *    owned `mandem:` label in place of the provider name. None or two is a failure.
 * 3. Not registered, with an owned pane: the agent in that pane. A shared label or a pane whose agent has
 *    exited is a failure.
 * 4. Not registered, no owned pane: none. A live agent that merely has the name is never prompted.
 *
 * `agents` and `owned` come from the whole Herdr server, and nothing in them but the entries named by
 * these cases can change the answer.
 */
export function wakeRoute(input: {
  readonly session: string;
  readonly registered: boolean;
  readonly paneId?: string;
  readonly agents: readonly LiveAgent[];
  readonly owned: Readonly<Record<string, readonly string[]>>;
}): WakeRoute {
  const { session, agents } = input;
  const ownedPanes = input.owned[session] ?? [];
  if (input.registered && input.paneId) {
    const agent = agents.find((candidate) => candidate.paneId === input.paneId);
    return agent ? { kind: "wake", paneId: agent.paneId }
      : { kind: "fail", reason: `Registered Herdr pane ${input.paneId} is not a live agent; register the session again with --pane` };
  }
  if (input.registered) {
    const match = matchLiveAgent(agents, { session });
    if (match.kind === "found") return { kind: "wake", paneId: match.agent.paneId };
    return { kind: "fail", reason: match.kind === "ambiguous" ? ambiguous(session)
      : "No live Herdr agent has the name of this registered session; name the agent after the session or register --pane" };
  }
  if (ownedPanes.length > 1) return { kind: "fail", reason: ambiguous(session) };
  const [pane] = ownedPanes;
  if (!pane) return { kind: "none" };
  const agent = agents.find((candidate) => candidate.paneId === pane);
  return agent ? { kind: "wake", paneId: agent.paneId } : { kind: "fail", reason: `The owned Herdr pane ${pane} has no live agent` };
}

function ambiguous(session: string): string {
  return `More than one live Herdr agent is named ${session}; rename one so a wake reaches the right agent`;
}
