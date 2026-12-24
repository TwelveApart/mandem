/** @fileoverview Launches over HTTP and the CLI: confirm, a timeout after the agent started, recover, release, and no configuration. */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startCoordinationServer } from "../api/composition";
import { fakeHerdr } from "./fakes/herdr";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function service(withConfig = true, agents: Parameters<typeof fakeHerdr>[0] = []) {
  const dir = mkdtempSync(join(tmpdir(), "mandem-launches-"));
  const worktree = join(dir, "work");
  mkdirSync(worktree);
  const briefFile = join(worktree, "brief.md");
  writeFileSync(briefFile, "Do the work.\n");
  const config = join(dir, "launch.json");
  writeFileSync(config, JSON.stringify({ version: 1, profiles: { builder: { kind: "codex", args: ["-c", "model_instructions_file={briefFile}"], timeoutMs: 1000, startMarginMs: 0 } } }));
  const herdr = fakeHerdr(agents, [{ paneId: "w4:p1", cwd: worktree }, { paneId: "w5:p1", cwd: worktree }]);
  const server = startCoordinationServer({ databasePath: join(dir, "coord.sqlite"), port: 0, herdr: { run: herdr.run, runAsync: herdr.runAsync },
    ...(withConfig ? { launchConfigPath: config } : {}) });
  cleanup.push(async () => { await server.stop(); rmSync(dir, { recursive: true, force: true }); });
  const post = (path: string, body: unknown) => fetch(server.url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const body = (pane = "w4:p1", session = "builder-a") => ({ session, stream: "issue:1", profile: "builder", pane, worktree, briefFile, role: "engineer" });
  const sessions = async () => ((await (await fetch(server.url + "/sessions")).json()) as { sessions: { session: string; data?: Record<string, unknown> }[] }).sessions;
  const cli = async (...args: string[]): Promise<{ code: number; out: string; err: string }> => {
    const child = Bun.spawn(["bun", "src/cli/main.ts", ...args], { env: { ...process.env, MANDEM_COORD_URL: server.url }, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(child.stdout).text();
    const err = await new Response(child.stderr).text();
    return { code: await child.exited, out, err };
  };
  return { herdr, post, body, sessions, cli, server, worktree, briefFile };
}

test("a launch confirms, registers the session in its pane, and appears in the list", async () => {
  const f = service();
  const response = await f.post("/launches", { ...f.body(), data: { ownerRole: "orchestrator" } });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ session: "builder-a", state: "confirmed", pane: "w4:p1" });
  expect(f.herdr.starts).toHaveLength(1);
  expect((await f.sessions()).map((entry) => entry.session)).toEqual(["builder-a"]);
  expect((await f.sessions())[0]?.data).toMatchObject({ herdrPaneId: "w4:p1", stream: "issue:1" });
  expect(await (await fetch(f.server.url + "/launches")).json()).toMatchObject([{ session: "builder-a", state: "confirmed" }]);
});

test("a timeout after the agent started answers 409 with the row, then recover adopts the agent and a retry is refused meanwhile", async () => {
  const f = service();
  f.herdr.setStart("timeout-after-start");
  const first = await f.post("/launches", f.body());
  expect(first.status).toBe(409);
  expect(await first.json()).toMatchObject({ state: "uncertain", error: expect.stringContaining("uncertain") });
  expect((await f.sessions())).toEqual([]);
  const again = await f.post("/launches", f.body());
  expect(again.status).toBe(409);
  expect(f.herdr.starts).toHaveLength(1);
  const recovered = await f.post("/launches/recover", { session: "builder-a" });
  expect(await recovered.json()).toMatchObject({ adopted: true, row: { state: "confirmed" } });
  expect((await f.sessions()).map((entry) => entry.session)).toEqual(["builder-a"]);
  expect(f.herdr.starts).toHaveLength(1);
});

test("the CLI launches, recovers and releases", async () => {
  const f = service();
  f.herdr.setStart("fails");
  const launched = await f.cli("launch", "--session", "builder-a", "--stream", "issue:1", "--profile", "builder", "--pane", "w4:p1", "--worktree", f.worktree, "--brief-file", f.briefFile, "--role", "engineer");
  expect(launched.code).not.toBe(0);
  expect(launched.err).toContain("uncertain");
  const waiting = await f.cli("launch", "recover", "--session", "builder-a");
  expect(waiting.code).toBe(0);
  expect(JSON.parse(waiting.out)).toMatchObject({ adopted: false, row: { state: "uncertain" } });
  const refused = await f.cli("launch", "release", "--session", "builder-a");
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain("--confirm-no-agent");
  const early = await f.cli("launch", "release", "--session", "builder-a", "--confirm-no-agent", "yes");
  expect(early.code).not.toBe(0);
  expect(early.err).toContain("before");
  await Bun.sleep(1100); // the start's one-second timeout, and no margin
  const released = await f.cli("launch", "release", "--session", "builder-a", "--confirm-no-agent", "yes");
  expect(JSON.parse(released.out)).toMatchObject({ state: "released" });
  expect(JSON.parse((await f.cli("launches")).out)).toMatchObject([{ state: "released" }]);
});

test("a refused request is a 400, a missing field is named, and a service with no launch configuration answers 503 and starts nothing", async () => {
  const f = service();
  const missing = await f.post("/launches", { session: "x" });
  expect(missing.status).toBe(400);
  expect(await missing.text()).toContain("stream");
  const none = service(false);
  const response = await none.post("/launches", none.body());
  expect(response.status).toBe(503);
  expect(none.herdr.starts).toEqual([]);
});

test("a builder registered by hand on the stream, with a live agent, holds the stream: a launch for another session is refused, and one with its own stream in the data is a 409 too", async () => {
  const f = service(true, [{ paneId: "w9:p1", kind: "codex", status: "working" }]);
  const registered = await f.post("/sessions/register", { session: "old", role: "engineer", data: { stream: "issue:1", herdrPaneId: "w9:p1" } });
  expect(registered.status).toBeLessThan(300);
  const refused = await f.post("/launches", f.body());
  expect(refused.status).toBe(409);
  expect(await refused.text()).toMatch(/session old is registered on stream issue:1 to pane w9:p1.*end it in pane w9:p1/su);
  const carried = await f.post("/launches", { ...f.body(), stream: "issue:2", data: { stream: "issue:3" } });
  expect(carried.status).toBe(409);
  expect(await carried.text()).toContain("must not carry a stream");
  expect(f.herdr.starts).toEqual([]);
});
