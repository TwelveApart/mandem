/** @fileoverview `mandem service install | update | remove | status`: a printed plan first, and the same steps run with --apply. */
import {
  basename, commandLine, dirname, join, parseUpdateRecord, serviceLayout, servicePort, stateFolders, sumsText, unitFlags, unitText, updateRecordText, versionFolderName, versionFromOutput,
  type ServiceLayout, type ServiceWords, type StateFolders, type UnitFlags, type UpdateRecord,
} from "../domain/service-layout";
import type { HealthAnswer, ServiceHost } from "./ports/service-host";
import { copyStep, folderSteps, linkStep, noteStep, removeStep, systemdStep, writeStep, type Step } from "./service-steps";

export interface ServiceRequest {
  readonly action: "install" | "update" | "remove" | "status";
  readonly consumer: string;
  readonly apply: boolean;
  readonly force: boolean;
  readonly from?: string;
  readonly port?: string;
  readonly launchConfig?: string;
  readonly noLaunch: boolean;
  readonly noHerdr: boolean;
  readonly herdrCommand?: string;
  readonly herdrSocket?: string;
  /** How long `install` and `update` wait for the service to answer, and how often they ask. */
  readonly wait?: { readonly timeoutMs: number; readonly intervalMs: number };
}

/** The command refuses before it changes anything, and says why. */
export class ServiceRefused extends Error {}

type Out = (line: string) => void;

const unitMode = 0o644;
const privateFolder = 0o700;
const publicFolder = 0o755;
const binaries = ["mandem-server", "mandem"] as const;

function refuse(message: string): never { throw new ServiceRefused(message); }

export async function runServiceCommand(host: ServiceHost, request: ServiceRequest, out: Out): Promise<number> {
  try {
    if (host.platform !== "linux") refuse(`mandem service manages a systemd user unit and runs only on Linux; this machine is ${host.platform}. Run \`mandem serve\` by hand here`);
    const layout = serviceLayout(host.env, request.consumer);
    if (request.action === "status") return await status(host, layout, request, out);
    if (request.action === "install") return await install(host, layout, request, out);
    if (request.action === "update") return await update(host, layout, request, out);
    return await remove(host, layout, request, out);
  } catch (error) {
    if (!(error instanceof ServiceRefused) && !(error instanceof Error)) throw error;
    out(`mandem service: ${error.message}`);
    return 1;
  }
}

// ---- shared pieces -------------------------------------------------------------------------------------------------

interface Dist {
  readonly from: string;
  readonly version: string;
  readonly folder: string;
  readonly name: string;
  readonly sha: Readonly<Record<(typeof binaries)[number], string>>;
  /** The text of SHA256SUMS, whose hash names the folder. */
  readonly sums: string;
}

/** Reads the operator's own build. The one thing run before --apply is `mandem-server --version`, which changes nothing. */
async function readDist(host: ServiceHost, from: string | undefined, layout: ServiceLayout, checks: string[]): Promise<Dist> {
  if (!from) refuse("--from DIST is required: the folder that `bun run build` made, holding mandem and mandem-server");
  for (const file of binaries) {
    const path = join(from, file);
    if (host.pathKind(path) !== "file") refuse(`${path} is not a file; build first with \`bun run build\`, and pass the dist folder`);
    if (!host.isExecutable(path)) refuse(`${path} is not executable`);
  }
  const version = versionFromOutput(await host.versionOutput(join(from, "mandem-server")));
  const sha = { "mandem-server": host.sha256(join(from, "mandem-server")), mandem: host.sha256(join(from, "mandem")) };
  const sums = sumsText(sha);
  const name = versionFolderName(version, host.sha256OfText(sums));
  const folder = join(layout.versions, name);
  for (const file of binaries) {
    const there = join(folder, file);
    if (host.pathKind(there) !== "none" && host.sha256(there) !== sha[file]) refuse(`${there} exists with other content than ${join(from, file)}, although its folder is named from both files. Mandem does not overwrite an installed version. ${folderAdvice(host, layout, folder)}`);
  }
  checks.push(`built version ${name} in ${from} (read by running ${join(from, "mandem-server")} --version, which changes nothing)`);
  return { from, version, folder, name, sha, sums };
}

/** Never advises deleting a folder that a `current` link names: a service may be running from it. */
function folderAdvice(host: ServiceHost, layout: ServiceLayout, folder: string): string {
  const users = host.listFolder(join(dirname(dirname(layout.current)))).filter((name) => name !== "current").map((name) => join(dirname(dirname(layout.current)), name, "current")).filter((link) => host.readLink(link) === folder);
  return users.length > 0 ? `${folder} is named by ${users.join(", ")}, so a service may run from it: do not delete it; restore its files from a copy of the same build`
    : "No current link names it; if it is damaged, move it away by hand and run the command again";
}

function stagingSteps(host: ServiceHost, layout: ServiceLayout, dist: Dist, planned: Set<string>): Step[] {
  return [
    ...folderSteps(host, dist.folder, publicFolder, planned),
    ...binaries.map((file) => copyStep(host, join(dist.from, file), join(dist.folder, file), 0o755)),
    writeStep(host, join(dist.folder, "SHA256SUMS"), dist.sums, 0o644),
  ];
}

function canonical(host: ServiceHost, path: string): string {
  if (host.pathKind(path) !== "none") return host.realPath(path);
  const folder = dirname(path);
  return host.pathKind(folder) === "none" ? path : join(host.realPath(folder), basename(path));
}

