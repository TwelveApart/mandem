/** @fileoverview `mandem service update` killed at each step, with the real compiled binaries and a fake systemctl that really starts and stops them: after a rerun, the binary that runs is the one the service says runs. */
import { afterAll, beforeAll, afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repository = resolve(import.meta.dir, "../../../..");
const sha = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

let tools = "";
let oldDist = "";
let newDist = "";
let brokenDist = "";
let installer = "";

function compile(out: string, entry: string, minify: boolean): void {
  const built = Bun.spawnSync([process.execPath, "build", "--compile", ...(minify ? ["--minify"] : []), "--outfile", out, entry], { cwd: repository, stdout: "pipe", stderr: "pipe" });
  if (built.exitCode !== 0) throw new Error(`build of ${entry} failed: ${built.stderr.toString()}`);
}
const script = (path: string, body: string): void => { writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); };

beforeAll(() => {
  tools = mkdtempSync(join(tmpdir(), "mandem-kill-tools-"));
  oldDist = join(tools, "old"); newDist = join(tools, "new"); brokenDist = join(tools, "broken");
  for (const folder of [oldDist, newDist, brokenDist]) mkdirSync(folder);
  // Two real server binaries that differ in their bytes (one minified) and behave alike; the CLI is compiled once and runs every command.
  compile(join(oldDist, "mandem-server"), "src/server/main.ts", false);
  compile(join(newDist, "mandem-server"), "src/server/main.ts", true);
  installer = join(tools, "mandem");
  compile(installer, "src/cli/main.ts", false);
  for (const folder of [oldDist, newDist, brokenDist]) script(join(folder, "mandem"), `echo "mandem ${folder}"`);
  script(join(brokenDist, "mandem-server"), `[ "$1" = "--version" ] && { echo "mandem-server 0.1.0"; exit 0; }\nexit 1`);
}, 180_000);
afterAll(() => { rmSync(tools, { recursive: true, force: true }); });

interface Home { readonly root: string; readonly env: Record<string, string>; readonly port: number; readonly control: string }
const homes: Home[] = [];
const spawned: ReturnType<typeof Bun.spawn>[] = [];

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = probe.port ?? 0;
  await probe.stop(true);
  return port;
}

/** A temporary home whose `systemctl` really starts, stops and restarts what the unit's ExecStart names, in its own session. */
async function home(): Promise<Home> {
  const root = mkdtempSync(join(tmpdir(), "mandem-kill-"));
  const control = join(root, "control");
  const bin = join(root, "bin");
  for (const folder of [control, bin, join(root, "home")]) mkdirSync(folder, { recursive: true });
  const units = join(root, "home", "config", "systemd", "user");
  script(join(bin, "systemctl"), `C='${control}'
echo "$*" >> "$C/log"
for unit in "$@"; do :; done
n=$(grep -c -e "--user $2 " "$C/log")
[ -f "$C/delay-$2-$n" ] && sleep "$(cat "$C/delay-$2-$n")"
stopit() {
  if [ -f "$C/pid" ]; then
    kill "$(cat "$C/pid")" 2>/dev/null
    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40; do kill -0 "$(cat "$C/pid")" 2>/dev/null || break; sleep 0.1; done
    rm -f "$C/pid"
  fi
}
case "$2" in
  daemon-reload) ;;
  enable|restart|start)
    stopit
    exe="$(sed -n 's/^ExecStart=//p' '${units}'/"$unit")"
    setsid sh -c 'echo $$ > "$0"; exec '"$exe" "$C/pid" >> "$C/service.log" 2>&1 &
    sleep 0.2 ;;
  disable|stop) stopit ;;
  is-active) if [ -f "$C/pid" ] && kill -0 "$(cat "$C/pid")" 2>/dev/null; then echo active; else echo inactive; exit 3; fi ;;
esac`);
  script(join(bin, "loginctl"), `echo Linger=yes`);
  const env: Record<string, string> = { HOME: join(root, "home"), XDG_DATA_HOME: join(root, "home", "data"), XDG_STATE_HOME: join(root, "home", "state"), XDG_CONFIG_HOME: join(root, "home", "config"),
    PATH: `${bin}:/usr/bin:/bin`, USER: "tester", TMPDIR: tmpdir() };
  const one = { root, env, port: await freePort(), control };
  homes.push(one);
  return one;
}

