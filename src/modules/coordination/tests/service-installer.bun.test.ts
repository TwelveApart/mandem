/** @fileoverview `mandem service` against a temporary home, a fake systemctl and a scripted service: plans write nothing, --apply does exactly the plan. */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseServiceArgs } from "../infrastructure/service-command";
import { runServiceCommand, type ServiceRequest } from "../application/service-installer";
import { machine, quickWait, type Machine } from "./fakes/service-machine";

const machines: Machine[] = [];
afterEach(() => { for (const one of machines.splice(0)) one.cleanup(); });
function setup(): Machine { const one = machine(); machines.push(one); return one; }

async function run(m: Machine, request: Partial<ServiceRequest> & Pick<ServiceRequest, "action">, overrides = {}): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const code = await runServiceCommand(m.host(overrides), { consumer: "alpha", apply: false, force: false, noLaunch: false, noHerdr: false, wait: quickWait, ...request }, (line) => lines.push(line));
  return { code, text: lines.join("\n") };
}
const installArgs = (m: Machine, extra: Partial<ServiceRequest> = {}): Partial<ServiceRequest> & Pick<ServiceRequest, "action"> => ({
  action: "install", from: m.dist("0.1.0"), port: "8201", launchConfig: m.launchFile(), herdrCommand: m.herdr(), ...extra,
});
const paths = (m: Machine) => ({
  unit: join(m.env.XDG_CONFIG_HOME!, "systemd", "user", "mandem-alpha.service"),
  current: join(m.env.XDG_DATA_HOME!, "mandem", "consumers", "alpha", "current"),
  versions: join(m.env.XDG_DATA_HOME!, "mandem", "versions"),
  state: join(m.env.XDG_STATE_HOME!, "mandem", "consumers", "alpha"),
  launch: join(m.env.XDG_CONFIG_HOME!, "mandem", "consumers", "alpha", "launch.json"),
});
const mode = (path: string) => (lstatSync(path).mode & 0o777).toString(8);

test("a plan writes nothing, runs no systemctl command, and lists every file, link and command with the whole unit text", async () => {
  const m = setup();
  const before = m.tree();
  const { code, text } = await run(m, installArgs(m));
  expect(code).toBe(0);
  expect(m.tree()).toEqual(before);
  expect(m.systemctlCalls()).toEqual([]);
  const p = paths(m);
  for (const expected of [
    "create folder", "copy ", "sha256", "SHA256SUMS", `write ${p.unit}`, "ExecStart=", `create link ${p.current} ->`, "run: systemctl --user daemon-reload",
    "run: systemctl --user enable --now mandem-alpha.service", `create folder ${p.state} (mode 0700)`, `copy ${join(m.root, "launch-builder.json")} -> ${p.launch} (mode 0600`,
    "Nothing was changed. Run the same command with --apply", "journalctl --user -u mandem-alpha.service", "profiles: builder (codex)",
  ]) expect(text, expected).toContain(expected);
});

test("--apply writes the files, with the right modes, and runs daemon-reload and enable --now in that order", async () => {
  const m = setup();
  const { code, text } = await run(m, installArgs(m, { apply: true }));
  expect(code, text).toBe(0);
  const p = paths(m);
  const version = readdirSync(p.versions)[0]!;
  expect(version).toMatch(/^0\.1\.0-[0-9a-f]{12}$/u);
  expect(readlinkSync(p.current)).toBe(join(p.versions, version));
  expect(mode(join(p.versions, version, "mandem-server"))).toBe("755");
  expect(readFileSync(join(p.versions, version, "SHA256SUMS"), "utf8")).toMatch(/^[0-9a-f]{64} {2}mandem-server\n[0-9a-f]{64} {2}mandem\n$/u);
  expect(mode(p.launch)).toBe("600");
  expect(mode(p.state)).toBe("700");
  const unit = readFileSync(p.unit, "utf8");
  expect(unit).toContain(`ExecStart=${p.current}/mandem-server serve --consumer alpha --port 8201 --db ${join(p.state, "coordination.sqlite")} --herdr-command ${m.herdr()} --launch-config ${p.launch}`);
  expect(unit).toContain("RestartSec=5");
  expect(unit).toContain("Restart=on-failure");
  expect(unit).toContain("WantedBy=default.target");
  expect(unit).toContain("UMask=0077");
  expect(m.systemctlCalls()).toEqual(["--user daemon-reload", "--user enable --now mandem-alpha.service"]);
  expect(m.isActive()).toBe(true);
});

test("a second install with the same input changes nothing and runs no command", async () => {
  const m = setup();
  const args = installArgs(m, { apply: true });
  expect((await run(m, args)).code).toBe(0);
  const tree = m.tree();
  const calls = m.systemctlCalls();
  const second = await run(m, args);
  expect(second.code).toBe(0);
  expect(second.text).toContain("Nothing to change.");
  expect(m.tree()).toEqual(tree);
  expect(m.systemctlCalls()).toEqual(calls);
});

test("install with other input than the installed one refuses and points to update or remove", async () => {
  const m = setup();
  const first = installArgs(m, { apply: true });
  await run(m, first);
  const otherPort = await run(m, { ...first, port: "8202" });
  expect(otherPort.code).toBe(1);
  expect(otherPort.text).toContain("already installed with other settings");
  const newer = await run(m, { ...first, from: m.dist("0.2.0") });
  expect(newer.code).toBe(1);
  expect(newer.text).toContain("mandem service update");
});

test("install needs an explicit launch choice, a port that is not 8991, and a Herdr command or --no-herdr", async () => {
  const m = setup();
  expect((await run(m, installArgs(m, { launchConfig: undefined as unknown as string }))).text).toContain("--launch-config FILE");
  expect((await run(m, installArgs(m, { port: "8991" }))).text).toContain("belongs to the existing consumer");
  expect((await run(m, installArgs(m, { port: "" }))).text).toContain("--port is required");
  const noHerdr = await run(m, installArgs(m, { herdrCommand: undefined as unknown as string }), { findOnPath: () => undefined, env: { ...m.env, PATH: "", HERDR_BIN_PATH: "" } });
  expect(noHerdr.code).toBe(1);
  expect(noHerdr.text).toContain("pass --herdr-command PATH, or --no-herdr");
  const withBoth = await run(m, installArgs(m, { noHerdr: true }));
  expect(withBoth.text).toContain("--no-herdr cannot be combined with --launch-config");
  const quiet = await run(m, installArgs(m, { noHerdr: true, noLaunch: true, launchConfig: undefined as unknown as string, apply: true, herdrCommand: undefined as unknown as string }));
  expect(quiet.code, quiet.text).toBe(0);
  expect(readFileSync(paths(m).unit, "utf8")).toContain("--no-herdr");
  expect(readFileSync(paths(m).unit, "utf8")).not.toContain("--launch-config");
  expect(existsSync(paths(m).launch)).toBe(false);
});

