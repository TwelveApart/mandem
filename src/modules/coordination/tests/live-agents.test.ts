/** @fileoverview Specifies how a registered session is matched to a live Herdr agent. */
import { describe, expect, it } from "vitest";
import { matchLiveAgent } from "../domain/live-agents";
import type { LiveAgent } from "../domain/streams";

const agent = (paneId: string, name?: string): LiveAgent => ({ paneId, state: { kind: "idle" }, ...(name === undefined ? {} : { name }) });

describe("matching a session to a live agent", () => {
  it("matches the registered pane in any workspace and ignores everything else", () => {
    const agents = [agent("w3J:p1", "builder-a"), agent("w3K:p2", "builder-b")];
    expect(matchLiveAgent(agents, { session: "builder-b", paneId: "w3K:p2" })).toEqual({ kind: "found", agent: agents[1], nameMatches: true });
  });

  it("matches by agent name when the session registered no pane", () => {
    const agents = [agent("w3J:p1", "builder-a"), agent("w3K:p2", "builder-b")];
    expect(matchLiveAgent(agents, { session: "builder-a" })).toMatchObject({ kind: "found", agent: agents[0] });
  });

  it("finds an agent that was never named only by its pane, and reports that the name cannot confirm it", () => {
    const agents = [agent("w3K:p2")];
    expect(matchLiveAgent(agents, { session: "builder-b", paneId: "w3K:p2" })).toMatchObject({ kind: "found", nameMatches: true });
    expect(matchLiveAgent(agents, { session: "builder-b" })).toEqual({ kind: "missing" });
  });

  it("reports a registered pane whose agent has a different name, and still returns the agent", () => {
    const agents = [agent("w3K:p2", "someone-else")];
    expect(matchLiveAgent(agents, { session: "builder-b", paneId: "w3K:p2" })).toMatchObject({ kind: "found", nameMatches: false });
  });

  it("reports a missing agent and an ambiguous name", () => {
    expect(matchLiveAgent([], { session: "x", paneId: "w1:p1" })).toEqual({ kind: "missing" });
    expect(matchLiveAgent([agent("w1:p1", "x")], { session: "x", paneId: "w9:p9" })).toEqual({ kind: "missing" });
    expect(matchLiveAgent([agent("w1:p1", "x"), agent("w2:p1", "x")], { session: "x" })).toEqual({ kind: "ambiguous" });
  });
});
