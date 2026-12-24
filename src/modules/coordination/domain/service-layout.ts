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
  readonly backups: string;
  readonly configFolder: string;
  readonly launchFile: string;
  readonly journalCommand: string;
}

export function serviceLayout(env: ServiceEnvironment, name: string): ServiceLayout {
  consumerName(name);
  const home = env.HOME;
  if (!home) throw new Error("HOME is not set, so Mandem cannot tell where to install");
  const data = env.XDG_DATA_HOME ?? join(home, ".local", "share");
  const state = env.XDG_STATE_HOME ?? join(home, ".local", "state");
  const config = env.XDG_CONFIG_HOME ?? join(home, ".config");
  const stateFolder = join(state, "mandem", "consumers", name);
  const unitName = `mandem-${name}.service`;
  return {
    name, unitName, unitFolder: join(config, "systemd", "user"), unitFile: join(config, "systemd", "user", unitName),
    versions: join(data, "mandem", "versions"), current: join(data, "mandem", "consumers", name, "current"),
    stateFolder, database: join(stateFolder, "coordination.sqlite"), backups: join(stateFolder, "backups"),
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

/** The folder name of a built version: what `mandem-server --version` says, then the start of the server binary's SHA-256. */
export function versionFolderName(version: string, serverSha256: string): string {
  if (!/^[0-9A-Za-z][0-9A-Za-z.+_-]*$/u.test(version)) throw new Error(`The version ${JSON.stringify(version)} cannot name a folder`);
  return `${version}-${serverSha256.slice(0, 12)}`;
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
  readonly launchFile?: string;
}

/** The whole command of the unit: an absolute path through this consumer's `current`. */
export function execStartWords(input: ServiceWords): string[] {
  const words = [join(input.current, "mandem-server"), "serve", "--consumer", input.name, "--port", String(input.port)];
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