test("the Herdr command is found at install time and written as an absolute path, and an invalid launch file stops the install before anything is written", async () => {
  const m = setup();
  const found = await run(m, installArgs(m, { herdrCommand: undefined as unknown as string, apply: true }));
  expect(found.code, found.text).toBe(0);
  expect(readFileSync(paths(m).unit, "utf8")).toContain(`--herdr-command ${m.herdr()}`);
  const n = setup();
  const bad = join(n.root, "bad.json");
  writeFileSync(bad, JSON.stringify({ version: 1, profiles: { Bad: { kind: "codex" } } }));
  const before = n.tree();
  const refused = await run(n, installArgs(n, { launchConfig: bad, apply: true }));
  expect(refused.code).toBe(1);
  expect(refused.text).toMatch(/profile name/u);
  expect(n.tree()).toEqual(before);
});

test("install refuses a port or a database that another mandem unit already names, comparing real paths", async () => {
  const m = setup();
  const p = paths(m);
  mkdirSync(join(p.unit, ".."), { recursive: true });
  const real = join(m.root, "elsewhere");
  mkdirSync(real);
  writeFileSync(join(p.unit, "..", "mandem-other.service"), `[Service]\nExecStart=/x/mandem-server serve --consumer other --port 8201 --no-herdr\n`);
  const port = await run(m, installArgs(m));
  expect(port.text).toContain("Port 8201 is already named by mandem-other.service");
  writeFileSync(join(p.unit, "..", "mandem-other.service"), `[Service]\nExecStart=/x/mandem-server serve --consumer other --port 8300 --db ${join(m.root, "link-to-state", "coordination.sqlite")} --no-herdr\n`);
  mkdirSync(join(p.state, ".."), { recursive: true });
  mkdirSync(p.state);
  symlinkSync(p.state, join(m.root, "link-to-state"));
  const database = await run(m, installArgs(m));
  expect(database.text).toContain("is already named by mandem-other.service; two services must not share one database");
});

test("install refuses a port that is in use now", async () => {
  const m = setup();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") });
  try {
    const refused = await run(m, installArgs(m, { port: String(server.port) }));
    expect(refused.code).toBe(1);
    expect(refused.text).toContain("in use now");
  } finally { await server.stop(true); }
});

test("install and status say when linger is off, and install says when the journal is not persistent, without changing either", async () => {
  const m = setup();
  m.setLinger("no");
  const { text } = await run(m, installArgs(m));
  expect(text).toContain("loginctl enable-linger");
  expect(text).toContain("the journal is not persistent");
  expect(m.systemctlCalls()).toEqual([]);
});

test("install waits for the service to answer and fails, naming the log, when it does not", async () => {
  const m = setup();
  m.health.answer = () => undefined;
  const { code, text } = await run(m, installArgs(m, { apply: true }));
  expect(code).toBe(1);
  expect(text).toContain("did not answer");
  expect(text).toContain("journalctl --user -u mandem-alpha.service");
});

// ---- update -----------------------------------------------------------------------------------------------------

async function installed(m: Machine): Promise<{ db: string; old: string }> {
  await run(m, installArgs(m, { apply: true }));
  const p = paths(m);
  const db = join(p.state, "coordination.sqlite");
  const database = new Database(db);
  database.exec("PRAGMA journal_mode = WAL; CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes(body) VALUES ('kept');");
  database.close();
  writeFileSync(join(p.state, "DATABASE.owner"), "lock");
  return { db, old: readlinkSync(p.current) };
}
const updateArgs = (m: Machine, extra: Partial<ServiceRequest> = {}): Partial<ServiceRequest> & Pick<ServiceRequest, "action"> => ({ action: "update", from: m.dist("0.2.0"), apply: true, ...extra });

test("update takes the backup before it moves current, copies no lock file, and keeps the new version once the service answers", async () => {
  const m = setup();
  const { old } = await installed(m);
  const p = paths(m);
  let backupSeenWhenLinkMoved: string[] = [];
  const base = m.host();
  const overrides = { moveLink: (link: string, target: string) => { backupSeenWhenLinkMoved = existsSync(join(p.state, "backups")) ? readdirSync(join(p.state, "backups")) : []; base.moveLink(link, target); } };
  const { code, text } = await run(m, updateArgs(m), overrides);
  expect(code, text).toBe(0);
  expect(backupSeenWhenLinkMoved).toEqual([`coordination-2026-12-24T10-11-12-345Z-${old.split("/").at(-1)}.sqlite`]);
  const backups = readdirSync(join(p.state, "backups"));
  expect(backups).toHaveLength(1);
  expect(mode(join(p.state, "backups", backups[0]!))).toBe("600");
  const copy = new Database(join(p.state, "backups", backups[0]!), { readonly: true });
  expect(copy.query("SELECT body FROM notes").all()).toEqual([{ body: "kept" }]);
  copy.close();
  expect(readlinkSync(p.current)).not.toBe(old);
  expect(readlinkSync(p.current)).toContain("0.2.0-");
  expect(m.systemctlCalls().at(-1)).toBe("--user restart mandem-alpha.service");
  expect(text).toContain("now runs 0.2.0-");
  expect(existsSync(join(p.state, "DATABASE.owner"))).toBe(true);
});

test("the unit is restarted only after current names the new version, so the restart starts the new build", async () => {
  const m = setup();
  await installed(m);
  const p = paths(m);
  const base = m.host();
  const named: string[] = [];
  const overrides = { runSystemd: async (intent: Parameters<typeof base.runSystemd>[0]) => { if (intent.kind === "restart") named.push(readlinkSync(p.current)); await base.runSystemd(intent); } };
  expect((await run(m, updateArgs(m), overrides)).code).toBe(0);
  expect(named).toHaveLength(1);
  expect(named[0]).toContain("0.2.0-");
});

test("an update plan names the backup, the folders, the link that moves, the restart, the wait and the way back, and changes nothing", async () => {
  const m = setup();
  await installed(m);
  const before = m.tree();
  const calls = m.systemctlCalls();
  const { code, text } = await run(m, updateArgs(m, { apply: false }));
  expect(code).toBe(0);
  expect(m.tree()).toEqual(before);
  expect(m.systemctlCalls()).toEqual(calls);
  for (const expected of ["back up the database with VACUUM INTO", "backups/coordination-2026-12-24T10-11-12-345Z-0.1.0-", "move link", "run: systemctl --user restart mandem-alpha.service", "wait up to", "move " + paths(m).current + " back", "launches: 0 starting, 0 uncertain", "write " + join(paths(m).state, "update.json"), "ask again whether a launch is starting"]) expect(text, expected).toContain(expected);
});

test("a Herdr that is away counts as ready: the update stays and warns", async () => {
  const m = setup();
  await installed(m);
  m.health.answer = ({ sha256 }) => ({ status: 503, body: { ok: false, herdr: "disconnected", herdrReason: "no herdr server is running", build: m.health.build(sha256) } });
  const { code, text } = await run(m, updateArgs(m));
  expect(code, text).toBe(0);
  expect(text).toContain("Herdr is away (no herdr server is running)");
  expect(readlinkSync(paths(m).current)).toContain("0.2.0-");
});

