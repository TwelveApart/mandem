/** @fileoverview Launch safety with real processes: kill -9 during a start, and a second launching service on one database. */
import { afterEach, expect, test } from "bun:test";
import { createServer } from "node:net";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = join(import.meta.dir, "../../../..");
const processes: { kill: (signal?: number | NodeJS.Signals) => void; exited: Promise<number> }[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const child of processes.splice(0)) { child.kill("SIGKILL"); await child.exited; }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  return new Promise((resolve) => { const server = createServer(); server.listen(0, "127.0.0.1", () => { const address = server.address(); const port = typeof address === "object" && address ? address.port : 0; server.close(() => resolve(port)); }); });
}

interface FakeState { agents: { paneId: string; kind: string; status: string; name?: string }[]; panes: { paneId: string; cwd: string }[]; starts: { name: string; pane: string }[]; startDelayMs: number; startLosesName: boolean; startFinished: number }

function world(options: { startDelayMs: number; startLosesName: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "mandem-launch-proc-"));
  dirs.push(dir);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const worktree = join(dir, "work");
  mkdirSync(worktree);
  writeFileSync(join(worktree, "brief.md"), "Do the work.\n");
  const stateFile = join(dir, "herdr-state.json");
  const state: FakeState = { agents: [], panes: [{ paneId: "w1:p1", cwd: worktree }, { paneId: "w2:p1", cwd: worktree }], starts: [], ...options, startFinished: 0 };
  writeFileSync(stateFile, JSON.stringify(state));
  writeFileSync(join(bin, "herdr"), `#!/bin/sh\nexec bun ${JSON.stringify(join(import.meta.dir, "fakes/herdr-process.ts"))} "$@"\n`);
  chmodSync(join(bin, "herdr"), 0o755);
  const config = join(dir, "launch.json");
  writeFileSync(config, JSON.stringify({ version: 1, profiles: { builder: { kind: "codex", args: [], timeoutMs: 1000, startMarginMs: 2500 } } }));
  const database = join(dir, "coordination.sqlite");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, FAKE_HERDR_STATE: stateFile, HERDR_BIN_PATH: join(bin, "herdr"), MANDEM_COORD_DB: database };
  async function serve(port: number, db = database) {
    const child = Bun.spawn(["bun", "src/cli/main.ts", "serve", "--db", db, "--port", String(port), "--launch-config", config], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    processes.push(child);
    return child;
  }
  async function healthy(port: number): Promise<void> {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return; } catch { /* not listening yet */ }
      await Bun.sleep(50);
    }
    throw new Error("The service did not become healthy");
  }
  const fake = (): FakeState => JSON.parse(readFileSync(stateFile, "utf8")) as FakeState;
  const body = (pane = "w1:p1", session = "builder-a") => ({ session, stream: "issue:1", profile: "builder", pane, worktree, briefFile: join(worktree, "brief.md"), role: "engineer" });
  const post = (port: number, path: string, data: unknown) => fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
  const launches = async (port: number) => (await (await fetch(`http://127.0.0.1:${port}/launches`)).json()) as { session: string; state: string }[];
  return { dir, serve, healthy, fake, body, post, launches, database };
}

async function until(condition: () => boolean, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) await Bun.sleep(25);
  if (!condition()) throw new Error("Timed out waiting for the condition");
}

test("kill -9 while herdr agent start runs: the restart settles the launch, release waits for the deadline, and the agent that appears is adopted, with one start", async () => {
  const w = world({ startDelayMs: 2500, startLosesName: true });
  const portA = await freePort();
  const a = await w.serve(portA);
  await w.healthy(portA);
  const pending = w.post(portA, "/launches", w.body()).catch(() => undefined);
  await until(() => w.fake().starts.length === 1);
  a.kill("SIGKILL");
  await a.exited;
  void pending;
  const portB = await freePort();
  await w.serve(portB);
  await w.healthy(portB);
  expect((await w.launches(portB)).map((row) => row.state)).toEqual(["uncertain"]);
  // The herdr command is still running and the pane looks empty. Nothing may be released or started yet.
  const waiting = (await (await w.post(portB, "/launches/recover", { session: "builder-a" })).json()) as { adopted: boolean; reason: string };
  expect(waiting.adopted).toBe(false);
  expect(waiting.reason).toMatch(/no agent.*released after/su);
  const early = await w.post(portB, "/launches/release", { session: "builder-a", confirmNoAgent: true });
  expect(early.status).toBe(409);
  expect(await early.text()).toContain("before");
  const again = await w.post(portB, "/launches", w.body("w2:p1"));
  expect(again.status).toBe(409);
  await until(() => w.fake().startFinished === 1);
  const adopted = (await (await w.post(portB, "/launches/recover", { session: "builder-a" })).json()) as { adopted: boolean; row: { state: string } };
  expect(adopted).toMatchObject({ adopted: true, row: { state: "confirmed" } });
  expect(w.fake().starts).toHaveLength(1);
  expect(w.fake().agents).toHaveLength(1);
  expect(w.fake().agents[0]?.name).toBe("builder-a");
}, 30_000);

test("a second launching service on the same database exits before it changes anything, and the launch in progress is confirmed, not uncertain", async () => {
  const w = world({ startDelayMs: 2000, startLosesName: false });
  const portA = await freePort();
  await w.serve(portA);
  await w.healthy(portA);
  const first = w.post(portA, "/launches", w.body());
  await until(() => w.fake().starts.length === 1);
  const portB = await freePort();
  const b = await w.serve(portB);
  const code = await Promise.race([b.exited, Bun.sleep(6000).then(() => -1)]);
  expect(code).toBe(1);
  expect(await new Response(b.stderr).text()).toMatch(/already owned by another Mandem service/u);
  expect((await w.launches(portA)).map((row) => row.state)).toEqual(["starting"]);
  const response = await first;
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ state: "confirmed" });
  expect(w.fake().starts).toHaveLength(1);
}, 30_000);