/** The units of other consumers, by what their command lines say about the port and the database. */
function otherUnits(host: ServiceHost, layout: ServiceLayout): { unit: string; port?: number; database: string }[] {
  if (host.pathKind(layout.unitFolder) !== "folder") return [];
  const found: { unit: string; port?: number; database: string }[] = [];
  for (const file of host.listFolder(layout.unitFolder)) {
    if (!/^mandem-.+\.service$/u.test(file) || file === layout.unitName) continue;
    const flags = unitFlags(host.readText(join(layout.unitFolder, file)) ?? "");
    if (!flags) continue;
    const named = flags.consumer === undefined ? undefined : serviceLayout(host.env, flags.consumer);
    const port = flags.port ?? (flags.consumer === undefined ? 8991 : undefined);
    const database = flags.database ?? named?.database ?? join(dirname(dirname(layout.stateFolder)), "coordination.sqlite");
    found.push({ unit: file, ...(port === undefined ? {} : { port }), database });
  }
  return found;
}

function refuseTaken(host: ServiceHost, layout: ServiceLayout, port: number, database: string): void {
  for (const other of otherUnits(host, layout)) {
    if (other.port === port) refuse(`Port ${port} is already named by ${other.unit}; a service needs its own port`);
    if (canonical(host, other.database) === canonical(host, database)) refuse(`The database ${database} is already named by ${other.unit}; two services must not share one database`);
  }
}

/** What a health answer says about the service: whether the database works (a Herdr that is away is not a failure), and which build runs. */
interface Observed {
  readonly answer?: HealthAnswer;
  readonly good: boolean;
  readonly sha?: string;
}

function observed(answer: HealthAnswer | undefined): Observed {
  const build = answer?.body.build as { sha256?: unknown } | undefined;
  const sha = typeof build?.sha256 === "string" ? build.sha256 : undefined;
  // 200 and 503 both mean the service runs with its database; a Herdr that is away is the 503. An `error` field means no database.
  const good = answer !== undefined && (answer.status === 200 || answer.status === 503) && answer.body.error === undefined;
  return { ...(answer ? { answer } : {}), good, ...(sha ? { sha } : {}) };
}

async function observe(host: ServiceHost, port: number): Promise<Observed> { return observed(await host.health(port)); }

/** The service runs this build, and its database works. A link that names a version proves neither. */
const runs = (seen: Observed, sha: string | undefined): boolean => seen.good && (sha === undefined || seen.sha === sha);

function describeRunning(seen: Observed): string {
  if (!seen.answer) return "it does not answer";
  if (!seen.good) return `it answers HTTP ${seen.answer.status}${seen.answer.body.error ? ` with an error (${String(seen.answer.body.error)})` : ""}`;
  return seen.sha ? `it runs the build ${seen.sha.slice(0, 12)}` : "it does not say which build it runs";
}

/**
 * Waits until the service answers with its database working and, when `sha` is given, as that build. The end is a
 * deadline on the clock, so the time each request takes counts.
 */
async function ready(host: ServiceHost, port: number, wait: { timeoutMs: number; intervalMs: number }, sha?: string): Promise<{ ok: boolean; answer?: Record<string, unknown> }> {
  const deadline = host.now().getTime() + wait.timeoutMs;
  for (;;) {
    const seen = await observe(host, port);
    if (runs(seen, sha) && seen.answer) return { ok: true, answer: { ...seen.answer.body } };
    if (host.now().getTime() >= deadline) return { ok: false };
    await host.sleep(wait.intervalMs);
  }
}

const defaultWait = { timeoutMs: 30_000, intervalMs: 500 };

function show(out: Out, title: string, checks: readonly string[], steps: readonly Step[], tail: readonly string[]): void {
  out(title);
  out("Checks:");
  for (const check of checks) out(`  - ${check}`);
  out("Plan, in this order:");
  steps.forEach((step) => step.lines.forEach((line, index) => out(index === 0 ? `  * ${line}` : `    ${line}`)));
  for (const line of tail) out(line);
}

/** Runs the steps that are not already in place, one by one, saying so. Stops at the first failure. */
async function execute(steps: readonly Step[], out: Out): Promise<boolean> {
  for (const step of steps) {
    if (step.inPlace) continue;
    try { await step.run(); out(`done: ${step.lines[0]}`); }
    catch (error) { out(`FAILED: ${step.lines[0]}: ${error instanceof Error ? error.message : String(error)}`); return false; }
  }
  return true;
}

function changed(steps: readonly Step[]): boolean { return steps.some((step) => !step.inPlace); }

/**
 * Refuses while a launch is starting. It passes when the connection is refused (nothing runs, so nothing can be starting)
 * or the answer is readable and nothing is starting. A timeout or an error refuses unless --force: something may run.
 */
