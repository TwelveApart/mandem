/** @fileoverview `mandem service install | update | remove | status`: a printed plan first, and the same steps run with --apply. */
import {
  basename, commandLine, dirname, join, serviceLayout, servicePort, unitFlags, unitText, versionFolderName, versionFromOutput,
  type ServiceLayout, type ServiceWords,
} from "../domain/service-layout";
import type { ServiceHost } from "./ports/service-host";
import { copyStep, folderStep, linkStep, noteStep, removeStep, systemdStep, writeStep, type Step } from "./service-steps";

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
  const name = versionFolderName(version, sha["mandem-server"]);
  const folder = join(layout.versions, name);
  for (const file of binaries) {
    const there = join(folder, file);
    if (host.pathKind(there) !== "none" && host.sha256(there) !== sha[file]) refuse(`${there} exists with other content than ${join(from, file)}; Mandem does not overwrite an installed version. Remove that folder by hand if it is damaged`);
  }
  checks.push(`built version ${name} in ${from} (read by running ${join(from, "mandem-server")} --version, which changes nothing)`);
  return { from, version, folder, name, sha };
}

function stagingSteps(host: ServiceHost, layout: ServiceLayout, dist: Dist): Step[] {
  const sums = binaries.map((file) => `${dist.sha[file]}  ${file}\n`).join("");
  return [
    folderStep(host, layout.versions, publicFolder),
    folderStep(host, dist.folder, publicFolder),
    ...binaries.map((file) => copyStep(host, join(dist.from, file), join(dist.folder, file), 0o755)),
    writeStep(host, join(dist.folder, "SHA256SUMS"), sums, 0o644),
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

async function ready(host: ServiceHost, port: number, wait: { timeoutMs: number; intervalMs: number }): Promise<{ ok: boolean; answer?: Record<string, unknown> }> {
  for (let waited = 0; waited <= wait.timeoutMs; waited += wait.intervalMs) {
    const answer = await host.health(port);
    // 200 and 503 both mean the service runs with its database; a Herdr that is away is the 503. An `error` field means no database.
    if (answer && (answer.status === 200 || answer.status === 503) && answer.body.error === undefined) return { ok: true, answer: { ...answer.body } };
    await host.sleep(wait.intervalMs);
  }
  return { ok: false };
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

async function guard(host: ServiceHost, port: number, force: boolean, checks: string[]): Promise<void> {
  const rows = await host.launches(port);
  if (rows === undefined) { checks.push(`launches: the service does not answer on port ${port}, so no launch can be starting`); return; }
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

// ---- install -------------------------------------------------------------------------------------------------------

async function install(host: ServiceHost, layout: ServiceLayout, request: ServiceRequest, out: Out): Promise<number> {
  const port = servicePort(request.port);
  if (request.launchConfig && request.noLaunch) refuse("--launch-config and --no-launch cannot be combined");
  if (!request.launchConfig && !request.noLaunch) refuse("Say whether this service starts agents: --launch-config FILE (it launches, and takes the database lock) or --no-launch (it never starts agents)");
  if (request.noHerdr && request.launchConfig) refuse("--no-herdr cannot be combined with --launch-config: a service that starts agents needs Herdr");
  const checks: string[] = [`consumer ${layout.name}, port ${port}, database ${layout.database}`];
  const dist = await readDist(host, request.from, layout, checks);
  if (request.launchConfig) {
    const profiles = host.launchProfiles(request.launchConfig);
    checks.push(`launch file ${request.launchConfig} is valid; profiles: ${profiles.map((profile) => `${profile.name} (${profile.kind})`).join(", ")}`);
  } else checks.push("no launch file: this service never starts agents, POST /launches answers 503, and it takes no database lock");
  let herdr: ServiceWords["herdr"] = "none";
  if (request.noHerdr) checks.push("Herdr is off (--no-herdr)");
  else {
    const command = request.herdrCommand ?? host.env.HERDR_BIN_PATH ?? host.findOnPath("herdr");
    if (!command) refuse("No herdr command found: pass --herdr-command PATH, or --no-herdr for a service that does not use Herdr");
    if (host.pathKind(command) !== "file" || !host.isExecutable(command)) refuse(`The herdr command ${command} is not an executable file`);
    herdr = { command, ...(request.herdrSocket ? { socket: request.herdrSocket } : {}) };
    checks.push(`Herdr command ${command}${request.herdrSocket ? `, socket ${request.herdrSocket}` : ""}`);
  }
  refuseTaken(host, layout, port, layout.database);
  checks.push("no other mandem-*.service unit names this port or database");
  const words: ServiceWords = { name: layout.name, port, current: layout.current, herdr, ...(request.launchConfig ? { launchFile: layout.launchFile } : {}) };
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
  const files: Step[] = [
    folderStep(host, layout.unitFolder, publicFolder),
    ...stagingSteps(host, layout, dist),
    folderStep(host, dirname(layout.current), publicFolder),
    folderStep(host, layout.stateFolder, privateFolder),
    folderStep(host, layout.backups, privateFolder),
    ...(request.launchConfig ? [folderStep(host, layout.configFolder, privateFolder), copyStep(host, request.launchConfig, layout.launchFile, 0o600)] : []),
    writeStep(host, layout.unitFile, text, unitMode),
    linkStep(host, layout.current, dist.folder),
  ];
  const settled = !changed(files) && (await host.isActive(layout.unitName)) === "active";
  const steps = [...files, systemdStep(host, { kind: "daemon-reload" }, settled), systemdStep(host, { kind: "enable-now", unit: layout.unitName }, settled)];
  const wait = request.wait ?? defaultWait;
  const tail = [
    changed(steps) ? `Then it waits up to ${wait.timeoutMs / 1000} seconds for http://127.0.0.1:${port}/health to answer.` : "Nothing to change.",
    `Logs: ${layout.journalCommand}`,
    `Check it afterwards: MANDEM_COORD_URL=http://127.0.0.1:${port} mandem health`,
    request.apply ? "" : "Nothing was changed. Run the same command with --apply to do this.",
  ].filter((line) => line !== "");
  show(out, `mandem service install ${layout.name}${request.apply ? " --apply" : " (plan only)"}`, checks, steps, tail);
  if (!request.apply || !changed(steps)) return 0;
  if (!(await execute(steps, out))) return 1;
  const answer = await ready(host, port, wait);
  if (!answer.ok) { out(`The unit is installed and started, but http://127.0.0.1:${port}/health did not answer in ${wait.timeoutMs / 1000} seconds. Read the log: ${layout.journalCommand}`); return 1; }
  out(`The service answers on port ${port}${answer.answer?.herdr === "disconnected" ? ` (Herdr is away: ${String(answer.answer.herdrReason ?? "no reason given")})` : ""}.`);
  return 0;
}

// ---- update --------------------------------------------------------------------------------------------------------

function installedUnit(host: ServiceHost, layout: ServiceLayout): { port: number; launchFile?: string } {
  const text = host.readText(layout.unitFile);
  if (text === undefined || host.readLink(layout.current) === undefined) refuse(`${layout.name} is not installed (${layout.unitFile} or ${layout.current} is missing). Run \`mandem service install\` first`);
  const flags = unitFlags(text);
  if (!flags || flags.port === undefined) refuse(`${layout.unitFile} has no --port in its ExecStart, so Mandem cannot tell where the service listens; it was not written by \`mandem service install\``);
  return { port: flags.port, ...(flags.launchFile ? { launchFile: flags.launchFile } : {}) };
}

function restoreCommands(layout: ServiceLayout, backup: string): string[] {
  const base = layout.database;
  return [
    "To put the database back from the backup by hand (everything written after the backup is lost):",
    `  ${commandLine("systemctl", ["--user", "stop", layout.unitName])}`,
    `  ${commandLine("cp", ["--", backup, base])}`,
    `  ${commandLine("rm", ["-f", `${base}-wal`, `${base}-shm`])}`,
    `  ${commandLine("systemctl", ["--user", "start", layout.unitName])}`,
  ];
}

async function update(host: ServiceHost, layout: ServiceLayout, request: ServiceRequest, out: Out): Promise<number> {
  const unit = installedUnit(host, layout);
  const checks: string[] = [`consumer ${layout.name} listens on port ${unit.port}`];
  const dist = await readDist(host, request.from, layout, checks);
  const previous = host.readLink(layout.current)!;
  if (previous === dist.folder && request.launchConfig === undefined) { out(`${layout.name} already runs ${dist.name}. Nothing to update.`); return 0; }
  if (request.launchConfig !== undefined && unit.launchFile === undefined) refuse(`${layout.name} was installed with --no-launch, so it takes no launch file. Remove it and install it again to give it one`);
  const launchFile = request.launchConfig ?? unit.launchFile;
  if (launchFile !== undefined) {
    const profiles = host.launchProfiles(launchFile);
    checks.push(`launch file ${launchFile} is valid; profiles: ${profiles.map((profile) => `${profile.name} (${profile.kind})`).join(", ")}`);
  }
  await guard(host, unit.port, request.force, checks);
  const wait = request.wait ?? defaultWait;
  const stamp = host.now().toISOString().replace(/[:.]/gu, "-");
  const backup = join(layout.backups, `coordination-${stamp}-${basename(previous)}.sqlite`);
  const hasDatabase = host.pathKind(layout.database) === "file";
  const staging = [...stagingSteps(host, layout, dist), folderStep(host, layout.backups, privateFolder),
    ...(request.launchConfig ? [copyStep(host, request.launchConfig, layout.launchFile, 0o600)] : [])];
  const backupLines = hasDatabase ? [`back up the database with VACUUM INTO: ${layout.database} -> ${backup} (the lock file DATABASE.owner is never copied)`]
    : [`no database at ${layout.database} yet, so there is nothing to back up`];
  const link = linkStep(host, layout.current, dist.folder);
  const restart = systemdStep(host, { kind: "restart", unit: layout.unitName });
  const steps: Step[] = [...staging, noteStep(...backupLines), link, restart,
    noteStep(`wait up to ${wait.timeoutMs / 1000} seconds for http://127.0.0.1:${unit.port}/health to answer with its database working (HTTP 200, or 503 when Herdr is away, which is not a failure)`),
    noteStep(`if it does not: move ${layout.current} back to ${previous}, restart, wait again, exit with an error, and print the backup and the commands to restore it by hand`)];
  const tail = [request.apply ? "" : "Nothing was changed. Run the same command with --apply to do this.", `Logs: ${layout.journalCommand}`].filter((line) => line !== "");
  show(out, `mandem service update ${layout.name}${request.apply ? " --apply" : " (plan only)"}`, checks, steps, tail);
  if (!request.apply) return 0;
  if (!(await execute(staging, out))) return 1;
  let before: string | undefined;
  if (hasDatabase) {
    try { await host.backupDatabase(layout.database, backup); before = await host.schemaDigest(backup); out(`done: backed up the database to ${backup}`); }
    catch (error) { out(`FAILED: backing up the database: ${error instanceof Error ? error.message : String(error)}. Nothing else was changed except the new version folder`); return 1; }
  }
  let failure = "";
  try { await link.run(); await restart.run(); out(`done: ${link.lines[0]}`); out(`done: ${restart.lines[0]}`); }
  catch (error) { failure = error instanceof Error ? error.message : String(error); }
  const answer = failure === "" ? await ready(host, unit.port, wait) : { ok: false };
  if (answer.ok) {
    const away = answer.answer?.herdr === "disconnected";
    out(`${layout.name} now runs ${dist.name} and answers on port ${unit.port}.${away ? ` Herdr is away (${String(answer.answer?.herdrReason ?? "no reason given")}); that is not a failure of this update.` : ""}`);
    out(`Backup of the database before the update: ${hasDatabase ? backup : "none (there was no database)"}`);
    return 0;
  }
  // Put the previous version back by itself.
  out(`${layout.name} did not answer on port ${unit.port} within ${wait.timeoutMs / 1000} seconds${failure ? ` (${failure})` : ""}. Putting ${basename(previous)} back.`);
  const after = hasDatabase ? await host.schemaDigest(layout.database).catch(() => undefined) : undefined;
  let back = true;
  try { host.moveLink(layout.current, previous); await host.runSystemd({ kind: "restart", unit: layout.unitName }); } catch (error) { back = false; out(`FAILED: ${error instanceof Error ? error.message : String(error)}`); }
  const old = back ? await ready(host, unit.port, wait) : { ok: false };
  if (old.ok) out(`The previous version ${basename(previous)} is running again.`);
  else {
    try { await host.runSystemd({ kind: "stop", unit: layout.unitName }); } catch { /* the unit may already be stopped */ }
    out(`The previous version did not come back either. The unit ${layout.unitName} is left stopped. Read the log: ${layout.journalCommand}`);
  }
  if (hasDatabase) {
    out(`The database backup taken before the update is ${backup}.`);
    if (before === undefined || after === undefined) out("The database schema could not be compared, so assume the new version may have changed it.");
    else if (before !== after) out("The database schema changed while the new version ran, so the previous version may not be able to read the database. Restore the backup.");
    else out("The database schema did not change, so the previous version runs on a database it can read. Restore the backup only to undo data changes.");
    for (const line of restoreCommands(layout, backup)) out(line);
  }
  return 1;
}

// ---- remove --------------------------------------------------------------------------------------------------------

async function remove(host: ServiceHost, layout: ServiceLayout, request: ServiceRequest, out: Out): Promise<number> {
  const text = host.readText(layout.unitFile);
  const flags = text === undefined ? undefined : unitFlags(text);
  const present = text !== undefined || host.pathKind(layout.current) !== "none";
  const checks: string[] = [`consumer ${layout.name}`];
  if (!present) { out(`${layout.name} is not installed (no ${layout.unitFile}, no ${layout.current}). Nothing to remove.`); return 0; }
  if (flags?.port !== undefined) await guard(host, flags.port, request.force, checks);
  const unitThere = text !== undefined;
  const steps: Step[] = [
    ...(unitThere ? [systemdStep(host, { kind: "disable-now", unit: layout.unitName })] : []),
    removeStep(host, layout.unitFile, "unit file"),
    systemdStep(host, { kind: "daemon-reload" }, !unitThere),
    removeStep(host, layout.current, "link"),
    noteStep("kept, never deleted by this command:", `  database and its lock file: ${layout.database} (and DATABASE.owner beside it)`, `  backups: ${layout.backups}`,
      `  installed versions: ${layout.versions}`, `  launch file and configuration: ${layout.configFolder}`),
  ];
  show(out, `mandem service remove ${layout.name}${request.apply ? " --apply" : " (plan only)"}`, checks, steps, [request.apply ? "" : "Nothing was changed. Run the same command with --apply to do this."].filter((line) => line !== ""));
  if (!request.apply) return 0;
  return (await execute(steps, out)) ? 0 : 1;
}

// ---- status --------------------------------------------------------------------------------------------------------

async function status(host: ServiceHost, layout: ServiceLayout, request: ServiceRequest, out: Out): Promise<number> {
  const text = host.readText(layout.unitFile);
  const target = host.readLink(layout.current);
  if (text === undefined && target === undefined) { out(`${layout.name} is not installed (no ${layout.unitFile}, no ${layout.current}).`); return 1; }
  const flags = text === undefined ? undefined : unitFlags(text);
  const port = flags?.port ?? (request.port === undefined ? undefined : servicePort(request.port));
  out(`service ${layout.unitName}: ${text === undefined ? "unit file missing" : await host.isActive(layout.unitName)}`);
  out(`version: ${target === undefined ? "no current link" : `${basename(target)} (${target})`}`);
  const answer = port === undefined ? undefined : await host.health(port);
  if (port === undefined) out("health: the port is unknown; pass --port");
  else if (!answer) out(`health: no answer on http://127.0.0.1:${port}/health`);
  else {
    const body = answer.body;
    out(`health: HTTP ${answer.status}, ok ${String(body.ok)}${body.error ? `, error ${String(body.error)}` : ""}`);
    out(`herdr: ${String(body.herdr)}${body.herdrReason ? ` (${String(body.herdrReason)})` : ""}${body.herdrSince ? ` since ${String(body.herdrSince)}` : ""}`);
    out(`wakes: ${String(body.pendingWakes ?? 0)} waiting for a reconnect, ${String(body.possiblyDeliveredWakes ?? 0)} possibly delivered`);
    const launches = body.launches as { starting?: number; uncertain?: number; earliestRelease?: string } | undefined;
    if (launches) out(`launches: ${launches.starting ?? 0} starting, ${launches.uncertain ?? 0} uncertain${launches.earliestRelease ? `, the first can be released after ${launches.earliestRelease}` : ""}`);
  }
  const notes: string[] = [];
  lingerNote(await host.linger(), notes);
  for (const note of notes) out(`linger: ${note}`);
  out(`logs: ${layout.journalCommand}`);
  return 0;
}
