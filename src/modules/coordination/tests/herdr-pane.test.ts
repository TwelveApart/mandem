/** @fileoverview Herdr adapter contract against a fake that returns real Herdr response shapes. */
import { describe, expect, it } from "vitest";
import { createHerdrPaneIo } from "../infrastructure/herdr-pane";
import { fakeHerdr, type FakeAgent } from "./fakes/herdr";

const claude = (paneId: string, extra: Partial<FakeAgent> = {}): FakeAgent => ({ paneId, kind: "claude", status: "idle", ...extra });
const codex = (paneId: string, extra: Partial<FakeAgent> = {}): FakeAgent => ({ paneId, kind: "codex", status: "working", ...extra });

describe("Herdr panes", () => {
  it("reuses live labeled panes, refreshes snapshots after restart, and kills only owned panes", async () => {
    const fake = fakeHerdr([claude("w1:p1", { label: "user-pane", name: "user-agent" })]);
    const io = createHerdrPaneIo({ parentPaneId: "w1:p1", run: fake.run });
    const request = { window: "agents" as const, label: "engineer", command: "printf ready", cwd: "/tmp/space dir", fresh: false };
    const first = await io.launchPane(request);
    expect(await io.launchPane(request)).toBe(first);
    const restored = createHerdrPaneIo({ parentPaneId: "w1:p1", run: fake.run });
    expect(restored.readMap()).toEqual({ engineer: first });
    await restored.killPane("user-pane");
    expect(fake.closed).toEqual([]);
    const second = await io.launchPane({ ...request, fresh: true });
    expect(second).not.toBe(first);
    expect(fake.closed).toEqual([first]);
    await restored.wake("w1:p1", "session:engineer", "7");
    await restored.killPane("engineer");
    await restored.killPane("engineer");
    expect(restored.readMap()).toEqual({});
    expect(fake.calls).toContainEqual(["pane", "split", "w1:p1", "--direction", "down", "--cwd", "/tmp/space dir", "--no-focus"]);
    expect(fake.prompts).toEqual([{ target: "w1:p1", text: "Mandem message 7 is waiting on session:engineer. Read and acknowledge it through mandem msg inbox/ack." }]);
  });

  it("cleans up a newly split pane when launch fails", async () => {
    const fake = fakeHerdr([claude("w1:p1")]);
    const failing = (args: string[]): unknown => {
      if (args[1] === "run") throw new Error("shell unavailable");
      return fake.run(args);
    };
    const io = createHerdrPaneIo({ parentPaneId: "w1:p1", run: failing });
    await expect(io.launchPane({ window: "agents", label: "broken", command: "bad", fresh: true })).rejects.toThrow("shell unavailable");
    expect(io.readMap()).toEqual({});
    expect(fake.closed).toHaveLength(1);
  });

  it("rejects malformed Herdr responses rather than guessing pane IDs", () => {
    const io = createHerdrPaneIo({ parentPaneId: "w1:p1", run: () => ({ result: {} }) });
    expect(() => io.readMap()).toThrow("Herdr");
  });

  it("says why it cannot launch when it has no parent pane, and still reads and kills", async () => {
    const fake = fakeHerdr([claude("w2:p1")], [{ paneId: "w2:p2", label: "mandem:engineer" }]);
    const io = createHerdrPaneIo({ run: fake.run });
    await expect(io.launchPane({ window: "agents", label: "new", command: "x", fresh: true })).rejects.toThrow(/parent pane/u);
    expect(io.readMap()).toEqual({ engineer: "w2:p2" });
    await io.killPane("engineer");
    expect(fake.closed).toEqual(["w2:p2"]);
  });
});