async function guard(host: ServiceHost, port: number, force: boolean, checks: string[]): Promise<void> {
  const answer = await host.launches(port);
  if (answer.kind === "refused") { checks.push(`launches: nothing listens on port ${port}, so no launch can be starting`); return; }
  if (answer.kind === "unreadable") {
    if (!force) refuse(`The launch list of the service on port ${port} could not be read (${answer.reason}), so Mandem cannot tell whether a launch is starting. Try again, or run again with --force`);
    checks.push(`launches: could not be read (${answer.reason}); going on because of --force`);
    return;
  }
  const rows = answer.rows;
  const starting = rows.filter((row) => row.state === "starting");
  const uncertain = rows.filter((row) => row.state === "uncertain");
  checks.push(`launches: ${starting.length} starting, ${uncertain.length} uncertain`);
  for (const row of uncertain) checks.push(`  uncertain launch for ${row.session} on ${row.stream}: can be released after ${row.deadlineAt}`);
  if (starting.length === 0) return;
  const named = starting.map((row) => `${row.session} on ${row.stream}`).join(", ");
  if (!force) refuse(`A restart now would lose the answer of the launch that is starting (${named}) and turn it uncertain. Wait for it to finish, or run again with --force`);
  checks.push(`going on although a launch is starting (${named}), because of --force`);
}

function lingerNote(linger: string, checks: string[]): void {
  if (linger === "no") checks.push("linger is off, so the service stops when you log out and does not start at boot: run `loginctl enable-linger \"$USER\"` once (this command does not change it)");
  else if (linger === "unknown") checks.push("linger could not be read: check with `loginctl show-user \"$USER\" -p Linger`");
  else checks.push("linger is on, so the service starts at boot and survives a logout");
}

// ---- what is installed, read once, the same way by every command --------------------------------------------------------

/** The record of an update that did not finish, and whether the process that runs it still lives. */
interface UpdateState {
  readonly record?: UpdateRecord;
  /** Why the record could not be read; the file is there. */
  readonly unreadable?: string;
  /** The process that wrote the record, when it still runs: that update is not unfinished, it is going on. */
  readonly ownerRunning?: { readonly pid: number; readonly start: string };
}

interface Found {
  readonly unitText?: string;
  readonly flags?: UnitFlags;
  /** What `current` names, even a folder that is gone. */
  readonly target?: string;
  /** From the database the unit names, or the default one when there is no unit. */
  readonly database: string;
  readonly state: StateFolders;
  readonly update?: UpdateState;
}

/** The one place that reads the unit, the link and the update record. Install, update, remove and status all ask it. */
function readInstalled(host: ServiceHost, layout: ServiceLayout): Found {
  const unitText = host.readText(layout.unitFile);
  const flags = unitText === undefined ? undefined : unitFlags(unitText);
  const database = flags?.database ?? layout.database;
  const state = stateFolders(database);
  const text = host.readText(state.record);
  let update: UpdateState | undefined;
  if (text !== undefined) {
    try {
      const record = parseUpdateRecord(text, state.record);
      const alive = host.processStart(record.owner.pid) === record.owner.start && record.owner.pid !== host.pid;
      update = { record, ...(alive ? { ownerRunning: record.owner } : {}) };
    } catch (error) { update = { unreadable: error instanceof Error ? error.message : String(error) }; }
  }
  const target = host.readLink(layout.current);
  return { ...(unitText === undefined ? {} : { unitText }), ...(flags ? { flags } : {}), ...(target === undefined ? {} : { target }), database, state, ...(update ? { update } : {}) };
}

const installedAnything = (found: Found): boolean => found.unitText !== undefined || found.target !== undefined;

/** An update that is going on stops every other command that would change the same files. */
function refuseWhileRunning(layout: ServiceLayout, found: Found): void {
  const owner = found.update?.ownerRunning;
  if (owner) refuse(`An update of ${layout.name} is still running (process ${owner.pid}, record ${found.state.record}). Wait for it to end; if it hangs, stop that process, then run this command again`);
}

const unfinishedUpdate = (layout: ServiceLayout, found: Found): string => installedAnything(found)
  ? `An update of ${layout.name} was started and did not finish (${found.state.record}). Run \`mandem service update --consumer ${layout.name}\` first: it finishes the update or puts the previous version back`
  : `A record of an update of ${layout.name} is left (${found.state.record}), but there is no unit and no link, so there is nothing to settle. Run \`mandem service remove --consumer ${layout.name} --apply\` to delete the record`;

// ---- install -------------------------------------------------------------------------------------------------------

