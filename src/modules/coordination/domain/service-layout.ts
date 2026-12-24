/** @fileoverview Where one consumer's installed service lives, and the unit text that runs it. Pure: no file is read here. */
import { basename, dirname, join } from "node:path";

/** Path arithmetic for the layers above; it touches no file. */
export { basename, dirname, join };
import { consumerName } from "./pane-labels";

/** The port of the existing, unnamed consumer, which a named service must never take. */
export const existingConsumerPort = 8991;

/** The process environment. Only HOME and the XDG folders decide the layout. */
export type ServiceEnvironment = Readonly<Record<string, string | undefined>>;

export interface ServiceLayout {
  readonly name: string;
  readonly unitName: string;
  readonly unitFolder: string;
  readonly unitFile: string;
  /** Shared by every consumer: one folder per built version. */
  readonly versions: string;
  /** This consumer's own link to the version it runs, so one consumer updates without the other. */
  readonly current: string;
  readonly stateFolder: string;
  readonly database: string;
  readonly configFolder: string;
  readonly launchFile: string;
  readonly journalCommand: string;
}

/**
 * The folder that holds a consumer's database also holds its backups and the record of an unfinished update, so every
 * command finds them from the database that the unit names, whatever its own environment says about the state folder.
 */
export interface StateFolders {
  readonly folder: string;
  readonly backups: string;
  /** Written before an update changes anything and removed when it has succeeded or the return has completed. */
  readonly record: string;
}

export function stateFolders(database: string): StateFolders {
  const folder = dirname(database);
  return { folder, backups: join(folder, "backups"), record: join(folder, "update.json") };
}

/** A value from the environment, where an empty one counts as not set. */
function setting(env: ServiceEnvironment, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === "" ? undefined : value;
}

export function serviceLayout(env: ServiceEnvironment, name: string): ServiceLayout {
  consumerName(name);
  const home = setting(env, "HOME");
  if (!home) throw new Error("HOME is not set, so Mandem cannot tell where to install");
  const data = setting(env, "XDG_DATA_HOME") ?? join(home, ".local", "share");
  const state = setting(env, "XDG_STATE_HOME") ?? join(home, ".local", "state");
  const config = setting(env, "XDG_CONFIG_HOME") ?? join(home, ".config");
  const stateFolder = join(state, "mandem", "consumers", name);
  const unitName = `mandem-${name}.service`;
  return {
    name, unitName, unitFolder: join(config, "systemd", "user"), unitFile: join(config, "systemd", "user", unitName),
    versions: join(data, "mandem", "versions"), current: join(data, "mandem", "consumers", name, "current"),
    stateFolder, database: join(stateFolder, "coordination.sqlite"),
    configFolder: join(config, "mandem", "consumers", name), launchFile: join(config, "mandem", "consumers", name, "launch.json"),
    journalCommand: `journalctl --user -u ${unitName}`,
  };
}

/** A port a named service may listen on. */
export function servicePort(value: string | undefined): number {
  if (value === undefined || !/^\d{1,5}$/u.test(value)) throw new Error("--port is required and must be a whole number from 1 to 65535");
  const port = Number(value);
  if (port < 1 || port > 65535) throw new Error("--port is required and must be a whole number from 1 to 65535");
  if (port === existingConsumerPort) throw new Error(`Port ${existingConsumerPort} belongs to the existing consumer; a named service needs its own port`);
  return port;
}

/** The text of `SHA256SUMS`: one line per binary, so it names every file the version folder holds. */
export function sumsText(sha: Readonly<Record<"mandem-server" | "mandem", string>>): string {
  return (["mandem-server", "mandem"] as const).map((file) => `${sha[file]}  ${file}\n`).join("");
}

/** The folder name of a built version: what `mandem-server --version` says, then the start of the SHA-256 of `SHA256SUMS`, which covers both binaries. */
export function versionFolderName(version: string, sumsSha256: string): string {
  if (!/^[0-9A-Za-z][0-9A-Za-z.+_-]*$/u.test(version)) throw new Error(`The version ${JSON.stringify(version)} cannot name a folder`);
  return `${version}-${sumsSha256.slice(0, 12)}`;
}

