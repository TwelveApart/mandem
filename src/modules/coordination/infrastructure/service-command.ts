/** @fileoverview The `mandem service` command line: its flags, and the real machine it runs on. */
import { resolve } from "node:path";
import { runServiceCommand, type ServiceRequest } from "../application/service-installer";
import type { ServiceHost } from "../application/ports/service-host";
import { parseFlags } from "./cli";
import { createServiceHost } from "./service-host";

export const serviceHelp = `mandem service install --consumer NAME --from DIST --port N (--launch-config FILE | --no-launch) [--herdr-command PATH] [--herdr-socket PATH] [--no-herdr] [--wait-seconds N] [--apply]
mandem service update --consumer NAME --from DIST [--launch-config FILE] [--force] [--wait-seconds N] [--apply]
mandem service remove --consumer NAME [--force] [--apply]
mandem service status --consumer NAME [--port N]`;

const valueFlags = ["consumer", "from", "port", "launch-config", "herdr-command", "herdr-socket", "wait-seconds"];
const switches = ["apply", "force", "no-launch", "no-herdr"];
const actions = ["install", "update", "remove", "status"] as const;

export function parseServiceArgs(args: readonly string[]): ServiceRequest {
  const action = actions.find((candidate) => candidate === args[0]);
  if (!action) throw new Error(`mandem service needs one of: ${actions.join(", ")}\n${serviceHelp}`);
  const rest = args.slice(1);
  const flags = parseFlags(rest.filter((word) => !switches.includes(word.replace(/^--/u, "")) || !word.startsWith("--")), valueFlags);
  const has = (name: string): boolean => rest.includes(`--${name}`);
  if (flags.consumer === undefined) throw new Error("--consumer NAME is required");
  const seconds = flags["wait-seconds"];
  if (seconds !== undefined && (!/^\d{1,3}$/u.test(seconds) || Number(seconds) < 1 || Number(seconds) > 600)) throw new Error("--wait-seconds must be a whole number from 1 to 600");
  return {
    action, consumer: flags.consumer, apply: has("apply"), force: has("force"), noLaunch: has("no-launch"), noHerdr: has("no-herdr"),
    // Every path is made absolute here, so the plan the operator reads names the files that will be used from any folder.
    ...(flags.from === undefined ? {} : { from: resolve(flags.from) }), ...(flags.port === undefined ? {} : { port: flags.port }),
    ...(flags["launch-config"] === undefined ? {} : { launchConfig: resolve(flags["launch-config"]) }),
    // A bare command name is looked up on PATH, so only a path is made absolute.
    ...(flags["herdr-command"] === undefined ? {} : { herdrCommand: flags["herdr-command"].includes("/") ? resolve(flags["herdr-command"]) : flags["herdr-command"] }),
    ...(seconds === undefined ? {} : { wait: { timeoutMs: Number(seconds) * 1000, intervalMs: 500 } }),
    ...(flags["herdr-socket"] === undefined ? {} : { herdrSocket: resolve(flags["herdr-socket"]) }),
  };
}

/** Runs `mandem service ...` on this machine, printing to the terminal, and returns the exit code. */
export async function runServiceCli(args: readonly string[], host: ServiceHost = createServiceHost({ env: process.env })): Promise<number> {
  let request: ServiceRequest;
  try { request = parseServiceArgs(args); }
  catch (error) { console.error(`mandem service: ${error instanceof Error ? error.message : String(error)}`); return 1; }
  return runServiceCommand(host, request, (line) => console.log(line));
}
