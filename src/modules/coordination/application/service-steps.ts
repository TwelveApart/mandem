/** @fileoverview The steps of a service plan. The lines that print a step and the code that runs it are made together, so they cannot differ. */
import { commandLine, dirname, systemctlArgs, type SystemdIntent } from "../domain/service-layout";
import type { ServiceHost } from "./ports/service-host";

export interface Step {
  /** What the plan prints. */
  readonly lines: readonly string[];
  /** True when the machine already is as the step would leave it, so applying it does nothing. */
  readonly inPlace: boolean;
  run(): Promise<void>;
}

const octal = (mode: number): string => `0${mode.toString(8)}`;
const nothing = async (): Promise<void> => undefined;

/**
 * A folder that exists is never changed, whatever its mode: it may be a link into a folder the operator keeps elsewhere.
 * A private folder that exists with a looser mode is said so in the plan, and left alone.
 */
export function folderStep(host: ServiceHost, path: string, mode: number): Step {
  const inPlace = host.pathKind(path) === "folder";
  const actual = host.modeOf(path);
  const loose = inPlace && (mode & 0o077) === 0 && actual !== undefined && (actual & 0o077) !== 0
    ? ` (its mode is ${octal(actual & 0o777)}, looser than ${octal(mode)}; Mandem does not change a folder that exists, so run \`chmod ${(mode & 0o777).toString(8)} ${path}\` yourself)` : "";
  return { inPlace, lines: [inPlace ? `folder already in place: ${path}${loose}` : `create folder ${path} (mode ${octal(mode)})`], run: async () => { if (!inPlace) host.makeFolder(path, mode); } };
}

/**
 * One step for the folder and for each missing parent above it, so the plan names every folder that is created. Folders
 * already in `planned` (an earlier chain creates them) are not listed twice.
 */
export function folderSteps(host: ServiceHost, path: string, mode: number, planned: Set<string> = new Set()): Step[] {
  const missing: string[] = [];
  for (let at = path; host.pathKind(at) === "none" && !host.isLink(at); at = dirname(at)) {
    missing.unshift(at);
    if (dirname(at) === at) break;
  }
  if (missing.length === 0) return [folderStep(host, path, mode)];
  const fresh = missing.filter((folder) => !planned.has(folder));
  for (const folder of fresh) planned.add(folder);
  return fresh.map((folder) => folderStep(host, folder, mode));
}

export function copyStep(host: ServiceHost, from: string, to: string, mode: number): Step {
  const sha = host.sha256(from);
  const inPlace = host.pathKind(to) === "file" && host.sha256(to) === sha;
  return { inPlace, lines: [inPlace ? `file already in place: ${to} (sha256 ${sha})` : `copy ${from} -> ${to} (mode ${octal(mode)}, sha256 ${sha})`], run: async () => { if (!inPlace) host.copyFile(from, to, mode); } };
}

/** `show` prints the whole text, which the operator reads before approving. */
export function writeStep(host: ServiceHost, path: string, text: string, mode: number, show = true): Step {
  const inPlace = host.readText(path) === text;
  const lines = inPlace ? [`file already in place: ${path}`]
    : [`write ${path} (mode ${octal(mode)})${show ? ", with this text:" : ""}`, ...(show ? text.trimEnd().split("\n").map((line) => `    | ${line}`) : [])];
  return { inPlace, lines, run: async () => { if (!inPlace) host.writeFile(path, text, mode); } };
}

export function linkStep(host: ServiceHost, link: string, target: string): Step {
  const old = host.readLink(link);
  const inPlace = old === target;
  const line = inPlace ? `link already in place: ${link} -> ${target}` : old === undefined ? `create link ${link} -> ${target}` : `move link ${link}: ${old} -> ${target}`;
  return { inPlace, lines: [line], run: async () => { if (!inPlace) host.moveLink(link, target); } };
}

export function systemdStep(host: ServiceHost, intent: SystemdIntent, inPlace = false): Step {
  return { inPlace, lines: [inPlace ? `no command needed: ${commandLine("systemctl", systemctlArgs(intent))}` : `run: ${commandLine("systemctl", systemctlArgs(intent))}`], run: async () => { if (!inPlace) await host.runSystemd(intent); } };
}

export function removeStep(host: ServiceHost, path: string, what: string): Step {
  const inPlace = host.pathKind(path) === "none" && !host.isLink(path);
  return { inPlace, lines: [inPlace ? `already gone: ${path}` : `delete ${what} ${path}`], run: async () => { if (!inPlace) host.removeFile(path); } };
}

/** A line of the plan with no action of its own, such as a check or a note. */
export function noteStep(...lines: string[]): Step {
  return { inPlace: true, lines, run: nothing };
}