/** systemd's own quoting: plain words stay plain, anything else is double-quoted with `\`, `"`, `%` and `$` made literal. */
export function quoteArg(argument: string): string {
  if (/^[A-Za-z0-9_/.:=@,+-]+$/u.test(argument)) return argument;
  return `"${argument.replace(/\\/gu, "\\\\").replace(/"/gu, "\\\"").replace(/%/gu, "%%").replace(/\$/gu, "$$$$")}"`;
}

/** What `quoteArg` produced, split back into words. A unit written by hand with simple quoting reads the same way. */
export function splitWords(line: string): string[] {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quote = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    if (quote) {
      if (char === "\\" && index + 1 < line.length) { word += line[++index]; continue; }
      if (char === "\"") { quote = false; continue; }
      word += char;
    } else if (char === "\"") { quote = true; inWord = true; }
    else if (/\s/u.test(char)) { if (inWord) { words.push(word); word = ""; inWord = false; } }
    else { word += char; inWord = true; }
  }
  if (inWord) words.push(word);
  return words.map((value) => value.replace(/%%/gu, "%").replace(/\$\$/gu, "$"));
}

export interface ServiceWords {
  readonly name: string;
  readonly port: number;
  readonly current: string;
  /** `no-herdr` writes `--no-herdr`; otherwise the absolute command and an optional socket. */
  readonly herdr: "none" | { readonly command: string; readonly socket?: string };
  /** Absolute, so the installer and the service cannot work out different databases from different environments. */
  readonly database: string;
  readonly launchFile?: string;
}

/** The whole command of the unit: an absolute path through this consumer's `current`. */
export function execStartWords(input: ServiceWords): string[] {
  const words = [join(input.current, "mandem-server"), "serve", "--consumer", input.name, "--port", String(input.port), "--db", input.database];
  if (input.herdr === "none") words.push("--no-herdr");
  else { words.push("--herdr-command", input.herdr.command); if (input.herdr.socket) words.push("--herdr-socket", input.herdr.socket); }
  if (input.launchFile) words.push("--launch-config", input.launchFile);
  return words;
}