async function install(host: ServiceHost, layout: ServiceLayout, request: ServiceRequest, out: Out): Promise<number> {
  const port = servicePort(request.port);
  if (request.launchConfig && request.noLaunch) refuse("--launch-config and --no-launch cannot be combined");
  if (!request.launchConfig && !request.noLaunch) refuse("Say whether this service starts agents: --launch-config FILE (it launches, and takes the database lock) or --no-launch (it never starts agents)");
  if (request.noHerdr && request.launchConfig) refuse("--no-herdr cannot be combined with --launch-config: a service that starts agents needs Herdr");
  const found = readInstalled(host, layout);
  if (found.update) { refuseWhileRunning(layout, found); refuse(unfinishedUpdate(layout, found)); }
  const state = stateFolders(layout.database);
  const checks: string[] = [`consumer ${layout.name}, port ${port}, database ${layout.database}`];
  const dist = await readDist(host, request.from, layout, checks);
  if (request.launchConfig) {
    const profiles = host.launchProfiles(request.launchConfig);
    checks.push(`launch file ${request.launchConfig} is valid; profiles: ${profiles.map((profile) => `${profile.name} (${profile.kind})`).join(", ")}`);
  } else checks.push("no launch file: this service never starts agents, POST /launches answers 503, and it takes no database lock");
  let herdr: ServiceWords["herdr"] = "none";
  if (request.noHerdr) checks.push("Herdr is off (--no-herdr)");
  else {
    const asked = request.herdrCommand;
    const command = asked !== undefined ? (asked.includes("/") ? asked : host.findOnPath(asked)) : (host.env.HERDR_BIN_PATH || host.findOnPath("herdr"));
    // A link to the program is fine: package managers install commands that way.
    if (!command) refuse("No herdr command found: pass --herdr-command PATH, or --no-herdr for a service that does not use Herdr");
    if (host.pathKind(command) !== "file" || !host.isExecutable(command)) refuse(`The herdr command ${command} is not an executable file`);
    herdr = { command, ...(request.herdrSocket ? { socket: request.herdrSocket } : {}) };
    checks.push(`Herdr command ${command}${request.herdrSocket ? `, socket ${request.herdrSocket}` : ""}`);
  }
  refuseTaken(host, layout, port, layout.database);
  checks.push("no other mandem-*.service unit names this port or database");
  const words: ServiceWords = { name: layout.name, port, current: layout.current, herdr, database: layout.database, ...(request.launchConfig ? { launchFile: layout.launchFile } : {}) };
  const text = unitText(words);
  const unitThere = host.pathKind(layout.unitFile) !== "none";
  if (unitThere) {
    if (host.readText(layout.unitFile) !== text) refuse(`${layout.unitName} is already installed with other settings. Use \`mandem service update --from DIST\` to change the version, or \`mandem service remove\` and install again`);
    const target = host.readLink(layout.current);
    if (target !== undefined && target !== dist.folder) refuse(`${layout.current} names ${target}, not ${dist.folder}. Use \`mandem service update --from DIST\` to change the version`);
    if (request.launchConfig && host.pathKind(layout.launchFile) === "file" && host.sha256(layout.launchFile) !== host.sha256(request.launchConfig)) refuse(`The installed launch file ${layout.launchFile} differs from ${request.launchConfig}. Use \`mandem service update --launch-config FILE\``);
  } else if (!(await host.canBind(port))) refuse(`Port ${port} on 127.0.0.1 is in use now; pick another port`);
  lingerNote(await host.linger(), checks);
  if (!host.journalIsPersistent()) checks.push("the journal is not persistent (no /var/log/journal), so logs are lost at reboot: see `man journald.conf`, Storage=");
  const planned = new Set<string>();
  const files: Step[] = [
    ...folderSteps(host, layout.unitFolder, publicFolder, planned),
    ...stagingSteps(host, layout, dist, planned),
    ...folderSteps(host, dirname(layout.current), publicFolder, planned),
    ...folderSteps(host, state.folder, privateFolder, planned),
    ...folderSteps(host, state.backups, privateFolder, planned),
    ...(request.launchConfig ? [...folderSteps(host, layout.configFolder, privateFolder, planned), copyStep(host, request.launchConfig, layout.launchFile, 0o600)] : []),
    writeStep(host, layout.unitFile, text, unitMode),
    linkStep(host, layout.current, dist.folder),
  ];
  // Done only when the files are in place, the unit is active, and the service says it runs this build with its database working.
  const seen = await observe(host, port);
  const active = (await host.isActive(layout.unitName)) === "active";
  const settled = !changed(files) && active && runs(seen, dist.sha["mandem-server"]);
  // `enable --now` starts a unit that is not running and leaves one that runs alone, so an active unit is restarted.
  if (!changed(files) && !settled) checks.push(`everything is in place, but the service is not running as installed (unit ${active ? "active" : "not active"}; ${describeRunning(seen)}): the commands below ${active ? "restart" : "start"} it`);
  const steps = [...files, systemdStep(host, { kind: "daemon-reload" }, settled), systemdStep(host, { kind: "enable-now", unit: layout.unitName }, settled),
    ...(active && !settled ? [systemdStep(host, { kind: "restart", unit: layout.unitName })] : [])];
  const wait = request.wait ?? defaultWait;
  const tail = [
    changed(steps) ? `Then it waits up to ${wait.timeoutMs / 1000} seconds for http://127.0.0.1:${port}/health to answer as the build ${dist.name}.` : "Nothing to change.",
    `Logs: ${layout.journalCommand}`,
    `Check it afterwards: MANDEM_COORD_URL=http://127.0.0.1:${port} mandem health`,
    request.apply ? "" : "Nothing was changed. Run the same command with --apply to do this.",
  ].filter((line) => line !== "");
  show(out, `mandem service install ${layout.name}${request.apply ? " --apply" : " (plan only)"}`, checks, steps, tail);
  if (!request.apply || !changed(steps)) return 0;
  if (!(await execute(steps, out))) return 1;
  const answer = await ready(host, port, wait, dist.sha["mandem-server"]);
  if (!answer.ok) { out(`The unit is installed and started, but http://127.0.0.1:${port}/health did not answer as the build ${dist.name} in ${wait.timeoutMs / 1000} seconds. Read the log: ${layout.journalCommand}. Running the same command again waits again`); return 1; }
  out(`The service answers on port ${port}${answer.answer?.herdr === "disconnected" ? ` (Herdr is away: ${String(answer.answer.herdrReason ?? "no reason given")})` : ""}.`);
  return 0;
}

// ---- update --------------------------------------------------------------------------------------------------------

interface InstalledUnit { readonly port: number; readonly database: string; readonly state: StateFolders; readonly launchFile?: string }