afterEach(() => {
  for (const child of spawned.splice(0)) { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
  for (const one of homes.splice(0)) {
    const pid = existsSync(join(one.control, "pid")) ? readFileSync(join(one.control, "pid"), "utf8").trim() : "";
    if (/^\d+$/u.test(pid)) { try { process.kill(Number(pid), "SIGKILL"); } catch { /* already gone */ } }
    rmSync(one.root, { recursive: true, force: true });
  }
});

function start(one: Home, args: string[]): ReturnType<typeof Bun.spawn> {
  const child = Bun.spawn([installer, "service", ...args], { env: one.env, stdout: "pipe", stderr: "pipe", detached: true });
  spawned.push(child);
  return child;
}
async function mandem(one: Home, args: string[]): Promise<{ code: number; text: string }> {
  const child = start(one, args);
  const text = `${await new Response(child.stdout as ReadableStream).text()}${await new Response(child.stderr as ReadableStream).text()}`;
  return { code: await child.exited, text };
}
const install = (one: Home, dist: string) => mandem(one, ["install", "--consumer", "alpha", "--from", dist, "--port", String(one.port), "--no-launch", "--no-herdr", "--apply"]);
const update = (one: Home, dist: string | undefined, extra: string[] = []) => mandem(one, ["update", "--consumer", "alpha", ...(dist ? ["--from", dist] : []), ...extra, "--apply"]);
const current = (one: Home) => join(one.env.XDG_DATA_HOME!, "mandem", "consumers", "alpha", "current");
const record = (one: Home) => join(one.env.XDG_STATE_HOME!, "mandem", "consumers", "alpha", "update.json");
const kill = (child: ReturnType<typeof Bun.spawn>, group: boolean): void => { if (group) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); };
async function until(what: string, ready: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  for (let waited = 0; waited < ms; waited += 20) { if (await ready()) return; await wait(20); }
  throw new Error(`gave up waiting until ${what}`);
}
/** The build the service itself says it runs: the SHA-256 of its own executable file. */
async function running(one: Home): Promise<string | undefined> {
  try { const body = await (await fetch(`http://127.0.0.1:${one.port}/health`, { signal: AbortSignal.timeout(3000) })).json() as { build?: { sha256?: string } }; return body.build?.sha256; } catch { return undefined; }
}
const calls = (one: Home, verb: string): number => (existsSync(join(one.control, "log")) ? readFileSync(join(one.control, "log"), "utf8").split("\n").filter((line) => line.startsWith(`--user ${verb} `)).length : 0);

async function installedOld(one: Home): Promise<string> {
  const first = await install(one, oldDist);
  expect(first.code, first.text).toBe(0);
  const old = sha(join(oldDist, "mandem-server"));
  expect(await running(one)).toBe(old);
  return old;
}

/** The binary that `current` names, by its content: both builds say 0.1.0, so the version number cannot tell them apart. */
const linked = (one: Home): string => sha(join(readlinkSync(current(one)), "mandem-server"));
const sums = () => ({ old: sha(join(oldDist, "mandem-server")), next: sha(join(newDist, "mandem-server")) });

test("killed while systemctl restarts, with the restart never done: the old binary still runs, and the rerun puts everything back", async () => {
  const one = await home();
  const old = await installedOld(one);
  writeFileSync(join(one.control, "delay-restart-1"), "3");
  const child = start(one, ["update", "--consumer", "alpha", "--from", newDist, "--apply"]);
  await until("the link names the new version and the restart began", () => existsSync(record(one)) && linked(one) === sums().next && calls(one, "restart") === 1);
  kill(child, true); // the update and its systemctl, as a power cut or a closed terminal would
  await child.exited;
  expect(await running(one), "the old binary still runs, though the link names the new one").toBe(old);
  const status = await mandem(one, ["status", "--consumer", "alpha"]);
  expect(status.text).toContain("UPDATE NOT FINISHED");
  expect(status.text).toContain("(NOT the linked version)");
  const rerun = await update(one, newDist); // the same command that was interrupted
  expect(rerun.code, rerun.text).toBe(1);
  expect(rerun.text).not.toContain("Nothing to update");
  expect(await running(one)).toBe(old);
  expect(linked(one)).toBe(old);
  expect(existsSync(record(one))).toBe(false);
  const retry = await update(one, newDist);
  expect(retry.code, retry.text).toBe(0);
  expect(await running(one)).toBe(sums().next);
  expect(linked(one)).toBe(sums().next);
}, 180_000);