export function unitText(input: ServiceWords): string {
  return [
    "[Unit]",
    `Description=Mandem coordination service for ${input.name}`,
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execStartWords(input).map(quoteArg).join(" ")}`,
    "Restart=on-failure",
    // Longer than the one-second retry for the database lock, so a refused claim never spins.
    "RestartSec=5",
    "UMask=0077",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** What a unit's command line says about the port, database and consumer, however the unit was written. */
export interface UnitFlags {
  readonly consumer?: string;
  readonly port?: number;
  readonly database?: string;
  readonly launchFile?: string;
  readonly noHerdr: boolean;
}

export function unitFlags(text: string): UnitFlags | undefined {
  const line = text.split("\n").find((candidate) => candidate.startsWith("ExecStart="));
  if (!line) return undefined;
  const words = splitWords(line.slice("ExecStart=".length));
  const value = (flag: string): string | undefined => { const at = words.indexOf(flag); return at >= 0 ? words[at + 1] : undefined; };
  const port = value("--port");
  const consumer = value("--consumer");
  const database = value("--db");
  const launchFile = value("--launch-config");
  return { noHerdr: words.includes("--no-herdr"), ...(consumer ? { consumer } : {}), ...(port && /^\d+$/u.test(port) ? { port: Number(port) } : {}),
    ...(database ? { database } : {}), ...(launchFile ? { launchFile } : {}) };
}

/** The `systemctl --user` command for one intent, as it is printed and as it runs. */
export type SystemdIntent =
  | { readonly kind: "daemon-reload" }
  | { readonly kind: "enable-now"; readonly unit: string }
  | { readonly kind: "disable-now"; readonly unit: string }
  | { readonly kind: "restart"; readonly unit: string }
  | { readonly kind: "stop"; readonly unit: string };

export function systemctlArgs(intent: SystemdIntent): string[] {
  if (intent.kind === "daemon-reload") return ["--user", "daemon-reload"];
  if (intent.kind === "enable-now") return ["--user", "enable", "--now", intent.unit];
  if (intent.kind === "disable-now") return ["--user", "disable", "--now", intent.unit];
  if (intent.kind === "stop") return ["--user", "stop", intent.unit];
  return ["--user", "restart", intent.unit];
}

export function commandLine(program: string, args: readonly string[]): string {
  return [program, ...args].map(quoteArg).join(" ");
}

/** The version a `mandem-server --version` line names, for example `0.1.0` from `mandem-server 0.1.0`. */
export function versionFromOutput(output: string): string {
  const version = output.trim().split(/\s+/u).at(-1);
  if (!version || !/^\d/u.test(version)) throw new Error(`mandem-server --version printed ${JSON.stringify(output.trim())}, which holds no version`);
  return version;
}

/** What an update writes before it changes anything, so a rerun knows how to finish it or go back. */
export interface UpdateRecord {
  readonly startedAt: string;
  /** "started" until the restart has returned; a launch-file-only update can only be told finished from "restarted". */
  readonly phase: "started" | "restarted";
  /** The process that runs the update. While it lives, nobody else settles the record. */
  readonly owner: { readonly pid: number; readonly start: string };
  readonly port: number;
  readonly previous: { readonly target: string; readonly sha256?: string };
  readonly next: { readonly target: string; readonly sha256: string };
  /** When the update replaces the launch file: where it is, and its text before, which goes back with the version. */
  readonly launchFile: { readonly replaced: boolean; readonly path?: string; readonly previousText?: string; readonly newSha256?: string };
  readonly backup?: string;
  readonly schemaBefore?: string;
}

export function updateRecordText(record: UpdateRecord): string {
  return `${JSON.stringify({ version: 1, ...record }, null, 2)}\n`;
}

export function parseUpdateRecord(text: string, where: string): UpdateRecord {
  const bad = (): never => { throw new Error(`${where} is not a record written by \`mandem service update\`; read it, then delete it by hand if no update is in progress`); };
  let value: unknown;
  try { value = JSON.parse(text); } catch { return bad(); }
  const object = (input: unknown): Record<string, unknown> => (typeof input === "object" && input !== null && !Array.isArray(input) ? input as Record<string, unknown> : bad());
  const string = (input: unknown): string => (typeof input === "string" && input !== "" ? input : bad());
  const optional = (input: unknown): string | undefined => (input === undefined ? undefined : string(input));
  const root = object(value);
  if (root.version !== 1 || typeof root.port !== "number") bad();
  const previous = object(root.previous);
  const next = object(root.next);
  const launch = object(root.launchFile);
  const previousSha = optional(previous.sha256);
  const previousText = typeof launch.previousText === "string" ? launch.previousText : undefined;
  const launchPath = optional(launch.path);
  const newSha = optional(launch.newSha256);
  const owner = object(root.owner);
  if ((root.phase !== "started" && root.phase !== "restarted") || typeof owner.pid !== "number") bad();
  const backup = optional(root.backup);
  const schemaBefore = optional(root.schemaBefore);
  return {
    startedAt: string(root.startedAt), phase: root.phase as "started" | "restarted", owner: { pid: owner.pid as number, start: string(owner.start) }, port: root.port as number,
    previous: { target: string(previous.target), ...(previousSha ? { sha256: previousSha } : {}) },
    next: { target: string(next.target), sha256: string(next.sha256) },
    launchFile: { replaced: launch.replaced === true, ...(launchPath ? { path: launchPath } : {}), ...(newSha ? { newSha256: newSha } : {}), ...(previousText === undefined ? {} : { previousText }) },
    ...(backup ? { backup } : {}), ...(schemaBefore ? { schemaBefore } : {}),
  };
}