function installedUnit(layout: ServiceLayout, found: Found): InstalledUnit {
  if (found.unitText === undefined || found.target === undefined) refuse(`${layout.name} is not installed (${layout.unitFile} or ${layout.current} is missing). Run \`mandem service install\` first`);
  const flags = found.flags;
  if (!flags || flags.port === undefined) refuse(`${layout.unitFile} has no --port in its ExecStart, so Mandem cannot tell where the service listens; it was not written by \`mandem service install\``);
  // The unit names its database; a unit without --db is read as the service reads it, from the consumer's name.
  return { port: flags.port, database: found.database, state: found.state, ...(flags.launchFile ? { launchFile: flags.launchFile } : {}) };
}

function restoreCommands(layout: ServiceLayout, database: string, backup: string): string[] {
  return [
    "To put the database back from the backup by hand (everything written after the backup is lost):",
    `  ${commandLine("systemctl", ["--user", "stop", layout.unitName])}`,
    `  ${commandLine("cp", ["--", backup, database])}`,
    `  ${commandLine("rm", ["-f", `${database}-wal`, `${database}-shm`])}`,
    `  ${commandLine("systemctl", ["--user", "start", layout.unitName])}`,
  ];
}

/** The steps that put the previous version back: link, launch file, restart. Deleting the record comes last, once it runs. */
function returnSteps(host: ServiceHost, layout: ServiceLayout, state: StateFolders, record: UpdateRecord, seen: Observed): { steps: Step[]; drop: Step } {
  const link = linkStep(host, layout.current, record.previous.target);
  const launch = record.launchFile.replaced && record.launchFile.path !== undefined && record.launchFile.previousText !== undefined
    ? writeStep(host, record.launchFile.path, record.launchFile.previousText, 0o600, false) : undefined;
  const back = link.inPlace && (launch?.inPlace ?? true) && record.previous.sha256 !== undefined && runs(seen, record.previous.sha256)
    // An update that changed only the launch file keeps the same build, so the build alone proves nothing: it restarts unless it already finished a restart with the old file.
    && record.previous.target !== record.next.target;
  const restart = systemdStep(host, { kind: "restart", unit: layout.unitName }, back);
  return { steps: [link, ...(launch ? [launch] : []), restart], drop: removeStep(host, state.record, "update record") };
}

/** Puts the previous version back and waits for it. The record is deleted only when it answers, so a rerun can try again. */
async function putBack(host: ServiceHost, layout: ServiceLayout, state: StateFolders, record: UpdateRecord, wait: { timeoutMs: number; intervalMs: number }, out: Out, steps?: { steps: Step[]; drop: Step }): Promise<boolean> {
  const plan = steps ?? returnSteps(host, layout, state, record, await observe(host, record.port));
  const done = await execute(plan.steps, out);
  const old = done ? await ready(host, record.port, wait, record.previous.sha256) : { ok: false };
  if (old.ok) { await plan.drop.run(); return true; }
  try { await host.runSystemd({ kind: "stop", unit: layout.unitName }); } catch { /* the unit may already be stopped */ }
  return false;
}

/** What to tell after the new version did not stay: where the data is, whether the schema moved, and how to restore. */
async function reportReturn(host: ServiceHost, layout: ServiceLayout, state: StateFolders, record: UpdateRecord, database: string, back: boolean, out: Out): Promise<void> {
  const previous = basename(record.previous.target);
  if (back) out(`The previous version ${previous} is running again${record.launchFile.replaced ? ", with the launch file it had before" : ""}.`);
  else out(`The previous version did not come back either. The unit ${layout.unitName} is left stopped, and ${state.record} stays: run \`mandem service update --consumer ${layout.name}\` to try again. Read the log: ${layout.journalCommand}`);
  if (record.backup === undefined) return;
  out(`The database backup taken before the update is ${record.backup}.`);
  const after = await host.schemaDigest(database).catch(() => undefined);
  if (record.schemaBefore === undefined || after === undefined) out("The database schema could not be compared, so assume the new version may have changed it.");
  else if (record.schemaBefore !== after) out("The database schema changed while the new version ran, so the previous version may not be able to read the database. Restore the backup.");
  else out("The database schema did not change, so the previous version runs on a database it can read. Restore the backup only to undo data changes.");
  for (const line of restoreCommands(layout, database, record.backup)) out(line);
}