describe("Herdr in every workspace", () => {
  const world = () => fakeHerdr(
    [
      claude("w3J:p1", { name: "builder-a", status: "working" }),
      codex("w3K:p2", { name: "builder-b" }),
      claude("w3M:p2", { name: "provider-name", label: "mandem:builder-c", status: "blocked" }),
      claude("w3N:p1", { status: "done" }),
      codex("w3P:p1", { name: "weird", status: "unknown" }),
    ],
    [{ paneId: "w3J:p4" }, { paneId: "w3X:p1", label: "someone-elses-label" }],
  );

  it("reads agents of every workspace, whatever the agent kind or state, and prefers an owned label as the name", async () => {
    const fake = world();
    const io = createHerdrPaneIo({ run: fake.run, runAsync: fake.runAsync });
    expect((await io.readServer()).agents).toEqual([
      { paneId: "w3J:p1", kind: "claude", name: "builder-a", state: { kind: "working" } },
      { paneId: "w3K:p2", kind: "codex", name: "builder-b", state: { kind: "working" } },
      { paneId: "w3M:p2", kind: "claude", name: "builder-c", state: { kind: "blocked" } },
      { paneId: "w3N:p1", kind: "claude", state: { kind: "done" } },
      { paneId: "w3P:p1", kind: "codex", name: "weird", state: { kind: "unknown", raw: "unknown" } },
    ]);
    expect(fake.calls.filter((call) => call.includes("--workspace"))).toEqual([]);
  });

  it("names an agent after the label of its pane even when another pane shares the label", async () => {
    const fake = fakeHerdr([claude("w8:p1", { name: "provider-a", label: "mandem:eng" }), claude("w9:p1", { name: "provider-b", label: "mandem:eng" })]);
    const { agents } = await createHerdrPaneIo({ run: fake.run, runAsync: fake.runAsync }).readServer();
    expect(agents.map((agent) => agent.name)).toEqual(["eng", "eng"]);
  });

  it("finds owned panes in every workspace and closes only those", async () => {
    const fake = world();
    const io = createHerdrPaneIo({ run: fake.run });
    expect(io.readMap()).toEqual({ "builder-c": "w3M:p2" });
    await io.killPane("someone-elses-label");
    await io.killPane("builder-a");
    expect(fake.closed).toEqual([]);
    await io.killPane("builder-c");
    expect(fake.closed).toEqual(["w3M:p2"]);
  });

  it("treats only a duplicated label as ambiguous: reading still works, and launching or killing that label fails", async () => {
    const fake = fakeHerdr([claude("w1:p1", { name: "eng" }), claude("w8:p1", { label: "mandem:dup" }), claude("w9:p1", { label: "mandem:dup" }), claude("w2:p1", { label: "mandem:fine" })]);
    const io = createHerdrPaneIo({ parentPaneId: "w1:p1", run: fake.run, runAsync: fake.runAsync, onProblems: () => undefined });
    const server = await io.readServer();
    expect(server.owned).toEqual({ dup: ["w8:p1", "w9:p1"], fine: ["w2:p1"] });
    expect(server.agents.map((agent) => agent.paneId)).toHaveLength(4);
    expect(io.readMap()).toEqual({ fine: "w2:p1" });
    await expect(io.killPane("dup")).rejects.toThrow(/Duplicate Herdr pane label: dup/u);
    await expect(io.launchPane({ window: "agents", label: "dup", command: "x", fresh: true })).rejects.toThrow(/Duplicate Herdr pane label: dup/u);
    expect(fake.closed).toEqual([]);
  });

  it("skips and reports a blank owned label and records it cannot read, without failing the rest", async () => {
    const problems: string[] = [];
    const listings: string[][] = [];
    const fake = fakeHerdr([claude("w1:p1", { name: "eng" }), claude("w5:p1", { label: "mandem: " })], [], {
      panes: [{ pane_id: 7 }, "junk"],
      agents: [{ pane_id: "w6:p1" }, { pane_id: "w6:p2", agent_status: "idle", name: "" }],
    });
    const io = createHerdrPaneIo({ run: fake.run, runAsync: fake.runAsync, onProblems: (report) => { listings.push([...report.panes, ...(report.agents ?? [])]); problems.push(...report.panes, ...(report.agents ?? [])); } });
    const server = await io.readServer();
    expect(server.owned).toEqual({});
    expect(server.agents.map((agent) => agent.paneId)).toEqual(["w1:p1", "w5:p1"]);
    expect(problems.join("\n")).toMatch(/blank/u);
    expect(problems.length).toBe(5);
    expect(listings).toHaveLength(1);
    expect(io.readMap()).toEqual({});
  });
});
