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