async function update(host: ServiceHost, layout: ServiceLayout, request: ServiceRequest, out: Out): Promise<number> {
  const found = readInstalled(host, layout);
  if (found.update) {
    refuseWhileRunning(layout, found);
    if (!installedAnything(found)) refuse(unfinishedUpdate(layout, found));
  }
  const unit = installedUnit(layout, found);
  if (found.update) {
    if (!found.update.record) refuse(`${found.update.unreadable ?? "The update record cannot be read"}`);
    return settle(host, layout, request, unit, found.update.record, out);
  }
  const state = unit.state;
  const checks: string[] = [`consumer ${layout.name} listens on port ${unit.port}, database ${unit.database}`];
  const dist = await readDist(host, request.from, layout, checks);
  const previous = found.target!;
  const seen = await observe(host, unit.port);
  if (previous === dist.folder && request.launchConfig === undefined) {
    if (runs(seen, dist.sha["mandem-server"])) { out(`${layout.name} already runs ${dist.name}. Nothing to update.`); return 0; }
    checks.push(`${layout.current} already names ${dist.name}, but ${describeRunning(seen)}: this update restarts the service`);
  }
  if (request.launchConfig !== undefined && unit.launchFile === undefined) refuse(`${layout.name} was installed with --no-launch, so it takes no launch file. Remove it and install it again to give it one`);
  const launchFile = request.launchConfig ?? unit.launchFile;
  if (launchFile !== undefined) {
    const profiles = host.launchProfiles(launchFile);
    checks.push(`launch file ${launchFile} is valid; profiles: ${profiles.map((profile) => `${profile.name} (${profile.kind})`).join(", ")}`);
  }
  await guard(host, unit.port, request.force, checks);
  const wait = request.wait ?? defaultWait;
  const startedAt = host.now();
  const stamp = startedAt.toISOString().replace(/[:.]/gu, "-");
  const backup = join(state.backups, `coordination-${stamp}-${basename(previous)}.sqlite`);
  const hasDatabase = host.pathKind(unit.database) === "file";
  const previousSha = host.pathKind(join(previous, "mandem-server")) === "file" ? host.sha256(join(previous, "mandem-server")) : undefined;
  const launchPath = unit.launchFile;
  const previousLaunch = request.launchConfig !== undefined && launchPath !== undefined ? host.readText(launchPath) : undefined;
  const base: UpdateRecord = {
    startedAt: startedAt.toISOString(), phase: "started", owner: { pid: host.pid, start: host.processStart(host.pid) ?? "unknown" }, port: unit.port,
    previous: { target: previous, ...(previousSha ? { sha256: previousSha } : {}) }, next: { target: dist.folder, sha256: dist.sha["mandem-server"] },
    launchFile: request.launchConfig !== undefined && launchPath !== undefined
      ? { replaced: true, path: launchPath, newSha256: host.sha256(request.launchConfig), ...(previousLaunch === undefined ? {} : { previousText: previousLaunch }) } : { replaced: false },
    ...(hasDatabase ? { backup } : {}),
  };
  const recordStep = writeStep(host, state.record, updateRecordText(base), 0o600);
  const planned = new Set<string>();
  const staging = [...stagingSteps(host, layout, dist, planned), ...folderSteps(host, state.backups, privateFolder, planned)];
  const backupLines = hasDatabase ? [`back up the database with VACUUM INTO: ${unit.database} -> ${backup} (the lock file DATABASE.owner is never copied; the schema digest is added to the record when the update starts)`]
    : [`no database at ${unit.database} yet, so there is nothing to back up`];
  const launchStep = request.launchConfig !== undefined && launchPath !== undefined ? copyStep(host, request.launchConfig, launchPath, 0o600) : undefined;
  const link = linkStep(host, layout.current, dist.folder);
  const restart = systemdStep(host, { kind: "restart", unit: layout.unitName });
  const steps: Step[] = [recordStep, ...staging, noteStep(...backupLines), noteStep(`ask again whether a launch is starting, just before ${layout.current} moves`),
    ...(launchStep ? [launchStep] : []), link, restart,
    noteStep(`wait up to ${wait.timeoutMs / 1000} seconds for http://127.0.0.1:${unit.port}/health to answer as the build ${dist.name} with its database working (HTTP 200, or 503 when Herdr is away, which is not a failure)`),
    noteStep(`delete ${state.record} once it does`),
    noteStep(`if it does not: move ${layout.current} back to ${previous}${launchStep ? ", write the old launch file back" : ""}, restart, wait for the previous build, delete the record, exit with an error, and print the backup and the commands to restore it by hand`)];
  const tail = [request.apply ? "" : "Nothing was changed. Run the same command with --apply to do this.", `Logs: ${layout.journalCommand}`].filter((line) => line !== "");
  show(out, `mandem service update ${layout.name}${request.apply ? " --apply" : " (plan only)"}`, checks, steps, tail);
  if (!request.apply) return 0;
  // Nothing has changed until the record is written; from then on a rerun knows what this update was doing.
  const schemaBefore = hasDatabase ? await host.schemaDigest(unit.database).catch(() => undefined) : undefined;
  const started: UpdateRecord = { ...base, ...(schemaBefore ? { schemaBefore } : {}) };
  const abandon = (): void => { try { host.removeFile(state.record); } catch { /* the record stays; the next update settles it */ } };
  try { host.writeFile(state.record, updateRecordText(started), 0o600); out(`done: wrote ${state.record}`); }
  catch (error) { out(`FAILED: writing ${state.record}: ${error instanceof Error ? error.message : String(error)}. Nothing was changed`); return 1; }
  if (!(await execute(staging, out))) { abandon(); return 1; }
  if (hasDatabase) {
    try { await host.backupDatabase(unit.database, backup); out(`done: backed up the database to ${backup}`); }
    catch (error) { abandon(); out(`FAILED: backing up the database: ${error instanceof Error ? error.message : String(error)}. Nothing else was changed except the new version folder`); return 1; }
  }
  try { await guard(host, unit.port, request.force, []); }
  catch (error) { abandon(); out(`${error instanceof Error ? error.message : String(error)}. Nothing was moved; the new version folder and the backup stay`); return 1; }
  let failure = "";
  try {
    if (launchStep) { await launchStep.run(); out(`done: ${launchStep.lines[0]}`); }
    await link.run(); await restart.run(); out(`done: ${link.lines[0]}`); out(`done: ${restart.lines[0]}`);
    // The restart has returned: from here, the new build running with the new launch file is a finished update.
    try { host.writeFile(state.record, updateRecordText({ ...started, phase: "restarted" }), 0o600); } catch { /* the phase stays "started": a rerun then restarts, which is safe */ }
  } catch (error) { failure = error instanceof Error ? error.message : String(error); }
  const answer = failure === "" ? await ready(host, unit.port, wait, dist.sha["mandem-server"]) : { ok: false };
  if (answer.ok) {
    host.removeFile(state.record);
    const away = answer.answer?.herdr === "disconnected";
    out(`${layout.name} now runs ${dist.name} and answers on port ${unit.port}.${away ? ` Herdr is away (${String(answer.answer?.herdrReason ?? "no reason given")}); that is not a failure of this update.` : ""}`);
    out(`Backup of the database before the update: ${hasDatabase ? backup : "none (there was no database)"}`);
    return 0;
  }
  out(`${layout.name} did not answer as ${dist.name} on port ${unit.port} within ${wait.timeoutMs / 1000} seconds${failure ? ` (${failure})` : ""}. Putting ${basename(previous)} back.`);
  const back = await putBack(host, layout, state, started, wait, out);
  await reportReturn(host, layout, state, started, unit.database, back, out);
  return 1;
}