test("killed while only the update dies and the restart goes on: the new binary runs, and the rerun finishes the update", async () => {
  const one = await home();
  await installedOld(one);
  writeFileSync(join(one.control, "delay-restart-1"), "1.5");
  const child = start(one, ["update", "--consumer", "alpha", "--from", newDist, "--apply"]);
  await until("the restart began", () => calls(one, "restart") === 1 && linked(one) === sums().next);
  kill(child, false); // only the update: systemd carries on with the restart it was asked for
  await child.exited;
  await until("the new binary answers", async () => (await running(one)) === sums().next);
  const rerun = await update(one, undefined);
  expect(rerun.code, rerun.text).toBe(0);
  expect(rerun.text).toContain("The update has finished");
  expect(existsSync(record(one))).toBe(false);
  expect(await running(one)).toBe(sums().next);
}, 180_000);

test("killed while it waits for a new version that never answers: the rerun puts the old binary back", async () => {
  const one = await home();
  const old = await installedOld(one);
  const child = start(one, ["update", "--consumer", "alpha", "--from", brokenDist, "--apply"]);
  await until("the broken version was started", () => calls(one, "restart") === 1 && linked(one) === sha(join(brokenDist, "mandem-server")));
  await wait(300); // inside the 30 seconds it waits for health
  kill(child, true);
  await child.exited;
  expect(await running(one)).toBeUndefined();
  const rerun = await update(one, undefined);
  expect(rerun.code, rerun.text).toBe(1);
  expect(await running(one)).toBe(old);
  expect(linked(one)).toBe(old);
  expect(existsSync(record(one))).toBe(false);
}, 180_000);

test("killed while it puts the old binary back: the rerun finishes the return", async () => {
  const one = await home();
  const old = await installedOld(one);
  writeFileSync(join(one.control, "delay-restart-2"), "3"); // the second restart of the update is the one that puts the old build back
  const child = start(one, ["update", "--consumer", "alpha", "--from", brokenDist, "--apply", "--wait-seconds", "1"]);
  await until("the return began", () => calls(one, "restart") === 2 && linked(one) === old);
  kill(child, true);
  await child.exited;
  expect(existsSync(record(one))).toBe(true);
  const rerun = await update(one, undefined);
  expect(rerun.code, rerun.text).toBe(1);
  expect(await running(one)).toBe(old);
  expect(existsSync(record(one))).toBe(false);
}, 180_000);

test("killed at any moment between the record and the link, the rerun leaves the old binary running", async () => {
  const one = await home();
  const old = await installedOld(one);
  writeFileSync(join(one.control, "delay-restart-1"), "2");
  const child = start(one, ["update", "--consumer", "alpha", "--from", newDist, "--apply"]);
  await until("the record exists", () => existsSync(record(one)));
  kill(child, true);
  await child.exited;
  const rerun = await update(one, undefined);
  expect(rerun.code, rerun.text).toBe(1);
  expect(await running(one)).toBe(old);
  expect(linked(one)).toBe(old);
  expect(existsSync(record(one))).toBe(false);
}, 180_000);

test("a second update while the first one's process lives refuses, and the first one finishes undisturbed (#83.4)", async () => {
  const one = await home();
  await installedOld(one);
  writeFileSync(join(one.control, "delay-restart-1"), "2");
  const first = start(one, ["update", "--consumer", "alpha", "--from", newDist, "--apply"]);
  await until("the first update is restarting", () => calls(one, "restart") === 1 && existsSync(record(one)));
  const second = await update(one, undefined);
  expect(second.code, second.text).toBe(1);
  expect(second.text).toContain(`still running (process ${first.pid}`);
  const status = await mandem(one, ["status", "--consumer", "alpha"]);
  expect(status.text).toContain("UPDATE RUNNING");
  expect(await first.exited).toBe(0);
  expect(await running(one)).toBe(sums().next);
  expect(existsSync(record(one))).toBe(false);
}, 180_000);
