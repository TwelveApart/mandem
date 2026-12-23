/** @fileoverview The service without a pane: it copes with Herdr being away, says so in /health, and picks Herdr up again. */
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCoordinationServer } from "../api/composition";
import { fakeHerdr, type FakeAgent } from "./fakes/herdr";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

interface Setup {
  agents?: readonly FakeAgent[];
  plain?: readonly { paneId: string; label?: string; cwd?: string }[];
  down?: boolean;
  consumer?: string;
  launching?: boolean;
  dir?: string;
  herdr?: ReturnType<typeof fakeHerdr>;
  disabled?: boolean;
  /** Labels the one plain pane. */
  label?: string;
}

function service(setup: Setup = {}) {
  const dir = setup.dir ?? mkdtempSync(join(tmpdir(), "mandem-background-"));
  const worktree = join(dir, "work");
  mkdirSync(worktree, { recursive: true });
  const briefFile = join(worktree, "brief.md");
  writeFileSync(briefFile, "Do the work.\n");
  const config = join(dir, "launch.json");
  writeFileSync(config, JSON.stringify({ version: 1, profiles: { builder: { kind: "codex", args: [], timeoutMs: 1000, startMarginMs: 0 } } }));
  const herdr = setup.herdr ?? fakeHerdr(setup.agents ?? [], setup.plain ?? [{ paneId: "w4:p1", cwd: worktree, ...(setup.label ? { label: setup.label } : {}) }]);
  herdr.setDown(setup.down ?? false);
  const server = startCoordinationServer({
    databasePath: join(dir, "coord.sqlite"), port: 0,
    herdr: setup.disabled ? false : { run: herdr.run, runAsync: herdr.runAsync, probeIntervalMs: 40, ...(setup.consumer ? { consumer: setup.consumer } : {}) },
    ...(setup.launching ? { launchConfigPath: config } : {}),
  });
  cleanup.push(async () => { await server.stop(); if (!setup.dir) rmSync(dir, { recursive: true, force: true }); });
  const post = (path: string, body: unknown) => fetch(server.url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const healthResponse = () => fetch(server.url + "/health");
  const health = async (): Promise<Record<string, unknown>> => (await (await healthResponse()).json()) as Record<string, unknown>;
  async function until(check: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 3000;
    while (!(await check()) && Date.now() < deadline) await Bun.sleep(15);
  }
  const body = (pane = "w4:p1") => ({ session: "builder-a", stream: "issue:1", profile: "builder", pane, worktree, briefFile, role: "engineer" });
  return { dir, herdr, server, post, health, healthResponse, until, body, worktree, stop: () => server.stop() };
}

test("health says connected when Herdr answers, with the time and no problem", async () => {
  const f = service();
  const response = await f.healthResponse();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true, herdr: "connected", pendingWakes: 0, wakeFailures: 0 });
  expect((await f.health()).herdrSince).toEqual(expect.stringContaining("T"));
});

test("a service with Herdr switched off says disabled and stays ok", async () => {
  const f = service({ disabled: true });
  expect(await f.health()).toMatchObject({ ok: true, herdr: "disabled" });
});

test("a service started while Herdr is away runs, answers 503 with the reason, and is ok again once Herdr is up, with no restart", async () => {
  const f = service({ down: true });
  const response = await f.healthResponse();
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ ok: false, herdr: "disconnected", herdrReason: expect.stringContaining("no herdr server is running") });
  expect((await f.post("/sessions/register", { session: "eng", role: "engineer" })).status).toBeLessThan(300); // the rest of the service works
  f.herdr.setDown(false);
  await f.until(async () => (await f.healthResponse()).status === 200);
  expect(await f.health()).toMatchObject({ ok: true, herdr: "connected" });
  f.herdr.setDown(true);
  await f.until(async () => (await f.healthResponse()).status === 503);
  expect(await f.health()).toMatchObject({ ok: false, herdr: "disconnected" });
});

test("a wake missed while Herdr is away is kept, shown in health, and delivered once when Herdr returns", async () => {
  const f = service({ agents: [{ paneId: "w1:p1", kind: "codex", status: "idle", name: "eng" }], down: true });
  await f.post("/sessions/register", { session: "eng", role: "engineer", data: { herdrPaneId: "w1:p1" } });
  expect((await f.post("/messages", { topic: "session:eng", type: "handoff", subject: "#64", sender: "orchestrator" })).status).toBe(201);
  await f.until(async () => (await f.health()).pendingWakes === 1);
  expect(await f.health()).toMatchObject({ pendingWakes: 1, oldestPendingWake: expect.stringContaining("T") });
  expect(f.herdr.prompts).toEqual([]);
  f.herdr.setDown(false);
  await f.until(() => f.herdr.prompts.length === 1);
  expect(f.herdr.prompts).toHaveLength(1);
  await f.until(async () => (await f.health()).pendingWakes === 0);
  await Bun.sleep(150);
  expect(f.herdr.prompts).toHaveLength(1);
});

