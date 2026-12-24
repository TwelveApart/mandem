/** @fileoverview The steps of a service plan. The lines that print a step and the code that runs it are made together, so they cannot differ. */
import { commandLine, systemctlArgs, type SystemdIntent } from "../domain/service-layout";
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

export function folderStep(host: ServiceHost, path: string, mode: number): Step {
  const inPlace = host.pathKind(path) === "folder";
  return { inPlace, lines: [inPlace ? `folder already in place: ${path}` : `create folder ${path} (mode ${octal(mode)})`], run: async () => { if (!inPlace) host.makeFolder(path, mode); } };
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
  const inPlace = host.pathKind(path) === "none";
  return { inPlace, lines: [inPlace ? `already gone: ${path}` : `delete ${what} ${path}`], run: async () => { if (!inPlace) host.removeFile(path); } };
}

/** A line of the plan with no action of its own, such as a check or a note. */
export function noteStep(...lines: string[]): Step {
  return { inPlace: true, lines, run: nothing };
}