/** True when the update that the record describes has done everything it set out to do. */
function updateIsDone(host: ServiceHost, layout: ServiceLayout, record: UpdateRecord, seen: Observed, link: string | undefined): boolean {
  if (link !== record.next.target || !runs(seen, record.next.sha256)) return false;
  const file = record.launchFile;
  if (file.replaced && file.path !== undefined && file.newSha256 !== undefined && !(host.pathKind(file.path) === "file" && host.sha256(file.path) === file.newSha256)) return false;
  // Moving to another build is proved by the build that runs. An update to the same build (a new launch file) is proved only by its restart.
  return record.previous.target !== record.next.target || record.phase === "restarted";
}

/** Finishes an update that was interrupted: the new version stays when it runs and answers, otherwise the previous one is put back. */
async function settle(host: ServiceHost, layout: ServiceLayout, request: ServiceRequest, unit: InstalledUnit, record: UpdateRecord, out: Out): Promise<number> {
  const wait = request.wait ?? defaultWait;
  const seen = await observe(host, record.port);
  const link = host.readLink(layout.current);
  const checks = [
    `an update of ${layout.name} from ${basename(record.previous.target)} to ${basename(record.next.target)} started at ${record.startedAt} and did not finish (${unit.state.record})`,
    `${layout.current} names ${link === undefined ? "nothing" : basename(link)}; ${describeRunning(seen)}`,
  ];
  // A build given with --from is only compared with the update that is settled; settling never installs it.
  let asked: string | undefined;
  if (request.from !== undefined) {
    const dist = await readDist(host, request.from, layout, []);
    if (dist.folder !== record.next.target) { asked = dist.name; checks.push(`you asked for ${dist.name}, which is not the build of the update that did not finish; settling does not install it`); }
  }
  const title = `mandem service update ${layout.name}${request.apply ? " --apply" : " (plan only)"}, settling the update that did not finish`;
  const tail = [request.apply ? "" : "Nothing was changed. Run the same command with --apply to do this."].filter((line) => line !== "");
  const notInstalled = (): string => `You asked for ${asked}, which was NOT installed. Run \`mandem service update --consumer ${layout.name} --from DIST\` again to install it.`;
  if (updateIsDone(host, layout, record, seen, link)) {
    const drop = removeStep(host, unit.state.record, "update record");
    show(out, title, [...checks, `the new version ${basename(record.next.target)} runs and answers, so the update did finish`], [drop], tail);
    if (!request.apply) return 0;
    await drop.run();
    out(`${layout.name} runs ${basename(record.next.target)} and answers on port ${record.port}. The update has finished.`);
    if (asked !== undefined) { out(notInstalled()); return 1; }
    return 0;
  }
  if (host.pathKind(record.previous.target) !== "folder") {
    refuse(`The update did not finish and the new version does not run as it should, but the previous version's folder ${record.previous.target} is gone, so it cannot be put back. `
      + `Nothing was changed. The way out keeps the database: run \`mandem service remove --consumer ${layout.name} --force --apply\`, then \`mandem service install --consumer ${layout.name} --from DIST ...\` with a build that works`);
  }
  await guard(host, record.port, request.force, checks);
  const plan = returnSteps(host, layout, unit.state, record, seen);
  show(out, title, [...checks, "the new version does not run as it should, so the previous version is put back"],
    [...plan.steps, noteStep(`wait up to ${wait.timeoutMs / 1000} seconds for the previous build to answer`), plan.drop], tail);
  if (!request.apply) return 0;
  const back = await putBack(host, layout, unit.state, record, wait, out, plan);
  await reportReturn(host, layout, unit.state, record, unit.database, back, out);
  if (back) out(`The update did not finish and has been undone. Run \`mandem service update --consumer ${layout.name} --from DIST\` to try again.`);
  if (asked !== undefined) out(notInstalled());
  return 1;
}

// ---- remove --------------------------------------------------------------------------------------------------------

