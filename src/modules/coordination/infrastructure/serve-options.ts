/** @fileoverview What `mandem serve` flags and environment mean. Both commands that serve use it, so they cannot differ. */
import { homedir } from "node:os";
import { join } from "node:path";
import type { CoordinationServerOptions, HerdrServiceOptions } from "../api/composition";
import { consumerName } from "../domain/pane-labels";
import { parseFlags } from "./cli";

/** The port of the existing, unnamed consumer. A named consumer must not take it by accident. */
const existingConsumerPort = 8991;

/** `$XDG_STATE_HOME/mandem/consumers/NAME/coordination.sqlite`: one database per consumer. */
export function consumerDatabasePath(name: string, env: Record<string, string | undefined> = process.env): string {
  // An empty value counts as not set, so a variable that is set to nothing never makes a relative path.
  const state = env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state");
  return join(state, "mandem", "consumers", consumerName(name), "coordination.sqlite");
}

/**
 * Herdr is on unless `--no-herdr`, and needs no pane environment: the `herdr` command and socket come from flags,
 * then `HERDR_BIN_PATH`. A pane's `HERDR_PANE_ID` still names the parent for the older pane launch. A service with a
 * name must be given its port, and gets its own database and its own pane labels; one without is the existing consumer's.
 */
export function serveOptions(args: string[], env: Record<string, string | undefined> = process.env): CoordinationServerOptions {
  const noHerdr = args.includes("--no-herdr");
  const flags = parseFlags(args.filter((argument) => argument !== "--no-herdr"),
    ["db", "port", "review-config", "slot-config", "repair-config", "launch-config", "consumer", "herdr-command", "herdr-socket"]);
  if (noHerdr && (flags["herdr-command"] !== undefined || flags["herdr-socket"] !== undefined)) throw new Error("--no-herdr cannot be combined with --herdr-command or --herdr-socket");
  const consumer = flags.consumer === undefined ? undefined : consumerName(flags.consumer);
  if (consumer !== undefined && flags.port === undefined) throw new Error("--port is required with --consumer: a named service has no default port");
  if (flags.port !== undefined && !/^\d{1,5}$/u.test(flags.port)) throw new Error("--port must be a whole number from 0 to 65535");
  const port = flags.port === undefined ? undefined : Number(flags.port);
  if (port !== undefined && port > 65535) throw new Error("--port must be a whole number from 0 to 65535");
  if (consumer !== undefined && port === existingConsumerPort) throw new Error(`Port ${existingConsumerPort} belongs to the existing consumer; a named service needs its own port`);
  const command = flags["herdr-command"] ?? env.HERDR_BIN_PATH;
  const herdr: false | HerdrServiceOptions = noHerdr ? false : {
    ...(consumer ? { consumer } : {}), ...(command ? { command } : {}), ...(flags["herdr-socket"] ? { socketPath: flags["herdr-socket"] } : {}),
    ...(env.HERDR_PANE_ID ? { parentPaneId: env.HERDR_PANE_ID } : {}),
  };
  return {
    databasePath: flags.db ?? (consumer ? consumerDatabasePath(consumer, env) : undefined), ...(port === undefined ? {} : { port }),
    repairConfigPath: flags["repair-config"], slotConfigPath: flags["slot-config"], reviewConfigPath: flags["review-config"], launchConfigPath: flags["launch-config"], herdr,
  };
}
