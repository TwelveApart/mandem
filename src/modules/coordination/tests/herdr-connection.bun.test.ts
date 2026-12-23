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

test("the probe says why Herdr is not usable: not running, or not compatible", async () => {
  const running = { status: "running", running: true, compatible: true, version: "0.9.0" };
  await probeHerdr(async () => running);
  await expect(probeHerdr(async () => ({ status: "not_running", running: false, socket: "/s.sock" }))).rejects.toMatchObject({ reason: "server_not_running" });
  await expect(probeHerdr(async () => ({ ...running, compatible: false, version: "0.1.0" }))).rejects.toMatchObject({ reason: "incompatible" });
  await expect(probeHerdr(async () => "garbage")).rejects.toMatchObject({ reason: "unreadable" });
});

test("a connection starts disconnected, follows the probe and every call, and picks Herdr up again with no restart", async () => {
  let up = false;
  let clock = Date.parse("2026-12-23T00:00:00Z");
  const connected: string[] = [];
  const connection = createHerdrConnection({
    probe: async () => { if (!up) throw new HerdrUnavailable("server_not_running", "no herdr server is running"); },
    now: () => new Date(clock), onConnected: () => { connected.push(new Date(clock).toISOString()); },
  });
  expect(connection.current()).toMatchObject({ state: "disconnected" });
  await connection.check();
  expect(connection.current()).toMatchObject({ state: "disconnected", reason: "no herdr server is running", since: "2026-12-23T00:00:00.000Z" });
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
  clock += 1000;
  connection.note(new HerdrUnavailable("timeout", "herdr took too long")); // a call that fails is seen before the next probe
  expect(connection.current()).toMatchObject({ state: "disconnected", reason: "herdr took too long" });
  connection.note(new Error("pane_not_found")); // an ordinary error says nothing about the connection
  expect(connection.current().state).toBe("disconnected");
  connection.note();
  expect(connection.current().state).toBe("connected");
  expect(connected).toHaveLength(2);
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