async function remove(host: ServiceHost, layout: ServiceLayout, request: ServiceRequest, out: Out): Promise<number> {
  const found = readInstalled(host, layout);
  const flags = found.flags;
  const present = installedAnything(found) || host.isLink(layout.current) || found.update !== undefined;
  const checks: string[] = [`consumer ${layout.name}`];
  if (!present) { out(`${layout.name} is not installed (no ${layout.unitFile}, no ${layout.current}). Nothing to remove.`); return 0; }
  if (found.update) {
    refuseWhileRunning(layout, found);
    // With no unit and no link there is nothing to settle, so the record alone needs no --force.
    if (installedAnything(found) && !request.force) refuse(`${unfinishedUpdate(layout, found)}. Or run \`remove\` again with --force, which also deletes that record`);
    checks.push(installedAnything(found) ? `going on although an update did not finish, because of --force; ${found.state.record} is deleted` : `${found.state.record} is left over from an update; it is deleted`);
  }
  if (flags?.port !== undefined) await guard(host, flags.port, request.force, checks);
  const unitThere = found.unitText !== undefined;
  const steps: Step[] = [
    ...(unitThere ? [systemdStep(host, { kind: "disable-now", unit: layout.unitName })] : []),
    removeStep(host, layout.unitFile, "unit file"),
    // Always: a reload that failed the first time is done the second, and a reload that is not needed is harmless.
    systemdStep(host, { kind: "daemon-reload" }),
    removeStep(host, layout.current, "link"),
    removeStep(host, found.state.record, "update record"),
    noteStep("kept, never deleted by this command:", `  database and its lock file: ${found.database} (and DATABASE.owner beside it)`, `  backups: ${found.state.backups}`,
      `  installed versions: ${layout.versions}`, `  launch file and configuration: ${layout.configFolder}`),
  ];
  show(out, `mandem service remove ${layout.name}${request.apply ? " --apply" : " (plan only)"}`, checks, steps, [request.apply ? "" : "Nothing was changed. Run the same command with --apply to do this."].filter((line) => line !== ""));
  if (!request.apply) return 0;
  return (await execute(steps, out)) ? 0 : 1;
}

// ---- status --------------------------------------------------------------------------------------------------------

function updateLines(layout: ServiceLayout, found: Found, out: Out): void {
  const update = found.update;
  if (!update) return;
  if (!update.record) { out(`UPDATE RECORD UNREADABLE: ${update.unreadable ?? "unknown"}`); return; }
  const record = update.record;
  const what = `from ${basename(record.previous.target)} to ${basename(record.next.target)}, started ${record.startedAt}${record.backup ? `; backup ${record.backup}` : ""}`;
  if (update.ownerRunning) out(`UPDATE RUNNING: ${what}; process ${update.ownerRunning.pid} is still running`);
  else out(`UPDATE NOT FINISHED: ${what}. ${installedAnything(found) ? `Run \`mandem service update --consumer ${layout.name}\` to finish it or put the previous version back` : `There is no unit and no link: \`mandem service remove --consumer ${layout.name} --apply\` deletes the record`}`);
}

async function status(host: ServiceHost, layout: ServiceLayout, request: ServiceRequest, out: Out): Promise<number> {
  const found = readInstalled(host, layout);
  const target = found.target;
  if (!installedAnything(found)) {
    out(`${layout.name} is not installed (no ${layout.unitFile}, no ${layout.current}).`);
    updateLines(layout, found, out);
    return 1;
  }
  const flags = found.flags;
  const port = flags?.port ?? (request.port === undefined ? undefined : servicePort(request.port));
  out(`service ${layout.unitName}: ${found.unitText === undefined ? "unit file missing" : await host.isActive(layout.unitName)}`);
  out(`linked version: ${target === undefined ? "no current link" : `${basename(target)} (${target})`}`);
  const answer = port === undefined ? undefined : await host.health(port);
  const seen = observed(answer);
  const linkedSha = target !== undefined && host.pathKind(join(target, "mandem-server")) === "file" ? host.sha256(join(target, "mandem-server")) : undefined;
  if (port === undefined) out("health: the port is unknown; pass --port");
  else if (!answer) out(`health: no answer on http://127.0.0.1:${port}/health`);
  else {
    const body = answer.body;
    const build = body.build as { version?: unknown; sha256?: unknown } | undefined;
    out(`running build: ${build ? `${String(build.version ?? "unknown version")}, sha256 ${typeof build.sha256 === "string" ? build.sha256.slice(0, 12) : "unknown"}` : "the service does not say"}${seen.sha !== undefined && linkedSha !== undefined ? (seen.sha === linkedSha ? " (the linked version)" : " (NOT the linked version)") : ""}`);
    out(`health: HTTP ${answer.status}, ok ${String(body.ok)}${body.error ? `, error ${String(body.error)}` : ""}`);
    out(`herdr: ${String(body.herdr)}${body.herdrReason ? ` (${String(body.herdrReason)})` : ""}${body.herdrSince ? ` since ${String(body.herdrSince)}` : ""}`);
    out(`wakes: ${String(body.pendingWakes ?? 0)} waiting for a reconnect, ${String(body.possiblyDeliveredWakes ?? 0)} possibly delivered`);
    const launches = body.launches as { starting?: number; uncertain?: number; earliestRelease?: string } | undefined;
    if (launches) out(`launches: ${launches.starting ?? 0} starting, ${launches.uncertain ?? 0} uncertain${launches.earliestRelease ? `, the first can be released after ${launches.earliestRelease}` : ""}`);
  }
  updateLines(layout, found, out);
  const notes: string[] = [];
  lingerNote(await host.linger(), notes);
  for (const note of notes) out(`linger: ${note}`);
  out(`logs: ${layout.journalCommand}`);
  return 0;
}
