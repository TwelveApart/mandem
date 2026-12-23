/** @fileoverview Wakes and stall checks reach registered sessions in every Herdr workspace. */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startCoordinationServer } from "../api/composition";
import { parseStreamReport } from "../domain/stream-values";
import { fakeHerdr, type FakeAgent } from "./fakes/herdr";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function service(agents: readonly FakeAgent[], plain: readonly { paneId: string; label?: string }[] = [], malformed: { agents?: readonly unknown[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mandem-any-workspace-"));
  const herdr = fakeHerdr(agents, plain, malformed);
  const server = startCoordinationServer({ databasePath: join(dir, "coord.sqlite"), port: 0, herdr: { run: herdr.run, runAsync: herdr.runAsync } });
  cleanup.push(async () => { await server.stop(); rmSync(dir, { recursive: true, force: true }); });
  const post = (path: string, body: unknown) => fetch(server.url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const health = async (): Promise<Record<string, unknown>> => (await (await fetch(server.url + "/health")).json()) as Record<string, unknown>;
  const send = async (session: string, type = "handoff") => expect((await post("/messages", { topic: `session:${session}`, type, subject: "#64", sender: "orchestrator" })).status).toBe(201);
  async function settle(until: () => boolean): Promise<void> {
    const deadline = Date.now() + 2000;
    while (!until() && Date.now() < deadline) await Bun.sleep(10);
  }
  return { herdr, post, health, send, settle, server };
}

const builder = (paneId: string, name: string, kind: "claude" | "codex"): FakeAgent => ({ paneId, kind, status: "working", name });

test("a wake reaches a Claude and a Codex builder in other workspaces, by registered pane and by name", async () => {
  const f = service([builder("w3J:p1", "builder-a", "claude"), builder("w3K:p2", "builder-b", "codex"), builder("w3M:p2", "builder-c", "claude")]);
  await f.post("/sessions/register", { session: "builder-a", role: "engineer", data: { herdrPaneId: "w3J:p1" } });
  await f.post("/sessions/register", { session: "builder-b", role: "engineer" });
  await f.send("builder-a");
  await f.send("builder-b");
  await f.settle(() => f.herdr.prompts.length === 2);
  expect(f.herdr.prompts.map((prompt) => prompt.target).sort()).toEqual(["w3J:p1", "w3K:p2"]);
  expect((await f.health()).wakeFailures).toBe(0);
});

test("a wake to a stale registered pane fails, names the session, and keeps the message", async () => {
  const f = service([builder("w3J:p1", "builder-a", "claude")]);
  await f.post("/sessions/register", { session: "builder-a", role: "engineer", data: { herdrPaneId: "w3J:p9" } });
  await f.send("builder-a");
  await f.settle(() => false);
  const health = await f.health();
  expect(health.wakeFailures).toBe(1);
  expect(String(health.lastWakeError)).toContain("w3J:p9 is not a live agent");
  expect(f.herdr.prompts).toEqual([]);
  const inbox = (await (await fetch(f.server.url + "/messages?topic=session:builder-a")).json()) as unknown[];
  expect(inbox).toHaveLength(1);
});

test("two live agents with one name make a wake fail instead of picking one", async () => {
  const f = service([builder("w3J:p1", "twin", "claude"), builder("w3K:p1", "twin", "codex")]);
  await f.post("/sessions/register", { session: "twin", role: "engineer" });
  await f.send("twin", "stream.need");
  await f.settle(() => false);
  expect(String((await f.health()).lastWakeError)).toContain("More than one live Herdr agent is named twin");
  expect(f.herdr.prompts).toEqual([]);
});

test("stall checks see every session whatever its workspace", async () => {
  const f = service([builder("w3J:p1", "builder-a", "claude"), { ...builder("w3K:p2", "builder-b", "codex"), status: "idle" }]);
  await f.post("/sessions/register", { session: "builder-a", role: "engineer", data: { herdrPaneId: "w3J:p1", stream: "issue:1", ownerRole: "orchestrator" } });
  await f.post("/sessions/register", { session: "builder-b", role: "engineer", data: { stream: "issue:2", ownerRole: "orchestrator" } });
  const report = parseStreamReport(await (await f.post("/streams/check", { idleMinutes: 3 })).json());
  expect(report.diagnostics.filter((line) => line.includes("Herdr state"))).toEqual([]);
});

const stalls = async (f: ReturnType<typeof service>) => parseStreamReport(await (await f.post("/streams/check", { idleMinutes: 3 })).json());

test("two unrelated panes sharing an owned label do not stop a wake or a stall check", async () => {
  const f = service([builder("w1:p2", "eng", "claude"), { ...builder("w8:p1", "a", "claude"), label: "mandem:x" }, { ...builder("w9:p1", "b", "codex"), label: "mandem:x" }]);
  await f.post("/sessions/register", { session: "eng", role: "engineer", data: { herdrPaneId: "w1:p2", stream: "issue:1", ownerRole: "orchestrator" } });
  await f.send("eng");
  await f.settle(() => f.herdr.prompts.length === 1);
  expect(f.herdr.prompts.map((prompt) => prompt.target)).toEqual(["w1:p2"]);
  expect((await f.health()).wakeFailures).toBe(0);
  expect((await stalls(f)).diagnostics.join("\n")).not.toContain("missing");
  await f.send("x");
  await f.settle(() => false);
  expect(String((await f.health()).lastWakeError)).toContain("More than one");
});

test("a blank owned label on an unrelated pane does not stop a wake, and is reported", async () => {
  const f = service([builder("w1:p2", "eng", "claude"), { ...builder("w5:p1", "other", "claude"), label: "mandem: " }]);
  await f.post("/sessions/register", { session: "eng", role: "engineer", data: { herdrPaneId: "w1:p2" } });
  await f.send("eng");
  await f.settle(() => f.herdr.prompts.length === 1);
  expect(f.herdr.prompts).toHaveLength(1);
  expect((await f.health()).wakeFailures).toBe(0);
  const health = await f.health();
  expect(String(health.lastHerdrProblem)).toContain("blank");
  expect(String(health.lastHerdrProblemAt)).toMatch(/^\d{4}-\d\d-\d\dT/u);
});

test("a registered session that only polls, with no pane and no live agent, is no wake failure; a stream.need is", async () => {
  const f = service([]);
  await f.post("/sessions/register", { session: "poller", role: "engineer" });
  await f.send("poller");
  await f.settle(() => false);
  expect((await f.health()).wakeFailures).toBe(0);
  await f.send("poller", "stream.need");
  await f.settle(() => (f.herdr.calls.length > 99));
  expect((await f.health()).wakeFailures).toBe(1);
});

test("a label shared by two owned panes is ambiguous for its session, for wakes and for stall checks, whatever an unowned agent is named", async () => {
  const f = service([builder("w3:p1", "eng", "claude")], [{ paneId: "w8:p1", label: "mandem:eng" }, { paneId: "w9:p1", label: "mandem:eng" }]);
  await f.post("/sessions/register", { session: "eng", role: "engineer", data: { stream: "issue:1", ownerRole: "orchestrator" } });
  await f.send("eng");
  await f.settle(() => false);
  expect(f.herdr.prompts).toEqual([]);
  expect((await f.health()).wakeFailures).toBe(1);
  expect(String((await f.health()).lastWakeError)).toContain("mandem:eng");
  expect(JSON.stringify(await stalls(f))).toContain("ambiguous");
});

test("two bad entries are logged once while they stay the same, however many listings read them", async () => {
  const f = service([builder("w1:p1", "eng", "claude"), { ...builder("w5:p1", "a", "claude"), label: "mandem: " }, { ...builder("w6:p1", "b", "claude"), label: "mandem:  " }]);
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    for (let check = 0; check < 5; check++) await stalls(f);
  } finally { console.error = original; }
  expect(lines.filter((line) => line.includes("blank"))).toHaveLength(2);
  expect(String((await f.health()).lastHerdrProblem)).toContain("blank");
});

test("a registered pane is judged by its pane: a shared label does not turn its stall check into an identity mismatch", async () => {
  const f = service([{ ...builder("w8:p1", "provider-a", "claude"), label: "mandem:eng" }, { ...builder("w9:p1", "provider-b", "codex"), label: "mandem:eng" }]);
  await f.post("/sessions/register", { session: "eng", role: "engineer", data: { herdrPaneId: "w8:p1", stream: "issue:1", ownerRole: "orchestrator" } });
  const report = JSON.stringify(await stalls(f));
  expect(report).not.toContain("identity-mismatch");
  expect(report).not.toContain("mismatch");
});

test("a message to a name nobody registered never prompts a live agent that merely has that name", async () => {
  const f = service([builder("w4:p1", "personal", "claude")]);
  await f.send("personal");
  await f.send("personal", "stream.need");
  await f.settle(() => false);
  expect(f.herdr.prompts).toEqual([]);
});

test("an unregistered session with an owned pane is woken through that pane", async () => {
  const f = service([{ ...builder("w4:p1", "whatever", "codex"), label: "mandem:worker" }]);
  await f.send("worker");
  await f.settle(() => f.herdr.prompts.length === 1);
  expect(f.herdr.prompts.map((prompt) => prompt.target)).toEqual(["w4:p1"]);
});

test("failed wakes are never silent: an ambiguous name, and an owned pane whose agent exited", async () => {
  const f = service(
    [builder("w1:p1", "eng", "claude"), { ...builder("w2:p1", "other", "claude"), label: "mandem:eng" }],
    [{ paneId: "w3:p1", label: "mandem:gone" }],
  );
  await f.post("/sessions/register", { session: "eng", role: "engineer" });
  await f.send("eng");
  await f.settle(() => false);
  expect((await f.health()).wakeFailures).toBe(1);
  expect(String((await f.health()).lastWakeError)).toContain("More than one live Herdr agent is named eng");
  await f.send("gone");
  await f.settle(() => false);
  expect((await f.health()).wakeFailures).toBe(2);
  expect(String((await f.health()).lastWakeError)).toContain("has no live agent");
  expect(f.herdr.prompts).toEqual([]);
});

test("problems are logged when they appear, again when one clears and returns, and not on every mixed listing of panes and agents", async () => {
  const f = service([builder("w1:p1", "eng", "claude"), { ...builder("w5:p1", "a", "claude"), label: "mandem: " }], [], { agents: [{ pane_id: "w6:p1" }] });
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    // The sessions listing reads panes only. A stall check reads panes and agents. Both see the same bad pane.
    for (let round = 0; round < 5; round++) {
      await fetch(f.server.url + "/sessions");
      await stalls(f);
    }
  } finally { console.error = original; }
  expect(lines.filter((line) => line.includes("blank"))).toHaveLength(1);
  expect(lines.filter((line) => line.includes("agent record"))).toHaveLength(1);
});
