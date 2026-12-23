/** @fileoverview Specifies how a registered session is matched to a live Herdr agent. */
import { describe, expect, it } from "vitest";
import { matchLiveAgent, wakeRoute } from "../domain/live-agents";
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

  it("is ambiguous when two owned panes share the session's label, even if only one agent has the name", () => {
    const agents = [agent("w3:p1", "eng")];
    const owned = { eng: ["w8:p1", "w9:p1"] };
    expect(matchLiveAgent(agents, { session: "eng" }, owned)).toEqual({ kind: "ambiguous", duplicateLabel: "eng" });
    expect(matchLiveAgent(agents, { session: "eng", paneId: "w3:p1" }, owned)).toMatchObject({ kind: "found" });
  });
});

describe("where a wake goes", () => {
  const agents = [agent("w1:p1", "eng"), agent("w2:p1", "personal"), agent("w3:p1", "owned-agent"), agent("w3:p2")];
  const route = (input: { session: string; registered?: boolean; urgent?: boolean; paneId?: string; owned?: Record<string, string[]>; agents?: LiveAgent[] }) =>
    wakeRoute({ session: input.session, registered: input.registered ?? false, urgent: input.urgent ?? false, ...(input.paneId ? { paneId: input.paneId } : {}), agents: input.agents ?? agents, owned: input.owned ?? {} });

  it("registered with a pane: wakes that pane's agent whatever its name, and fails when the pane is not live", () => {
    expect(route({ session: "eng", registered: true, paneId: "w1:p1" })).toEqual({ kind: "wake", paneId: "w1:p1" });
    expect(route({ session: "eng", registered: true, paneId: "w3:p2" })).toEqual({ kind: "wake", paneId: "w3:p2" });
    expect(route({ session: "eng", registered: true, paneId: "w1:p9" })).toMatchObject({ kind: "fail", reason: expect.stringContaining("w1:p9 is not a live agent") });
  });

  it("registered without a pane: wakes the one live agent with that name, and fails on none or two", () => {
    expect(route({ session: "eng", registered: true })).toEqual({ kind: "wake", paneId: "w1:p1" });
    expect(route({ session: "ghost", registered: true, urgent: true })).toMatchObject({ kind: "fail", reason: expect.stringContaining("No live Herdr agent has the name") });
    const twins = [agent("w1:p1", "eng"), agent("w2:p1", "eng")];
    expect(route({ session: "eng", registered: true, agents: twins })).toMatchObject({ kind: "fail", reason: expect.stringContaining("More than one") });
  });

  it("registered without a pane and without a live agent: an ordinary message wakes nobody and is not a failure", () => {
    expect(route({ session: "poller", registered: true })).toEqual({ kind: "none" });
    expect(route({ session: "poller", registered: true, urgent: true })).toMatchObject({ kind: "fail" });
  });

  it("a shared owned label is ambiguous for the session, names the label, and beats a live agent with that name", () => {
    const owned = { eng: ["w8:p1", "w9:p1"] };
    const result = route({ session: "eng", registered: true, owned, agents: [agent("w3:p1", "eng")] });
    expect(result).toMatchObject({ kind: "fail", reason: expect.stringContaining("mandem:eng") });
  });

  it("owned label only: wakes the agent in the labelled pane, fails when it has exited or the label is shared, and ignores agent names", () => {
    expect(route({ session: "lab", owned: { lab: ["w3:p2"] } })).toEqual({ kind: "wake", paneId: "w3:p2" });
    expect(route({ session: "lab", owned: { lab: ["w9:p9"] } })).toMatchObject({ kind: "fail", reason: expect.stringContaining("has no live agent") });
    expect(route({ session: "lab", owned: { lab: ["w3:p2", "w1:p1"] } })).toMatchObject({ kind: "fail", reason: expect.stringContaining("More than one") });
    expect(route({ session: "personal" })).toEqual({ kind: "none" });
  });

  it("unknown: nothing happens and nothing is reported, even when a live agent has the name", () => {
    expect(route({ session: "personal" })).toEqual({ kind: "none" });
    expect(route({ session: "nobody", owned: { other: ["w1:p1"] } })).toEqual({ kind: "none" });
  });

  it("a registered session with an owned pane whose agent exited is reported as missing", () => {
    expect(route({ session: "eng2", registered: true, owned: { eng2: ["w9:p9"] } })).toMatchObject({ kind: "fail" });
  });
});
