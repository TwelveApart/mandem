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
  /** How often the service probes Herdr. Default 40 ms; a test that must see one probe at a time makes it long. */
  probeMs?: number;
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
    herdr: setup.disabled ? false : { run: herdr.run, runAsync: herdr.runAsync, probeIntervalMs: setup.probeMs ?? 40, ...(setup.consumer ? { consumer: setup.consumer } : {}) },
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

test("a Herdr whose status answers but whose listings fail is disconnected, and calls that work cannot make it connected", async () => {
  const f = service({ agents: [{ paneId: "w1:p1", kind: "codex", status: "idle", name: "eng" }] });
  expect(await f.health()).toMatchObject({ ok: true, herdr: "connected" });
  f.herdr.setFault({ listingFails: true });
  await f.until(async () => (await f.healthResponse()).status === 503);
  expect(await f.health()).toMatchObject({ ok: false, herdr: "disconnected", herdrReason: expect.stringContaining("agent list failed") });
  for (let round = 0; round < 5; round++) { await fetch(f.server.url + "/sessions"); await Bun.sleep(30); expect((await f.healthResponse()).status).toBe(503); }
  f.herdr.setFault({});
  await f.until(async () => (await f.healthResponse()).status === 200);
  expect(await f.health()).toMatchObject({ ok: true, herdr: "connected" });
});

test("an incompatible Herdr stays disconnected however many calls work, until a probe says otherwise", async () => {
  const f = service({ agents: [{ paneId: "w1:p1", kind: "codex", status: "idle", name: "eng" }] });
  f.herdr.setFault({ incompatible: true });
  await f.until(async () => (await f.healthResponse()).status === 503);
  expect(await f.health()).toMatchObject({ ok: false, herdr: "disconnected", herdrReason: expect.stringContaining("not compatible") });
  for (let round = 0; round < 5; round++) { await fetch(f.server.url + "/sessions"); await f.post("/panes/kill", { label: "none" }); await Bun.sleep(30); expect((await f.healthResponse()).status).toBe(503); }
  f.herdr.setFault({});
  await f.until(async () => (await f.healthResponse()).status === 200);
  expect((await f.healthResponse()).status).toBe(200);
});

test("a prompt that times out is sent once, shown in health, and not repeated as the connection comes and goes", async () => {
  const f = service({ agents: [{ paneId: "w1:p1", kind: "codex", status: "idle", name: "eng" }] });
  f.herdr.setFault({ promptTimesOut: true });
  await f.post("/sessions/register", { session: "eng", role: "engineer", data: { herdrPaneId: "w1:p1" } });
  await f.post("/messages", { topic: "session:eng", type: "handoff", subject: "#64", sender: "orchestrator" });
  await f.until(async () => (await f.health()).possiblyDeliveredWakes === 1);
  expect(await f.health()).toMatchObject({ possiblyDeliveredWakes: 1, pendingWakes: 0 });
  for (let round = 0; round < 4; round++) { f.herdr.setDown(true); await Bun.sleep(100); f.herdr.setDown(false); await Bun.sleep(100); }
  expect(f.herdr.prompts).toHaveLength(1);
  const inbox = (await (await fetch(f.server.url + "/messages?topic=session:eng")).json()) as unknown[];
  expect(inbox).toHaveLength(1);
});

test("one slow listing that fails a wake while Herdr is healthy is retried once by the next good probe", async () => {
  const f = service({ agents: [{ paneId: "w1:p1", kind: "codex", status: "idle", name: "eng" }], probeMs: 60_000 }); // only the probe that the failed call asks for runs
  await f.until(async () => (await f.health()).herdr === "connected");
  await f.post("/sessions/register", { session: "eng", role: "engineer", data: { herdrPaneId: "w1:p1" } });
  f.herdr.setFault({ paneListFailures: 1 }); // the wake's listing fails once; the probe's own listing then works
  await f.post("/messages", { topic: "session:eng", type: "handoff", subject: "#64", sender: "orchestrator" });
  await f.until(() => f.herdr.prompts.length === 1);
  expect(f.herdr.prompts).toHaveLength(1);
  await f.until(async () => (await f.health()).pendingWakes === 0);
  expect(await f.health()).toMatchObject({ ok: true, herdr: "connected", pendingWakes: 0 });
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

test("a launch refuses a pane labelled for another session, and a pane owned by another consumer, under every scheme", async () => {
  for (const [consumer, label, text] of [
    [undefined, "mandem:other", "labelled for the session other"],
    [undefined, "mandem[alpha]:other", "owns, not this service"],
    ["alpha", "mandem[alpha]:other", "labelled for the session other"],
    ["alpha", "mandem:other", "owns, not this service"],
    ["alpha", "mandem[beta]:builder-a", "owns, not this service"],
  ] as const) {
    const f = service({ launching: true, consumer, label });
    const response = await f.post("/launches", f.body());
    expect(response.status, `${consumer ?? "unnamed"} on ${label}`).toBe(409);
    expect(await response.text()).toContain(text);
    expect(f.herdr.calls.some((call) => call[0] === "agent" && call[1] === "start")).toBe(false);
  }
});

test("a service never wakes or closes another consumer's agent, and an unnamed service does not count it as its own", async () => {
  const f = service({ agents: [{ paneId: "w1:p1", kind: "codex", status: "idle", name: "eng", label: "mandem[alpha]:eng" }] });
  await f.post("/sessions/register", { session: "eng", role: "engineer" });
  await f.post("/messages", { topic: "session:eng", type: "handoff", subject: "#64", sender: "orchestrator" });
  await Bun.sleep(150);
  expect(f.herdr.prompts).toEqual([]);
  await f.post("/panes/kill", { label: "eng" });
  expect(f.herdr.calls.some((call) => call[0] === "pane" && call[1] === "close")).toBe(false);
  // The same agent is that consumer's own for a service named alpha.
  const alpha = service({ consumer: "alpha", agents: [{ paneId: "w1:p1", kind: "codex", status: "idle", name: "eng", label: "mandem[alpha]:eng" }] });
  await alpha.post("/sessions/register", { session: "eng", role: "engineer" });
  await alpha.post("/messages", { topic: "session:eng", type: "handoff", subject: "#64", sender: "orchestrator" });
  await alpha.until(() => alpha.herdr.prompts.length === 1);
  expect(alpha.herdr.prompts).toHaveLength(1);
});

test("a launch refuses a session name that an agent in another consumer's pane already has", async () => {
  const f = service({ launching: true, agents: [{ paneId: "w2:p1", kind: "codex", status: "idle", name: "builder-a", label: "mandem[alpha]:builder-a" }] });
  const response = await f.post("/launches", f.body());
  expect(response.status).toBe(409);
  expect(await response.text()).toContain("A live agent named builder-a already exists");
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
  // A script written a moment ago can fail one exec (ETXTBSY) under load; the next probe recovers, so wait for it rather than sample once.
  while ((await health()).status !== 200 && Date.now() < deadline) await Bun.sleep(30);
  expect((await health()).status).toBe(200);
  expect(readFileSync(prompts, "utf8").trim()).toBe("w1:p1");
});
