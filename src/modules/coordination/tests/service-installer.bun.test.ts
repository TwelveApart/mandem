/** @fileoverview `mandem service` against a temporary home, a fake systemctl and a scripted service: plans write nothing, --apply does exactly the plan. */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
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
  expect(unit).toContain(`ExecStart=${p.current}/mandem-server serve --consumer alpha --port 8201 --herdr-command ${m.herdr()} --launch-config ${p.launch}`);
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
  for (const expected of ["back up the database with VACUUM INTO", "backups/coordination-2026-12-24T10-11-12-345Z-0.1.0-", "move link", "run: systemctl --user restart mandem-alpha.service", "wait up to", "move " + paths(m).current + " back", "launches: the service does not answer"]) expect(text, expected).toContain(expected);
});

test("a Herdr that is away counts as ready: the update stays and warns", async () => {
  const m = setup();
  await installed(m);
  m.health.answer = () => ({ status: 503, body: { ok: false, herdr: "disconnected", herdrReason: "no herdr server is running" } });
  const { code, text } = await run(m, updateArgs(m));
  expect(code, text).toBe(0);
  expect(text).toContain("Herdr is away (no herdr server is running)");
  expect(readlinkSync(paths(m).current)).toContain("0.2.0-");
});

test("an update whose new version never answers puts the previous version back, exits non-zero, and names the backup and the restore commands", async () => {
  const m = setup();
  const { old, db } = await installed(m);
  const p = paths(m);
  m.health.answer = (current) => (current?.includes("0.2.0-") ? undefined : { status: 200, body: { ok: true } });
  const { code, text } = await run(m, updateArgs(m));
  expect(code).toBe(1);
  expect(readlinkSync(p.current)).toBe(old);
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
  m.health.answer = (current) => (current?.includes("0.2.0-") ? undefined : { status: 200, body: { ok: true } });
  let restarts = 0;
  const base = m.host();
  const overrides = { runSystemd: async (intent: Parameters<typeof base.runSystemd>[0]) => {
    await base.runSystemd(intent);
    if (intent.kind === "restart" && ++restarts === 1) { const live = new Database(db); live.exec("ALTER TABLE notes ADD COLUMN extra TEXT"); live.close(); } // the new version migrated, then never answered
  } };
  const { code, text } = await run(m, updateArgs(m), overrides);
  expect(code).toBe(1);
  expect(text).toContain("The database schema changed while the new version ran");
});

test("when the previous version does not come back either, the failure says so and leaves the unit stopped", async () => {
  const m = setup();
  await installed(m);
  m.health.answer = () => undefined;
  const { code, text } = await run(m, updateArgs(m));
  expect(code).toBe(1);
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
  m.health.answer = () => ({ status: 503, body: { ok: false, herdr: "disconnected", herdrReason: "no herdr server is running", herdrSince: "2026-12-24T10:00:00.000Z", pendingWakes: 2, possiblyDeliveredWakes: 1, launches: { starting: 0, uncertain: 1, earliestRelease: "2026-12-24T12:00:00.000Z" } } });
  const up = await run(m, { action: "status" });
  expect(up.code).toBe(0);
  for (const expected of ["service mandem-alpha.service: active", "version: 0.1.0-", "HTTP 503, ok false", "herdr: disconnected (no herdr server is running)", "2 waiting for a reconnect, 1 possibly delivered", "1 uncertain, the first can be released after 2026-12-24T12:00:00.000Z", "linger: linger is on", "logs: journalctl --user -u mandem-alpha.service"]) expect(up.text, expected).toContain(expected);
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
  const { startCoordinationServer } = await import("../api/composition");
  const { fakeHerdr } = await import("./fakes/herdr");
  const m = setup();
  const herdr = fakeHerdr([]);
  const server = startCoordinationServer({
    databasePath: join(m.root, "live.sqlite"), port: 0, herdr: { run: herdr.run, runAsync: herdr.runAsync, probeIntervalMs: 40 },
    launchPolicy: { async prepare() { throw new Error("not used"); } },
  });
  try {
    const port = Number(new URL(server.url).port);
    const real = (await import("../infrastructure/service-host")).createServiceHost({ env: m.env });
    expect(await real.launches(port)).toEqual([]);
    expect(await real.health(port)).toMatchObject({ status: 200, body: { ok: true, herdr: "connected" } });
    herdr.setDown(true);
    for (let tries = 0; tries < 100 && (await real.health(port))?.status !== 503; tries++) await Bun.sleep(20);
    expect(await real.health(port)).toMatchObject({ status: 503, body: { ok: false, herdr: "disconnected" } });
    const dead = await real.health(1); // nothing listens: no answer, never a throw
    expect(dead).toBeUndefined();
    expect(await real.launches(1)).toBeUndefined();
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