test("an update whose new version never answers puts the previous version back, exits non-zero, and names the backup and the restore commands", async () => {
  const m = setup();
  const { old, db } = await installed(m);
  const p = paths(m);
  const { code, text } = await run(m, updateArgs(m, { from: m.dist("0.2.0", "", { broken: true }) })); // the new build exits at once
  expect(code).toBe(1);
  expect(readlinkSync(p.current)).toBe(old);
  expect(existsSync(join(p.state, "update.json")), "the record is deleted once the return has completed").toBe(false);
  expect(m.running()).toBe(createHash("sha256").update(readFileSync(join(old, "mandem-server"))).digest("hex"));
  expect(m.systemctlCalls().filter((call) => call.includes("restart"))).toHaveLength(2);
  expect(m.isActive()).toBe(true);
  const backup = readdirSync(join(p.state, "backups"))[0]!;
  expect(text).toContain(join(p.state, "backups", backup));
  expect(text).toContain("The previous version 0.1.0-");
  expect(text).toContain("is running again");
  expect(text).toContain("The database schema did not change");
  expect(text).toContain("systemctl --user stop mandem-alpha.service");
  expect(text).toContain(`cp -- ${join(p.state, "backups", backup)} ${db}`);
  expect(text).toContain(`rm -f ${db}-wal ${db}-shm`);
  expect(text).toContain("everything written after the backup is lost");
});

test("when the new version changed the database schema, the failure message says the previous version may not read it", async () => {
  const m = setup();
  const { db } = await installed(m);
  let restarts = 0;
  const base = m.host();
  const overrides = { runSystemd: async (intent: Parameters<typeof base.runSystemd>[0]) => {
    await base.runSystemd(intent);
    if (intent.kind === "restart" && ++restarts === 1) { const live = new Database(db); live.exec("ALTER TABLE notes ADD COLUMN extra TEXT"); live.close(); } // the new version migrated, then never answered
  } };
  const { code, text } = await run(m, updateArgs(m, { from: m.dist("0.2.0", "", { broken: true }) }), overrides);
  expect(code).toBe(1);
  expect(text).toContain("The database schema changed while the new version ran");
});

test("when the previous version does not come back either, the failure says so and leaves the unit stopped", async () => {
  const m = setup();
  await installed(m);
  m.health.answer = () => undefined;
  const { code, text } = await run(m, updateArgs(m));
  expect(code).toBe(1);
  expect(existsSync(join(paths(m).state, "update.json")), "the record stays so a rerun can try again").toBe(true);
  expect(text).toContain("did not come back either");
  expect(m.systemctlCalls().at(-1)).toBe("--user stop mandem-alpha.service");
  expect(m.isActive()).toBe(false);
});

test("update refuses while a launch is starting and --force goes on; an unanswering service passes; uncertain launches are listed with their release time", async () => {
  const m = setup();
  await installed(m);
  m.launches.rows = [{ session: "builder-a", stream: "issue:1", state: "starting", deadlineAt: "2026-12-24T11:00:00.000Z" }, { session: "builder-b", stream: "issue:2", state: "uncertain", deadlineAt: "2026-12-24T12:00:00.000Z" }];
  const link = readlinkSync(paths(m).current);
  const refused = await run(m, updateArgs(m));
  expect(refused.code).toBe(1);
  expect(refused.text).toContain("builder-a on issue:1");
  expect(refused.text).toContain("--force");
  expect(readlinkSync(paths(m).current)).toBe(link);
  const forced = await run(m, updateArgs(m, { force: true }));
  expect(forced.code, forced.text).toBe(0);
  expect(forced.text).toContain("going on although a launch is starting");
  expect(forced.text).toContain("uncertain launch for builder-b on issue:2: can be released after 2026-12-24T12:00:00.000Z");
});

test("update with --launch-config replaces the installed copy after validating it, and refuses a --no-launch install", async () => {
  const m = setup();
  await installed(m);
  const next = m.launchFile("reviewer");
  const { code, text } = await run(m, updateArgs(m, { launchConfig: next }));
  expect(code, text).toBe(0);
  expect(readFileSync(paths(m).launch, "utf8")).toContain("reviewer");
  const n = setup();
  await run(n, installArgs(n, { noLaunch: true, launchConfig: undefined as unknown as string, apply: true }));
  const refused = await run(n, updateArgs(n, { launchConfig: n.launchFile() }));
  expect(refused.text).toContain("installed with --no-launch");
});

test("update says nothing to do when the same build runs, and refuses when the service is not installed", async () => {
  const m = setup();
  const args = installArgs(m, { apply: true });
  await run(m, args);
  const same = await run(m, { action: "update", from: args.from!, apply: true });
  expect(same.code).toBe(0);
  expect(same.text).toContain("Nothing to update");
  const n = setup();
  const missing = await run(n, updateArgs(n));
  expect(missing.code).toBe(1);
  expect(missing.text).toContain("is not installed");
});

// ---- remove and status -----------------------------------------------------------------------------------------

test("remove stops and disables the unit, deletes the unit file and the link, and keeps the database, backups, versions and config, saying where they are", async () => {
  const m = setup();
  const { db } = await installed(m);
  await run(m, updateArgs(m));
  const p = paths(m);
  const kept = readdirSync(p.versions);
  const plan = await run(m, { action: "remove", apply: false });
  expect(plan.code).toBe(0);
  expect(existsSync(p.unit)).toBe(true);
  for (const expected of ["run: systemctl --user disable --now mandem-alpha.service", `delete unit file ${p.unit}`, `delete link ${p.current}`, `database and its lock file: ${db}`, "backups:", "installed versions:", "launch file and configuration:"]) expect(plan.text, expected).toContain(expected);
  const { code, text } = await run(m, { action: "remove", apply: true });
  expect(code, text).toBe(0);
  expect(existsSync(p.unit)).toBe(false);
  expect(lstatSync(p.current, { throwIfNoEntry: false })).toBeUndefined();
  expect(existsSync(db)).toBe(true);
  expect(existsSync(join(p.state, "DATABASE.owner"))).toBe(true);
  expect(readdirSync(join(p.state, "backups"))).toHaveLength(1);
  expect(readdirSync(p.versions)).toEqual(kept);
  expect(existsSync(p.launch)).toBe(true);
  expect(m.systemctlCalls().slice(-2)).toEqual(["--user disable --now mandem-alpha.service", "--user daemon-reload"]);
  expect((await run(m, { action: "remove", apply: true })).text).toContain("Nothing to remove");
});

test("remove refuses while a launch is starting unless --force", async () => {
  const m = setup();
  await installed(m);
  m.launches.rows = [{ session: "builder-a", stream: "issue:1", state: "starting", deadlineAt: "2026-12-24T11:00:00.000Z" }];
  expect((await run(m, { action: "remove", apply: true })).code).toBe(1);
  expect(existsSync(paths(m).unit)).toBe(true);
  expect((await run(m, { action: "remove", apply: true, force: true })).code).toBe(0);
});