test("a pending wake is not delivered when its message was acknowledged meanwhile", async () => {
  const f = service({ agents: [{ paneId: "w1:p1", kind: "codex", status: "idle", name: "eng" }], down: true });
  await f.post("/sessions/register", { session: "eng", role: "engineer", data: { herdrPaneId: "w1:p1" } });
  const posted = (await (await f.post("/messages", { topic: "session:eng", type: "handoff", subject: "#64", sender: "orchestrator" })).json()) as { id: string };
  await f.until(async () => (await f.health()).pendingWakes === 1);
  expect((await f.post(`/messages/${posted.id}/ack`, { session: "eng" })).status).toBeLessThan(300);
  f.herdr.setDown(false);
  await f.until(async () => (await f.health()).pendingWakes === 0);
  expect(f.herdr.prompts).toEqual([]);
});

test("a restart of the service counts as a reconnect: a wake kept in the database is delivered", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mandem-background-"));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  const herdr = fakeHerdr([{ paneId: "w1:p1", kind: "codex", status: "idle", name: "eng" }]);
  const first = service({ dir, herdr, down: true });
  await first.post("/sessions/register", { session: "eng", role: "engineer", data: { herdrPaneId: "w1:p1" } });
  await first.post("/messages", { topic: "session:eng", type: "handoff", subject: "#64", sender: "orchestrator" });
  await first.until(async () => (await first.health()).pendingWakes === 1);
  await first.stop();
  const second = service({ dir, herdr, down: false });
  await second.until(() => herdr.prompts.length === 1);
  expect(herdr.prompts).toHaveLength(1);
});

test("a launch that is uncertain is counted in health, with the time it can be released", async () => {
  const f = service({ launching: true });
  f.herdr.setStart("fails");
  const launched = await f.post("/launches", f.body());
  expect(launched.status).toBe(409);
  const health = await f.health();
  expect(health).toMatchObject({ ok: true, launches: { starting: 0, uncertain: 1, earliestRelease: expect.stringContaining("T") } });
});

test("recover and release while Herdr is away fail and say so; they never read the away Herdr as an empty pane", async () => {
  const f = service({ launching: true });
  f.herdr.setStart("fails");
  await f.post("/launches", f.body());
  await Bun.sleep(1100); // past the deadline: an empty pane would now allow a release
  f.herdr.setDown(true);
  const recovered = await f.post("/launches/recover", { session: "builder-a" });
  expect(recovered.status).toBe(503);
  expect(await recovered.text()).toContain("no herdr server is running");
  const released = await f.post("/launches/release", { session: "builder-a", confirmNoAgent: true });
  expect(released.status).toBe(503);
  const rows = (await (await fetch(f.server.url + "/launches")).json()) as { state: string }[];
  expect(rows.map((row) => row.state)).toEqual(["uncertain"]);
  f.herdr.setDown(false);
  expect((await f.post("/launches/release", { session: "builder-a", confirmNoAgent: true })).status).toBe(200);
});

test("a launch refuses a pane labelled for another session under the service's own label scheme only", async () => {
  for (const [consumer, label, refused] of [[undefined, "mandem:other", true], [undefined, "mandem[alpha]:other", false], ["alpha", "mandem[alpha]:other", true], ["alpha", "mandem:other", false]] as const) {
    const f = service({ launching: true, consumer, label });
    const response = await f.post("/launches", f.body());
    if (refused) {
      expect(response.status).toBe(409);
      expect(await response.text()).toContain("labelled for the session other");
    } else expect(response.status).toBe(200);
  }
});

test("the service listens on 127.0.0.1 only", async () => {
  const f = service();
  expect(f.server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
});

test("with the real command and no HERDR_ variable, a Herdr command that appears after the start is found, and a wake is delivered through it", async () => {
  for (const name of Object.keys(process.env)) if (name.startsWith("HERDR_") && name !== "HERDR_BIN_PATH") delete process.env[name];
  const dir = mkdtempSync(join(tmpdir(), "mandem-background-cmd-"));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  const command = join(dir, "herdr"); // absent at first: a unit's PATH has no herdr
  const prompts = join(dir, "prompts.txt");
  const server = startCoordinationServer({ databasePath: join(dir, "coord.sqlite"), port: 0, herdr: { command, probeIntervalMs: 40 } });
  cleanup.push(() => server.stop());
  const post = (path: string, body: unknown) => fetch(server.url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const health = async () => fetch(server.url + "/health");
  expect((await health()).status).toBe(503);
  expect(await (await health()).json()).toMatchObject({ ok: false, herdr: "disconnected", herdrReason: expect.stringContaining("was not found") });
  await post("/sessions/register", { session: "eng", role: "engineer", data: { herdrPaneId: "w1:p1" } });
  await post("/messages", { topic: "session:eng", type: "handoff", subject: "#64", sender: "orchestrator" });
  writeFileSync(command, `#!/bin/sh
case "$1" in
  status) printf '%s' '{"running":true,"compatible":true}' ;;
  agent) case "$2" in
    list) printf '%s' '{"result":{"agents":[{"pane_id":"w1:p1","agent_status":"idle","agent":"codex","name":"eng"}]}}' ;;
    prompt) echo "$3" >> '${prompts}'; printf '%s' '{"result":{}}' ;;
  esac ;;
  pane) printf '%s' '{"result":{"panes":[]}}' ;;
esac
`);
  chmodSync(command, 0o755);
  const deadline = Date.now() + 4000;
  while (!existsSync(prompts) && Date.now() < deadline) await Bun.sleep(30);
  expect((await health()).status).toBe(200);
  expect(readFileSync(prompts, "utf8").trim()).toBe("w1:p1");
});
