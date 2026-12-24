/** @fileoverview The Herdr command and the connection state: what each failure is called, and that a returning Herdr is picked up. */
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHerdrCommand, createHerdrConnection, HerdrUnavailable, probeHerdr } from "../infrastructure/herdr-connection";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const task of cleanup.splice(0)) task(); });

function script(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "mandem-herdr-cmd-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "herdr");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

test("a server that is not running is HerdrUnavailable with its own reason, from standard output and exit 1", async () => {
  const command = script(`echo '{"id":"x","error":{"code":"server_not_running","message":"no herdr server is running at /s.sock"}}'; exit 1`);
  const herdr = createHerdrCommand({ command });
  const failure = await herdr.runAsync(["agent", "list"]).then(() => undefined, (error: unknown) => error);
  expect(failure).toBeInstanceOf(HerdrUnavailable);
  expect(failure).toMatchObject({ reason: "server_not_running" });
  expect(String(failure)).toContain("no herdr server is running at /s.sock");
  expect(() => herdr.run(["agent", "list"])).toThrow(HerdrUnavailable);
});

test("a missing command and a timeout are their own reasons", async () => {
  const missing = createHerdrCommand({ command: "/nonexistent/herdr" });
  expect(await missing.runAsync(["agent", "list"]).then(() => undefined, (error: unknown) => error)).toMatchObject({ reason: "command_missing" });
  expect(() => missing.run(["agent", "list"])).toThrow(/not found/u);
  const slow = createHerdrCommand({ command: script("sleep 5") });
  const started = Date.now();
  expect(await slow.runAsync(["agent", "list"], 300).then(() => undefined, (error: unknown) => error)).toMatchObject({ reason: "timeout" });
  expect(Date.now() - started).toBeLessThan(3000);
});

test("the socket path reaches the command as HERDR_SOCKET_PATH, and other failures stay ordinary errors", async () => {
  const echo = createHerdrCommand({ command: script(`echo "{\\"result\\":{\\"socket\\":\\"$HERDR_SOCKET_PATH\\"}}"`), socketPath: "/run/x.sock" });
  expect(await echo.runAsync(["agent", "list"])).toEqual({ result: { socket: "/run/x.sock" } });
  const odd = createHerdrCommand({ command: script(`echo '{"id":"x","error":{"code":"pane_not_found","message":"no such pane"}}'; exit 1`) });
  const failure = await odd.runAsync(["pane", "get", "w1:p9"]).then(() => undefined, (error: unknown) => error);
  expect(failure).not.toBeInstanceOf(HerdrUnavailable);
  expect(String(failure)).toContain("no such pane");
});

test("the probe says why Herdr is not usable: not running, not compatible, or listings that fail", async () => {
  const running = { status: "running", running: true, compatible: true, version: "0.9.0" };
  const listing = async (args: string[]): Promise<unknown> => (args[0] === "status" ? running : { result: { agents: [] } });
  await probeHerdr(listing);
  await expect(probeHerdr(async () => ({ status: "not_running", running: false, socket: "/s.sock" }))).rejects.toMatchObject({ reason: "server_not_running" });
  await expect(probeHerdr(async () => ({ ...running, compatible: false, version: "0.1.0" }))).rejects.toMatchObject({ reason: "incompatible" });
  await expect(probeHerdr(async () => "garbage")).rejects.toMatchObject({ reason: "unreadable" });
  const hanging = async (args: string[]): Promise<unknown> => { if (args[0] === "status") return running; throw new HerdrUnavailable("timeout", "did not answer in time"); };
  await expect(probeHerdr(hanging)).rejects.toMatchObject({ reason: "listing_failed", message: expect.stringContaining("agent list") });
  // Every wake needs both listings, so the probe asks for both.
  const asked: string[] = [];
  await probeHerdr(async (args) => { asked.push(args.join(" ")); return args[0] === "status" ? running : { result: {} }; });
  expect(asked).toEqual(["status server --json", "agent list", "pane list"]);
  const panes = async (args: string[]): Promise<unknown> => { if (args[0] === "status") return running; if (args[0] === "pane") throw new HerdrUnavailable("timeout", "did not answer in time"); return { result: {} }; };
  await expect(probeHerdr(panes)).rejects.toMatchObject({ reason: "listing_failed", message: expect.stringContaining("pane list") });
});

test("only the probe sets the state: a failed call asks for a probe, and a call that works changes nothing", async () => {
  let up = false;
  let probes = 0;
  let clock = Date.parse("2026-12-23T00:00:00Z");
  const connected: string[] = [];
  const changes: string[] = [];
  const connection = createHerdrConnection({
    probe: async () => { probes++; if (!up) throw new HerdrUnavailable("server_not_running", "no herdr server is running"); },
    now: () => new Date(clock), onConnected: () => { connected.push(new Date(clock).toISOString()); }, onChange: (state) => { changes.push(`${state.state}: ${state.reason ?? "ok"}`); },
  });
  expect(connection.current()).toMatchObject({ state: "disconnected" });
  await connection.check();
  expect(connection.current()).toMatchObject({ state: "disconnected", reason: "no herdr server is running", since: "2026-12-23T00:00:00.000Z" });
  connection.note(); // a call that works says nothing about the state
  expect(connection.current().state).toBe("disconnected");
  clock += 5000;
  await connection.check(); // still down: the same state keeps its time
  expect(connection.current().since).toBe("2026-12-23T00:00:00.000Z");
  up = true;
  clock += 5000;
  await connection.check();
  expect(connection.current()).toMatchObject({ state: "connected", since: "2026-12-23T00:00:10.000Z" });
  expect(connected).toEqual(["2026-12-23T00:00:10.000Z"]);
  await connection.check(); // staying connected does not fire again
  expect(connected).toHaveLength(1);
  // A call that fails as unavailable while the probe still answers: one probe, no change, no second `connected`.
  const before = probes;
  connection.note(new HerdrUnavailable("timeout", "herdr took too long"));
  await connection.check();
  expect(probes).toBe(before + 1);
  expect(connection.current().state).toBe("connected");
  expect(connected).toHaveLength(1);
  connection.note(new Error("pane_not_found")); // an ordinary error asks for nothing
  await connection.check();
  expect(probes).toBe(before + 2); // only the explicit check above ran
  // When the probe fails after a failed call, that is the change.
  up = false;
  clock += 1000;
  connection.note(new HerdrUnavailable("timeout", "herdr took too long"));
  await connection.check();
  expect(connection.current()).toMatchObject({ state: "disconnected", reason: "no herdr server is running" });
  expect(changes).toEqual(["disconnected: no herdr server is running", "connected: ok", "disconnected: no herdr server is running"]);
});

test("a timer probes every interval until stopped, and a probe never overlaps itself", async () => {
  let probes = 0;
  const connection = createHerdrConnection({ probe: async () => { probes++; await Bun.sleep(30); }, now: () => new Date(), intervalMs: 40, onConnected: () => undefined });
  connection.start();
  await connection.settled;
  await Bun.sleep(250);
  connection.stop();
  const seen = probes;
  expect(seen).toBeGreaterThanOrEqual(3);
  expect(seen).toBeLessThanOrEqual(8);
  await Bun.sleep(150);
  expect(probes).toBe(seen);
});