test("status reads and writes nothing, works with the service down, and shows the version, health, wakes, launches, linger and the log command", async () => {
  const m = setup();
  await installed(m);
  const before = m.tree();
  m.health.answer = ({ sha256 }) => ({ status: 503, body: { ok: false, build: m.health.build(sha256), herdr: "disconnected", herdrReason: "no herdr server is running", herdrSince: "2026-12-24T10:00:00.000Z", pendingWakes: 2, possiblyDeliveredWakes: 1, launches: { starting: 0, uncertain: 1, earliestRelease: "2026-12-24T12:00:00.000Z" } } });
  const up = await run(m, { action: "status" });
  expect(up.code).toBe(0);
  for (const expected of ["service mandem-alpha.service: active", "linked version: 0.1.0-", "(the linked version)", "HTTP 503, ok false", "herdr: disconnected (no herdr server is running)", "2 waiting for a reconnect, 1 possibly delivered", "1 uncertain, the first can be released after 2026-12-24T12:00:00.000Z", "linger: linger is on", "logs: journalctl --user -u mandem-alpha.service"]) expect(up.text, expected).toContain(expected);
  m.health.answer = () => undefined;
  const down = await run(m, { action: "status" });
  expect(down.code).toBe(0);
  expect(down.text).toContain("no answer on http://127.0.0.1:8201/health");
  expect(m.tree()).toEqual(before);
  expect((await run(setup(), { action: "status" })).code).toBe(1);
});

test("on a system that is not Linux every service command stops with a clear message and writes nothing", async () => {
  const m = setup();
  const before = m.tree();
  for (const action of ["install", "update", "remove", "status"] as const) {
    const { code, text } = await run(m, { ...installArgs(m), action }, { platform: "darwin" });
    expect(code).toBe(1);
    expect(text).toContain("runs only on Linux; this machine is darwin");
  }
  expect(m.tree()).toEqual(before);
});

test("a failing systemctl command stops the plan at that step and says which", async () => {
  const m = setup();
  m.failSystemctl("enable");
  const { code, text } = await run(m, installArgs(m, { apply: true }));
  expect(code).toBe(1);
  expect(text).toContain("FAILED: run: systemctl --user enable --now mandem-alpha.service");
  expect(text).toContain("Unit not found");
});

test("the installed unit and the files are readable by the service's own loader: its ExecStart parses back to the flags it was written from", async () => {
  const m = setup();
  await run(m, installArgs(m, { apply: true }));
  chmodSync(paths(m).unit, 0o644);
  const { unitFlags } = await import("../domain/service-layout");
  expect(unitFlags(readFileSync(paths(m).unit, "utf8"))).toMatchObject({ consumer: "alpha", port: 8201, launchFile: paths(m).launch, noHerdr: false });
});

test("mandem service flags: values and switches in any order", () => {
  expect(parseServiceArgs(["install", "--consumer", "alpha", "--apply", "--from", "dist", "--port", "8201", "--no-launch", "--no-herdr"])).toEqual({
    action: "install", consumer: "alpha", apply: true, force: false, noLaunch: true, noHerdr: true, from: resolve("dist"), port: "8201" });
  expect(parseServiceArgs(["update", "--force", "--consumer", "alpha", "--from", "/d", "--launch-config", "l.json"])).toMatchObject({ action: "update", force: true, from: "/d", launchConfig: resolve("l.json") });
});

test("mandem service flags: an action and a consumer are required, and an unknown flag is refused", () => {
  expect(() => parseServiceArgs([])).toThrow(/needs one of/u);
  expect(() => parseServiceArgs(["install"])).toThrow(/--consumer NAME is required/u);
  expect(() => parseServiceArgs(["install", "--consumer", "a", "--bogus", "x"])).toThrow(/Invalid option/u);
});

test("against a real service: health and launches are read from the running process, and an update waits for it", async () => {
  const { startCoordinationServer, runningBuild } = await import("../api/composition");
  const { fakeHerdr } = await import("./fakes/herdr");
  const m = setup();
  const executable = join(m.root, "fake-server-binary");
  writeFileSync(executable, "the bytes of the running executable");
  const herdr = fakeHerdr([]);
  const server = startCoordinationServer({
    databasePath: join(m.root, "live.sqlite"), port: 0, herdr: { run: herdr.run, runAsync: herdr.runAsync, probeIntervalMs: 40 },
    launchPolicy: { async prepare() { throw new Error("not used"); } },
    build: runningBuild("mandem-server 9.9.9", executable),
  });
  try {
    const port = Number(new URL(server.url).port);
    const real = (await import("../infrastructure/service-host")).createServiceHost({ env: m.env });
    expect(await real.launches(port)).toEqual({ kind: "rows", rows: [] });
    expect(await real.health(port)).toMatchObject({ status: 200, body: { ok: true, herdr: "connected", build: { version: "mandem-server 9.9.9", sha256: sha(executable) } } });
    herdr.setDown(true);
    for (let tries = 0; tries < 100 && (await real.health(port))?.status !== 503; tries++) await Bun.sleep(20);
    expect(await real.health(port)).toMatchObject({ status: 503, body: { ok: false, herdr: "disconnected" } });
    const dead = await real.health(1); // nothing listens: no answer, never a throw
    expect(dead).toBeUndefined();
    expect(await real.launches(1)).toEqual({ kind: "refused" });
  } finally { await server.stop(); }
});

test("the real host backs up a database that a running process still has open, and compares schemas", async () => {
  const m = setup();
  const real = (await import("../infrastructure/service-host")).createServiceHost({ env: m.env });
  const db = join(m.root, "live.sqlite");
  const open = new Database(db);
  open.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (a TEXT); INSERT INTO t VALUES ('x');");
  const backup = join(m.root, "copy.sqlite");
  await real.backupDatabase(db, backup);
  const same = await real.schemaDigest(db);
  expect(await real.schemaDigest(backup)).toBe(same);
  open.exec("ALTER TABLE t ADD COLUMN b TEXT");
  expect(await real.schemaDigest(db)).not.toBe(same);
  expect(await real.schemaDigest(join(m.root, "none.sqlite"))).toBeUndefined();
  open.close();
  const copy = new Database(backup, { readonly: true });
  expect(copy.query("SELECT a FROM t").all()).toEqual([{ a: "x" }]);
  copy.close();
});

// ---- review of #82: what runs, interrupted updates, folders, guards ------------------------------------------------

const never = <T>(): Promise<T> => new Promise<T>(() => undefined); // the process was killed here: it never goes on
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const serverSha = (folder: string) => sha(join(folder, "mandem-server"));
const record = (m: Machine) => join(paths(m).state, "update.json");

