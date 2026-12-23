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

function service(agents: readonly FakeAgent[]) {
  const dir = mkdtempSync(join(tmpdir(), "mandem-any-workspace-"));
  const herdr = fakeHerdr(agents);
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
