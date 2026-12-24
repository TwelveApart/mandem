/** @fileoverview The Herdr command, with no pane environment, and the connection state kept from probes and from every call. */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

import { HerdrUnavailable } from "../domain/herdr-unavailable";

export { HerdrUnavailable };
export type { UnavailableReason } from "../domain/herdr-unavailable";

export interface HerdrCommandOptions {
  /** The command to run: an absolute path in a service, whose `PATH` need not include `herdr`. */
  command?: string;
  /** Herdr's own default socket when absent. */
  socketPath?: string;
}

const execFileAsync = promisify(execFile);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Turns what a failed command said into a HerdrUnavailable when it means "no usable Herdr", else into Herdr's own message when it gave one. */
function classify(command: string, error: unknown): Error | undefined {
  const failure = error as { code?: unknown; killed?: unknown; signal?: unknown; stdout?: unknown };
  if (failure.code === "ENOENT") return new HerdrUnavailable("command_missing", `The herdr command ${command} was not found`);
  if (failure.killed === true || failure.code === "ETIMEDOUT") return new HerdrUnavailable("timeout", `The herdr command ${command} did not answer in time`);
  const out = typeof failure.stdout === "string" ? failure.stdout : Buffer.isBuffer(failure.stdout) ? failure.stdout.toString("utf8") : "";
  const unavailable = fromAnswer(out);
  if (unavailable) return unavailable;
  try {
    const parsed: unknown = JSON.parse(out);
    if (record(parsed) && record(parsed.error) && typeof parsed.error.message === "string") return new Error(parsed.error.message);
  } catch { /* no JSON answer: the original error says what happened */ }
  return undefined;
}

/** Herdr reports `server_not_running` as a JSON error on standard output. */
function fromAnswer(text: string): HerdrUnavailable | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (record(parsed) && record(parsed.error) && parsed.error.code === "server_not_running") {
      return new HerdrUnavailable("server_not_running", typeof parsed.error.message === "string" ? parsed.error.message : "no herdr server is running");
    }
  } catch { /* not an answer we know */ }
  return undefined;
}

function answer(text: string): unknown {
  const unavailable = fromAnswer(text);
  if (unavailable) throw unavailable;
  const parsed: unknown = JSON.parse(text);
  if (record(parsed) && record(parsed.error)) throw new Error(typeof parsed.error.message === "string" ? parsed.error.message : "Herdr answered with an error");
  return parsed;
}

export function createHerdrCommand(options: HerdrCommandOptions = {}) {
  const command = options.command ?? process.env.HERDR_BIN_PATH ?? "herdr";
  const env = { ...process.env, ...(options.socketPath ? { HERDR_SOCKET_PATH: options.socketPath } : {}) };
  return {
    run(args: string[]): unknown {
      try { return answer(execFileSync(command, args, { encoding: "utf8", timeout: 10_000, env, stdio: ["ignore", "pipe", "pipe"] })); }
      catch (error) { throw error instanceof HerdrUnavailable ? error : classify(command, error) ?? error; }
    },
    async runAsync(args: string[], timeoutMs = 10_000): Promise<unknown> {
      try { return answer((await execFileAsync(command, args, { encoding: "utf8", timeout: timeoutMs, env, killSignal: "SIGKILL" })).stdout); }
      catch (error) { throw error instanceof HerdrUnavailable ? error : classify(command, error) ?? error; }
    },
  };
}

/**
 * Is Herdr there, can Mandem talk to it, and does it answer both listings? `herdr status server --json` always exits 0
 * and can answer while listings hang, so the probe also lists the agents and the panes, which every read and wake needs.
 */
export async function probeHerdr(runAsync: (args: string[], timeoutMs?: number) => Promise<unknown>): Promise<void> {
  const status = await runAsync(["status", "server", "--json"], 5_000);
  if (!record(status)) throw new HerdrUnavailable("unreadable", "Herdr's status answer cannot be read");
  if (status.running !== true) throw new HerdrUnavailable("server_not_running", `no herdr server is running${typeof status.socket === "string" ? ` at ${status.socket}` : ""}`);
  if (status.compatible === false || status.endpoint_compatible === false) {
    throw new HerdrUnavailable("incompatible", `The herdr server${typeof status.version === "string" ? ` ${status.version}` : ""} is not compatible with this command`);
  }
  for (const listing of [["agent", "list"], ["pane", "list"]]) {
    try { await runAsync(listing, 5_000); }
    catch (error) {
      if (error instanceof HerdrUnavailable && (error.reason === "server_not_running" || error.reason === "command_missing")) throw error;
      throw new HerdrUnavailable("listing_failed", `herdr ${listing.join(" ")} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

export interface HerdrConnectionState {
  readonly state: "connected" | "disconnected";
  readonly since: string;
  readonly reason?: string;
}

export interface HerdrConnectionOptions {
  /** Throws when Herdr is not usable. */
  probe(): Promise<void>;
  now(): Date;
  intervalMs?: number;
  /** Called each time a probe changes the state to `connected`, including the first time: a start of the service counts as a reconnect. */
  onConnected(): void;
  /** Called after every probe that finds Herdr usable, whether or not the state changed. */
  onProbed?(): void;
  /** Called with each change of state or of its reason, so the journal shows an outage. */
  onChange?(state: HerdrConnectionState): void;
}

/**
 * Keeps `connected` or `disconnected`, with the time of the last change and the reason. Only a probe sets it, every few
 * seconds, so a call that times out cannot make the state flap and a Herdr that returns is seen without a restart.
 * A call that fails as unavailable asks for a probe at once.
 */
export function createHerdrConnection(options: HerdrConnectionOptions) {
  let state: HerdrConnectionState = { state: "disconnected", since: options.now().toISOString(), reason: "Herdr has not been probed yet" };
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  let first!: () => void;
  const settled = new Promise<void>((resolve) => { first = resolve; });
  function change(next: { state: "connected" | "disconnected"; reason?: string }): void {
    const changed = next.state !== state.state;
    const reasonChanged = !changed && next.state === "disconnected" && next.reason !== undefined && next.reason !== state.reason;
    if (changed) state = { state: next.state, since: options.now().toISOString(), ...(next.reason ? { reason: next.reason } : {}) };
    else if (reasonChanged) state = { ...state, reason: next.reason! };
    if (changed || reasonChanged) { try { options.onChange?.(state); } catch { /* a failing listener must not break the state */ } }
    if (changed && next.state === "connected") { try { options.onConnected(); } catch { /* a failing listener must not break the state */ } }
  }
  function check(): Promise<void> {
    running ??= (async () => {
      try {
        await options.probe();
        change({ state: "connected" });
        try { options.onProbed?.(); } catch { /* a failing listener must not break the state */ }
      }
      catch (error) { change({ state: "disconnected", reason: error instanceof Error ? error.message : String(error) }); }
      finally { running = undefined; first(); }
    })();
    return running;
  }
  return {
    current: (): HerdrConnectionState => state,
    /** Settles after the first probe, so a health answer at startup is not a guess. */
    settled,
    check,
    /** What a call showed. A call never sets the state. One that fails as unavailable asks for a probe now; anything else asks for nothing. */
    note(error?: unknown): void {
      if (error instanceof HerdrUnavailable) void check();
    },
    start(): void {
      if (timer) return;
      void check();
      timer = setInterval(() => { void check(); }, options.intervalMs ?? 5_000);
      timer.unref();
    },
    stop(): void { if (timer) clearInterval(timer); timer = undefined; },
  };
}