/** Starts an update that is killed at `where`, and returns once it got there. */
async function killedUpdate(m: Machine, where: "restart" | "wait" | "before-record-removed" | "return-restart", args: Partial<ServiceRequest> & Pick<ServiceRequest, "action">): Promise<void> {
  const base = m.host();
  let restarts = 0;
  let reached = false;
  const die = <T>(): Promise<T> => { reached = true; return never<T>(); };
  const overrides: Record<string, unknown> = {};
  if (where === "restart") overrides.runSystemd = (intent: Parameters<typeof base.runSystemd>[0]) => (intent.kind === "restart" ? die<void>() : base.runSystemd(intent));
  if (where === "return-restart") overrides.runSystemd = (intent: Parameters<typeof base.runSystemd>[0]) => (intent.kind === "restart" && ++restarts === 2 ? die<void>() : base.runSystemd(intent));
  if (where === "wait") overrides.sleep = () => die<void>(); // the broken new build makes the wait sleep, which is where the kill lands
  if (where === "before-record-removed") overrides.removeFile = (path: string) => { if (path === record(m)) throw new Error("killed"); base.removeFile(path); };
  const done = run(m, args, overrides);
  if (where === "before-record-removed") { await done; return; }
  for (let waited = 0; waited < 400 && !reached; waited++) await Bun.sleep(5);
  expect(reached, "the update got to the point where it was killed").toBe(true);
}

test("an update killed while the unit restarts leaves a record; a rerun, even with the same --from, undoes it instead of saying nothing to update", async () => {
  const m = setup();
  const { old } = await installed(m);
  const p = paths(m);
  const next = m.dist("0.2.0");
  await killedUpdate(m, "restart", { action: "update", from: next, apply: true });
  expect(readlinkSync(p.current)).toContain("0.2.0-"); // the link moved ...
  expect(m.running()).toBe(serverSha(old)); // ... but the old build still runs
  expect(existsSync(record(m))).toBe(true);
  const status = await run(m, { action: "status" });
  expect(status.text).toContain("UPDATE NOT FINISHED");
  expect(status.text).toContain("(NOT the linked version)");
  const plan = await run(m, { action: "update", from: next });
  expect(plan.text).toContain("did not finish");
  expect(readlinkSync(p.current)).toContain("0.2.0-"); // a plan changes nothing
  const rerun = await run(m, { action: "update", from: next, apply: true });
  expect(rerun.code, rerun.text).toBe(1);
  expect(rerun.text).not.toContain("Nothing to update");
  expect(readlinkSync(p.current)).toBe(old);
  expect(m.running()).toBe(serverSha(old));
  expect(existsSync(record(m))).toBe(false);
  expect(rerun.text).toContain("has been undone");
  m.tick(60_000);
  const retry = await run(m, { action: "update", from: next, apply: true });
  expect(retry.code, retry.text).toBe(0);
  expect(m.running()).toBe(serverSha(readlinkSync(p.current)));
});

test("an update killed after the new version runs and answers, before the record is deleted, is finished by the rerun", async () => {
  const m = setup();
  await installed(m);
  const p = paths(m);
  await killedUpdate(m, "before-record-removed", updateArgs(m));
  expect(existsSync(record(m))).toBe(true);
  const status = await run(m, { action: "status" });
  expect(status.text).toContain("UPDATE NOT FINISHED");
  const rerun = await run(m, { action: "update", apply: true });
  expect(rerun.code, rerun.text).toBe(0);
  expect(rerun.text).toContain("The update has finished");
  expect(readlinkSync(p.current)).toContain("0.2.0-");
  expect(m.running()).toBe(serverSha(readlinkSync(p.current)));
  expect(existsSync(record(m))).toBe(false);
});

test("an update killed while it waits for a new version that never answers: the rerun puts the previous version back, launch file included", async () => {
  const m = setup();
  const { old } = await installed(m);
  const p = paths(m);
  const launchBefore = readFileSync(p.launch, "utf8");
  await killedUpdate(m, "wait", updateArgs(m, { from: m.dist("0.2.0", "", { broken: true }), launchConfig: m.launchFile("reviewer") }));
  expect(readFileSync(p.launch, "utf8")).toContain("reviewer"); // the new launch file is in place, next to the link move
  expect(m.running()).toBeUndefined(); // the new build died
  const rerun = await run(m, { action: "update", apply: true });
  expect(rerun.code, rerun.text).toBe(1);
  expect(readlinkSync(p.current)).toBe(old);
  expect(readFileSync(p.launch, "utf8")).toBe(launchBefore);
  expect(m.running()).toBe(serverSha(old));
  expect(existsSync(record(m))).toBe(false);
  expect(rerun.text).toContain("with the launch file it had before");
  expect(rerun.text).toContain("The database backup taken before the update is");
});

test("an update killed while it puts the previous version back is settled by the rerun", async () => {
  const m = setup();
  const { old } = await installed(m);
  await killedUpdate(m, "return-restart", updateArgs(m, { from: m.dist("0.2.0", "", { broken: true }) }));
  expect(readlinkSync(paths(m).current)).toBe(old); // the link went back; the restart of the old build was killed
  expect(existsSync(record(m))).toBe(true);
  const rerun = await run(m, { action: "update", apply: true });
  expect(rerun.code, rerun.text).toBe(1);
  expect(m.running()).toBe(serverSha(old));
  expect(existsSync(record(m))).toBe(false);
});

test("a rerun does not restart a service that already runs the previous version with the previous launch file", async () => {
  const m = setup();
  const { old } = await installed(m);
  const base = m.host();
  // Killed after the record was written, before anything else: the backup step hangs.
  let reached = false;
  void run(m, updateArgs(m), { backupDatabase: () => { reached = true; return never<void>(); } });
  for (let waited = 0; waited < 400 && !reached; waited++) await Bun.sleep(5);
  expect(reached).toBe(true);
  expect(readlinkSync(paths(m).current)).toBe(old);
  const restartsBefore = m.systemctlCalls().filter((call) => call.includes("restart")).length;
  const rerun = await run(m, { action: "update", apply: true });
  expect(rerun.code, rerun.text).toBe(1);
  expect(m.systemctlCalls().filter((call) => call.includes("restart")).length).toBe(restartsBefore);
  expect(existsSync(record(m))).toBe(false);
  expect(base.platform).toBe(process.platform);
});

test("install and remove refuse while an update did not finish, and remove --force also deletes the record", async () => {
  const m = setup();
  await installed(m);
  await killedUpdate(m, "restart", { action: "update", from: m.dist("0.2.0"), apply: true });
  const install = await run(m, installArgs(m));
  expect(install.code).toBe(1);
  expect(install.text).toContain("did not finish");
  const remove = await run(m, { action: "remove", apply: true });
  expect(remove.code).toBe(1);
  expect(existsSync(paths(m).unit)).toBe(true);
  expect((await run(m, { action: "remove", apply: true, force: true })).code).toBe(0);
  expect(existsSync(record(m))).toBe(false);
});

test("install after a failed health wait does not say Nothing to change: it starts the service again and waits", async () => {
  const m = setup();
  const args = installArgs(m, { apply: true });
  m.health.answer = () => undefined;
  expect((await run(m, args)).code).toBe(1);
  m.crash(); // nothing runs
  m.health.answer = ({ sha256 }) => ({ status: 200, body: { ok: true, build: m.health.build(sha256) } });
  const again = await run(m, args);
  expect(again.text).not.toContain("Nothing to change");
  expect(again.text).toContain("the service is not running as installed");
  expect(again.code, again.text).toBe(0);
  expect(m.running()).toBeDefined();
});

test("an install where the old process still runs another build is not settled either", async () => {
  const m = setup();
  const args = installArgs(m, { apply: true });
  await run(m, args);
  m.health.answer = () => ({ status: 200, body: { ok: true, build: m.health.build("0".repeat(64)) } }); // answers, but as another build
  const again = await run(m, { ...args, apply: false });
  expect(again.text).not.toContain("Nothing to change");
  expect(again.text).toContain("it runs the build 000000000000");
});

test("a build where only the CLI changed gets its own folder and can be installed over the old one; a damaged folder that a link names is never advised to be deleted", async () => {
  const m = setup();
  const first = m.dist("0.1.0", "", { onlyCli: true });
  const second = m.dist("0.1.0", "", { onlyCli: true });
  expect(readFileSync(join(first, "mandem-server"), "utf8")).toBe(readFileSync(join(second, "mandem-server"), "utf8"));
  expect(readFileSync(join(first, "mandem"), "utf8")).not.toBe(readFileSync(join(second, "mandem"), "utf8"));
  await run(m, installArgs(m, { from: first, apply: true }));
  const p = paths(m);
  const old = readlinkSync(p.current);
  const { code, text } = await run(m, { action: "update", from: second, apply: true });
  expect(code, text).toBe(0);
  expect(readlinkSync(p.current)).not.toBe(old);
  expect(readdirSync(p.versions)).toHaveLength(2);
  // A damaged copy in the folder that the link names: the advice is not to delete it.
  const damaged = readlinkSync(p.current);
  writeFileSync(join(damaged, "mandem"), "damaged");
  const refused = await run(m, { action: "update", from: second, apply: true });
  expect(refused.code).toBe(1);
  expect(refused.text).toContain("do not delete it");
  expect(refused.text).not.toContain("Remove that folder");
});

test("the unit names the database with --db, and update backs up the database that the unit names", async () => {
  const m = setup();
  const { db } = await installed(m);
  const p = paths(m);
  expect(readFileSync(p.unit, "utf8")).toContain(`--db ${db}`);
  const moved = join(m.root, "moved", "coordination.sqlite");
  mkdirSync(join(m.root, "moved"));
  renameSync(db, moved);
  writeFileSync(p.unit, readFileSync(p.unit, "utf8").replace(`--db ${db}`, `--db ${moved}`));
  const { code, text } = await run(m, updateArgs(m));
  expect(code, text).toBe(0);
  expect(readdirSync(join(m.root, "moved", "backups"))).toHaveLength(1); // beside the database the unit names
  expect(existsSync(join(p.state, "backups")) ? readdirSync(join(p.state, "backups")) : []).toHaveLength(0);
  expect(text).toContain(`${moved} -> `);
});

test("a backup that fails leaves the launch file, the link and the record as they were, and says only what is true", async () => {
  const m = setup();
  await installed(m);
  const p = paths(m);
  const launchBefore = readFileSync(p.launch, "utf8");
  const old = readlinkSync(p.current);
  const { code, text } = await run(m, updateArgs(m, { launchConfig: m.launchFile("reviewer") }), { backupDatabase: async () => { throw new Error("No space left on device"); } });
  expect(code).toBe(1);
  expect(text).toContain("No space left on device");
  expect(text).toContain("Nothing else was changed except the new version folder");
  expect(readFileSync(p.launch, "utf8")).toBe(launchBefore);
  expect(readlinkSync(p.current)).toBe(old);
  expect(existsSync(record(m))).toBe(false);
});

test("the restart guard: a refused connection passes; a slow answer, an HTTP 500 and an unreadable list refuse unless --force", async () => {
  const m = setup();
  await installed(m);
  m.launches.fail = "timeout";
  const slow = await run(m, updateArgs(m));
  expect(slow.code).toBe(1);
  expect(slow.text).toContain("could not be read");
  expect(slow.text).toContain("no answer within 3 seconds");
  m.launches.fail = "500";
  const broken = await run(m, updateArgs(m));
  expect(broken.code).toBe(1);
  expect(broken.text).toContain("HTTP 500");
  expect(readlinkSync(paths(m).current)).toContain("0.1.0-");
  m.launches.fail = undefined;
  const forced = await run(m, updateArgs(m, { force: true, from: m.dist("0.3.0") }));
  expect(forced.code, forced.text).toBe(0);
  const refusedOk = await run(m, { action: "remove", apply: false });
  m.launches.rows = undefined; // refused connection
  expect((await run(m, updateArgs(m, { from: m.dist("0.4.0") }))).code).toBe(0);
  expect(refusedOk.code).toBe(0);
});

test("the restart guard asks again just before current moves: a launch that starts during the copies and the backup stops the update", async () => {
  const m = setup();
  await installed(m);
  const p = paths(m);
  const old = readlinkSync(p.current);
  const base = m.host();
  let asked = 0;
  const overrides = { launches: async (port: number) => (++asked === 1 ? base.launches(port) : { kind: "rows" as const, rows: [{ session: "late", stream: "issue:9", state: "starting", deadlineAt: "2026-12-24T11:00:00.000Z" }] }) };
  const { code, text } = await run(m, updateArgs(m), overrides);
  expect(asked).toBe(2);
  expect(code).toBe(1);
  expect(text).toContain("late on issue:9");
  expect(text).toContain("Nothing was moved");
  expect(readlinkSync(p.current)).toBe(old);
  expect(m.systemctlCalls().filter((call) => call.includes("restart"))).toEqual([]);
  expect(existsSync(record(m))).toBe(false);
});

test("a unit folder that is a symbolic link is a folder: its other units are read, and its mode is not changed", async () => {
  const m = setup();
  const p = paths(m);
  const dotfiles = join(m.root, "dotfiles-systemd");
  mkdirSync(dotfiles, { mode: 0o700 });
  chmodSync(dotfiles, 0o700);
  mkdirSync(join(p.unit, "..", ".."), { recursive: true });
  symlinkSync(dotfiles, join(p.unit, ".."));
  writeFileSync(join(dotfiles, "mandem-other.service"), `[Service]\nExecStart=/x/mandem-server serve --consumer other --port 8201 --no-herdr\n`);
  const refused = await run(m, installArgs(m));
  expect(refused.code).toBe(1);
  expect(refused.text).toContain("Port 8201 is already named by mandem-other.service");
  rmSync(join(dotfiles, "mandem-other.service"));
  const plan = await run(m, installArgs(m));
  expect(plan.text).toContain(`folder already in place: ${join(p.unit, "..")}`);
  expect(plan.text).not.toContain(`create folder ${join(p.unit, "..")}`);
  expect((await run(m, installArgs(m, { apply: true }))).code).toBe(0);
  expect(mode(dotfiles)).toBe("700");
});

test("a herdr command that is a symbolic link to the program is accepted", async () => {
  const m = setup();
  const link = join(m.root, "herdr-link");
  symlinkSync(m.herdr(), link);
  const { code, text } = await run(m, installArgs(m, { herdrCommand: link, apply: true }));
  expect(code, text).toBe(0);
  expect(readFileSync(paths(m).unit, "utf8")).toContain(`--herdr-command ${link}`);
});

test("the plan names every folder that --apply creates, parents included, and a state folder that exists with a looser mode is reported and left alone", async () => {
  const m = setup();
  const p = paths(m);
  mkdirSync(p.state, { recursive: true, mode: 0o755 });
  chmodSync(p.state, 0o755);
  const folders = () => m.tree().filter((path) => lstatSync(path).isDirectory());
  const before = new Set(folders());
  const args = installArgs(m);
  const plan = await run(m, args);
  expect(plan.text).toContain(`folder already in place: ${p.state} (its mode is 0755, looser than 0700`);
  expect((await run(m, { ...args, apply: true })).code).toBe(0);
  const created = folders().filter((path) => !before.has(path) && !path.startsWith(join(m.root, "control")));
  const planned = [...plan.text.matchAll(/create folder (\S+) \(mode/gu)].map((match) => match[1]!);
  expect(created.sort()).toEqual(planned.sort());
  expect(planned).toContain(join(m.env.XDG_CONFIG_HOME!, "mandem"));
  expect(mode(p.state)).toBe("755");
});

test("a wait ends by the clock: requests that each take seconds do not stretch it", async () => {
  const m = setup();
  await installed(m);
  const base = m.host();
  let calls = 0;
  const slow = async () => { calls++; await base.sleep(3000); return undefined; }; // each health request takes 3 seconds and fails
  const { code } = await run(m, updateArgs(m), { health: slow, wait: undefined });
  expect(code).toBe(1);
  const before = calls;
  calls = 0;
  const wait = { timeoutMs: 10_000, intervalMs: 10 };
  const lines: string[] = [];
  await runServiceCommand({ ...m.host(), health: slow }, { action: "install", consumer: "beta", apply: true, force: false, noLaunch: true, noHerdr: true, from: m.dist("0.1.0"), port: "8301", wait }, (line) => lines.push(line));
  expect(calls).toBeLessThanOrEqual(6);
  expect(before).toBeGreaterThan(0);
});

test("remove runs daemon-reload again when it failed the first time, after the unit file was already deleted", async () => {
  const m = setup();
  await installed(m);
  m.failSystemctl("daemon-reload");
  const first = await run(m, { action: "remove", apply: true });
  expect(first.code).toBe(1);
  expect(existsSync(paths(m).unit)).toBe(false);
  m.failSystemctl(undefined);
  const second = await run(m, { action: "remove", apply: true });
  expect(second.code, second.text).toBe(0);
  expect(m.systemctlCalls().filter((call) => call.includes("daemon-reload"))).toHaveLength(3); // install, the failed one, the repeat
});

// ---- #83: the remaining update edges --------------------------------------------------------------------------------

/** Installs build A, then starts `update --from A --launch-config NEW` and kills it at `where`. */
async function launchOnlyUpdate(m: Machine, where: "backup" | "restart" | "record-removal"): Promise<{ from: string; before: string; next: string }> {
  const first = installArgs(m, { apply: true });
  await run(m, first);
  const p = paths(m);
  const database = new Database(join(p.state, "coordination.sqlite"));
  database.exec("PRAGMA journal_mode = WAL; CREATE TABLE notes (id INTEGER PRIMARY KEY); INSERT INTO notes DEFAULT VALUES;");
  database.close();
  const before = readFileSync(p.launch, "utf8");
  const next = m.launchFile("reviewer");
  const base = m.host();
  const args = { action: "update" as const, from: first.from!, launchConfig: next, apply: true };
  let reached = false;
  const die = <T>(): Promise<T> => { reached = true; return never<T>(); };
  const overrides: Record<string, unknown> = {};
  if (where === "backup") overrides.backupDatabase = () => die<void>();
  if (where === "restart") overrides.runSystemd = (intent: Parameters<typeof base.runSystemd>[0]) => (intent.kind === "restart" ? die<void>() : base.runSystemd(intent));
  if (where === "record-removal") overrides.removeFile = (path: string) => { if (path === record(m)) throw new Error("killed"); base.removeFile(path); };
  const done = run(m, args, overrides);
  if (where === "record-removal") await done;
  else for (let waited = 0; waited < 400 && !reached; waited++) await Bun.sleep(5);
  return { from: first.from!, before, next };
}

test("#83.1 an interrupted update that only changes the launch file is not reported as finished", async () => {
  for (const where of ["backup", "restart"] as const) {
    const m = setup();
    const { from, before } = await launchOnlyUpdate(m, where);
    expect(existsSync(record(m)), where).toBe(true);
    const restartsBefore = m.systemctlCalls().filter((call) => call.includes("restart")).length;
    const rerun = await run(m, { action: "update", from, launchConfig: m.launchFile("reviewer"), apply: true });
    expect(rerun.text, where).not.toContain("The update has finished");
    expect(rerun.code, where).toBe(1);
    expect(readFileSync(paths(m).launch, "utf8"), where).toBe(before); // the old launch file, and the service restarted with it
    expect(m.systemctlCalls().filter((call) => call.includes("restart")).length, where).toBe(restartsBefore + 1);
    expect(existsSync(record(m)), where).toBe(false);
  }
});

test("#83.1 a launch-file-only update killed after the restart is finished by the rerun", async () => {
  const m = setup();
  const { from } = await launchOnlyUpdate(m, "record-removal");
  const rerun = await run(m, { action: "update", from, apply: true });
  expect(rerun.code, rerun.text).toBe(0);
  expect(rerun.text).toContain("The update has finished");
  expect(readFileSync(paths(m).launch, "utf8")).toContain("reviewer");
  expect(existsSync(record(m))).toBe(false);
});

test("#83.2 a build that was asked for and not installed is said so, and exits non-zero", async () => {
  const m = setup();
  await installed(m);
  await killedUpdate(m, "before-record-removed", updateArgs(m)); // B runs and answers; the record is left
  const p = paths(m);
  const b = readlinkSync(p.current);
  const other = await run(m, { action: "update", from: m.dist("0.3.0"), apply: true });
  expect(other.code).toBe(1);
  expect(other.text).toContain("The update has finished");
  expect(other.text).toContain("you asked for");
  expect(other.text).toContain("was NOT installed");
  expect(readlinkSync(p.current)).toBe(b);
  expect(existsSync(record(m))).toBe(false);
  // The build that the record names is the build that was asked for: finished, and exit 0.
  const n = setup();
  await installed(n);
  const next = n.dist("0.2.0");
  await killedUpdate(n, "before-record-removed", { action: "update", from: next, apply: true });
  const same = await run(n, { action: "update", from: next, apply: true });
  expect(same.code, same.text).toBe(0);
});

test("#83.2 when the previous folder is gone, the update says so before it moves anything, and names the way out", async () => {
  const m = setup();
  const { old } = await installed(m);
  const p = paths(m);
  await killedUpdate(m, "wait", updateArgs(m, { from: m.dist("0.2.0", "", { broken: true }) }));
  rmSync(old, { recursive: true, force: true });
  const linked = readlinkSync(p.current);
  const callsBefore = m.systemctlCalls().length;
  const rerun = await run(m, { action: "update", from: m.dist("0.3.0"), apply: true });
  expect(rerun.code).toBe(1);
  expect(rerun.text).toContain("the previous version's folder");
  expect(rerun.text).toContain("is gone");
  expect(rerun.text).toContain("mandem service remove --consumer alpha --force");
  expect(rerun.text).toContain("mandem service install");
  expect(readlinkSync(p.current)).toBe(linked);
  expect(m.systemctlCalls().length).toBe(callsBefore); // nothing was restarted or stopped
});

test("#83.3 a record without a unit and a link: remove deletes it without --force, and install, update and status all say to run remove", async () => {
  const m = setup();
  await installed(m);
  await killedUpdate(m, "restart", { action: "update", from: m.dist("0.2.0"), apply: true });
  const p = paths(m);
  rmSync(p.unit);
  rmSync(p.current);
  expect(existsSync(record(m))).toBe(true);
  for (const request of [installArgs(m), { action: "update" as const, apply: true }]) {
    const { code, text } = await run(m, request);
    expect(code).toBe(1);
    expect(text, request.action).toContain("mandem service remove --consumer alpha");
    expect(text, request.action).not.toContain("Run `mandem service install` first");
  }
  const status = await run(m, { action: "status" });
  expect(status.code).toBe(1);
  expect(status.text).toContain("UPDATE NOT FINISHED");
  const removed = await run(m, { action: "remove", apply: true });
  expect(removed.code, removed.text).toBe(0);
  expect(existsSync(record(m))).toBe(false);
  expect((await run(m, installArgs(m, { apply: false }))).code).toBe(0);
});

test("#83.4 a second update refuses while the first one's process lives, and settles once that process is gone", async () => {
  const m = setup();
  const { old } = await installed(m);
  const p = paths(m);
  await killedUpdate(m, "restart", { action: "update", from: m.dist("0.2.0"), apply: true });
  const written = JSON.parse(readFileSync(record(m), "utf8")) as { owner: { pid: number; start: string } };
  expect(typeof written.owner.pid).toBe("number");
  // The record names the process that wrote it. While that process lives, nothing else touches the update.
  const owner = written.owner.pid;
  const lives = (pid: number) => (pid === owner ? written.owner.start : undefined);
  for (const request of [{ action: "update" as const, apply: true }, { action: "status" as const }]) {
    const result = await run(m, request, { processStart: lives });
    if (request.action === "update") {
      expect(result.code).toBe(1);
      expect(result.text).toContain(`still running (process ${owner}`);
      expect(readlinkSync(p.current)).not.toBe(old); // not undone
    } else expect(result.text).toContain(`process ${owner} is still running`);
  }
  expect((await run(m, { action: "remove", apply: true, force: true }, { processStart: lives })).text).toContain("still running");
  // The same pid with another start time is another process: the record is settled.
  const reused = await run(m, { action: "update", apply: true }, { processStart: () => "another-start" });
  expect(reused.code, reused.text).toBe(1);
  expect(readlinkSync(p.current)).toBe(old);
});

test("#83.5 install restarts an active unit that runs another build, and does not claim that enable --now does it", async () => {
  const m = setup();
  const args = installArgs(m, { apply: true });
  await run(m, args);
  const wanted = m.running()!;
  m.runAs("1".repeat(64)); // active, but another build runs
  const plan = await run(m, { ...args, apply: false });
  expect(plan.text).toContain("run: systemctl --user restart mandem-alpha.service");
  const again = await run(m, args);
  expect(again.code, again.text).toBe(0);
  expect(m.running()).toBe(wanted);
  expect(m.systemctlCalls().at(-1)).toBe("--user restart mandem-alpha.service");
  // A unit that is not active is started, not restarted.
  const n = setup();
  const first = installArgs(n, { apply: true });
  await run(n, first);
  n.crash();
  rmSync(join(n.root, "control", "active"));
  const started = await run(n, { ...first, apply: false });
  expect(started.text).toContain("run: systemctl --user enable --now mandem-alpha.service");
  expect(started.text).not.toContain("systemctl --user restart");
});

test("#83.7 the record and the backups sit beside the database the unit names, whatever XDG_STATE_HOME says to the update", async () => {
  const m = setup();
  const { db } = await installed(m);
  const p = paths(m);
  const elsewhere = join(m.root, "other-state");
  mkdirSync(elsewhere);
  const { code, text } = await run(m, updateArgs(m), { env: { ...m.env, XDG_STATE_HOME: elsewhere } });
  expect(code, text).toBe(0);
  expect(readdirSync(join(p.state, "backups"))).toHaveLength(1);
  expect(readdirSync(elsewhere)).toEqual([]);
  expect(db.startsWith(p.state)).toBe(true);
  // An interrupted update there is found from the other environment too.
  const n = setup();
  await installed(n);
  await killedUpdate(n, "restart", { action: "update", from: n.dist("0.2.0"), apply: true });
  const status = await run(n, { action: "status" }, { env: { ...n.env, XDG_STATE_HOME: join(n.root, "nowhere") } });
  expect(status.text).toContain("UPDATE NOT FINISHED");
});

test("the real command line prints a plan and exits 0, and status of a service that is not installed exits 1", async () => {
  const m = setup();
  const env = { ...process.env, ...m.env, PATH: `${m.bin}:${process.env.PATH}`, HERDR_BIN_PATH: m.herdr() };
  const dist = m.dist("0.1.0");
  const plan = Bun.spawn([process.execPath, "src/cli/main.ts", "service", "install", "--consumer", "alpha", "--from", dist, "--port", "8201", "--no-launch", "--herdr-command", m.herdr()], { env, stdout: "pipe", stderr: "pipe" });
  const text = await new Response(plan.stdout).text();
  expect(await plan.exited, await new Response(plan.stderr).text()).toBe(0);
  expect(text).toContain("mandem service install alpha (plan only)");
  expect(text).toContain("ExecStart=");
  expect(m.systemctlCalls()).toEqual([]);
  expect(existsSync(paths(m).unit)).toBe(false);
  const status = Bun.spawn([process.execPath, "src/cli/main.ts", "service", "status", "--consumer", "alpha"], { env, stdout: "pipe", stderr: "pipe" });
  expect(await new Response(status.stdout).text()).toContain("is not installed");
  expect(await status.exited).toBe(1);
  const bad = Bun.spawn([process.execPath, "src/cli/main.ts", "service", "bogus"], { env, stdout: "pipe", stderr: "pipe" });
  expect(await new Response(bad.stderr).text()).toContain("needs one of");
  expect(await bad.exited).toBe(1);
});

test("runningBuild hashes the executable it is given, and says nothing for a file it cannot read", async () => {
  const m = setup();
  const file = join(m.root, "binary");
  writeFileSync(file, "abc");
  const { runningBuild: build } = await import("../infrastructure/running-build");
  expect(await build("v", file).sha256()).toBe(createHash("sha256").update("abc").digest("hex"));
  expect(await build("v", join(m.root, "missing")).sha256()).toBeUndefined();
});
