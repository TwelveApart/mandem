/** @fileoverview A fake Herdr server that answers with the response shapes real Herdr returned in a read-only check. */
import { HerdrUnavailable } from "../../infrastructure/herdr-connection";

export interface FakeAgent {
  /** Herdr's workspace-qualified pane ID, for example `w3J:p4`. */
  readonly paneId: string;
  readonly kind: "claude" | "codex";
  status: "idle" | "working" | "done" | "blocked" | "unknown";
  /** The unique live agent name, absent when the agent was never named. */
  name?: string;
  /** The pane label, present only after `herdr pane rename`. */
  label?: string;
  /** The pane's folder. Defaults to /work. */
  cwd?: string;
}

/**
 * What `herdr agent start` does next. `timeout-after-start` is what #766 recorded: the agent starts and works,
 * Herdr reports a timeout, and the agent has lost its name. `fails` starts nothing.
 */
export type StartBehavior = "ok" | "timeout-after-start" | "fails" | "blocked";

/** `paneListFailures` makes the next that many `pane list` commands time out, then everything answers again. */
export interface HerdrFault { incompatible?: boolean; listingFails?: boolean; promptTimesOut?: boolean; paneListFailures?: number }

export interface FakeHerdr {
  readonly calls: string[][];
  readonly prompts: { readonly target: string; readonly text: string }[];
  readonly closed: string[];
  /** Every `agent start`, as the name, kind, pane and the arguments after `--`. */
  readonly starts: { readonly name: string; readonly kind: string; readonly pane: string; readonly args: readonly string[]; readonly timeout: string | undefined }[];
  /** Panes at a shell prompt whose agent can be started, and what the next start does. */
  setStart(behavior: StartBehavior): void;
  /** Breaks one thing while the rest answers, as a half-working Herdr does. */
  setFault(fault: HerdrFault): void;
  /** While down, every command fails as real Herdr does with no server, and `status server` says not running. */
  setDown(down: boolean): void;
  /** Puts an agent into the fake, as a person opening one in a pane would. */
  addAgent(agent: FakeAgent): void;
  /** The live agents, for assertions. */
  readonly agents: readonly FakeAgent[];
  readonly run: (args: string[]) => unknown;
  readonly runAsync: (args: string[]) => Promise<unknown>;
}

const workspaceOf = (paneId: string): string => paneId.split(":")[0] ?? paneId;

function paneRecord(agent: FakeAgent | { readonly paneId: string; readonly label?: string; readonly cwd?: string }): Record<string, unknown> {
  const withAgent = "kind" in agent;
  const workspace = workspaceOf(agent.paneId);
  return {
    ...(withAgent ? { agent: agent.kind, agent_session: { agent: agent.kind, kind: "id", source: `herdr:${agent.kind}`, value: `session-${agent.paneId}` } } : {}),
    agent_status: withAgent ? agent.status : "unknown",
    cwd: agent.cwd ?? "/work",
    focused: false,
    foreground_cwd: agent.cwd ?? "/work",
    pane_id: agent.paneId,
    revision: 1,
    scroll: { max_offset_from_bottom: 0, offset_from_bottom: 0, viewport_rows: 23 },
    tab_id: `${workspace}:t1`,
    terminal_id: `term_${agent.paneId.replace(":", "_")}`,
    ...(withAgent ? { terminal_title: "title", terminal_title_stripped: "title" } : {}),
    workspace_id: workspace,
    ...(agent.label === undefined ? {} : { label: agent.label }),
  };
}

function agentRecord(agent: FakeAgent): Record<string, unknown> {
  return {
    agent: agent.kind,
    agent_session: { agent: agent.kind, kind: "id", source: `herdr:${agent.kind}`, value: `session-${agent.paneId}` },
    agent_status: agent.status,
    cwd: "/work",
    focused: false,
    foreground_cwd: "/work",
    pane_id: agent.paneId,
    revision: 1,
    state_change_seq: 3,
    tab_id: `${workspaceOf(agent.paneId)}:t1`,
    terminal_id: `term_${agent.paneId.replace(":", "_")}`,
    terminal_title: "title",
    terminal_title_stripped: "title",
    workspace_id: workspaceOf(agent.paneId),
    ...(agent.name === undefined ? {} : { name: agent.name }),
  };
}

/**
 * Builds a fake Herdr over several workspaces. `plainPanes` are panes that hold no agent. Listing commands
 * accept an optional `--workspace` filter, as the real commands do, and list the whole server without it.
 */
export function fakeHerdr(
  agents: readonly FakeAgent[],
  plainPanes: readonly { readonly paneId: string; label?: string; cwd?: string }[] = [],
  /** Records that real Herdr should never send, to prove one bad entry cannot break unrelated work. */
  malformed: { readonly panes?: readonly unknown[]; readonly agents?: readonly unknown[] } = {},
): FakeHerdr {
  const live = [...agents];
  const plain = [...plainPanes];
  const calls: string[][] = [];
  const prompts: { target: string; text: string }[] = [];
  const closed: string[] = [];
  const starts: FakeHerdr["starts"][number][] = [];
  let startBehavior: StartBehavior = "ok";
  let nextPane = 100;
  const workspaceFilter = (args: string[]): string | undefined => args[args.indexOf("--workspace") + 1];

  let down = false;
  let fault: HerdrFault = {};
  const run = (args: string[]): unknown => {
    if (args[0] === "status") {
      if (fault.incompatible && !down) return { status: "running", running: true, version: "0.1.0", compatible: false, endpoint_compatible: false, socket: "/fake/herdr.sock" };
      return down ? { status: "not_running", running: false, version: null, compatible: null, endpoint_compatible: null, socket: "/fake/herdr.sock" }
        : { status: "running", running: true, version: "0.9.0", compatible: true, endpoint_compatible: true, socket: "/fake/herdr.sock", restart_needed: false };
    }
    if (down) throw new HerdrUnavailable("server_not_running", "no herdr server is running at /fake/herdr.sock; run `herdr` to start or attach it");
    calls.push(args);
    if (fault.paneListFailures && args[0] === "pane" && args[1] === "list") { fault.paneListFailures--; throw new HerdrUnavailable("timeout", "the herdr command herdr did not answer in time"); }
    if (fault.listingFails && args[1] === "list") throw new HerdrUnavailable("timeout", "the herdr command herdr did not answer in time");
    if (fault.promptTimesOut && args[0] === "agent" && args[1] === "prompt") { prompts.push({ target: args[2] ?? "", text: args[3] ?? "" }); throw new HerdrUnavailable("timeout", "the herdr command herdr did not answer in time"); }
    const [group, command, target, value] = args;
    if (group === "pane" && command === "list") {
      const only = args.includes("--workspace") ? workspaceFilter(args) : undefined;
      const panes = [...[...live, ...plain].filter((pane) => only === undefined || workspaceOf(pane.paneId) === only).map(paneRecord), ...(malformed.panes ?? [])];
      return { id: "cli:pane:list", result: { type: "pane_list", panes } };
    }
    if (group === "agent" && command === "list") {
      const only = args.includes("--workspace") ? workspaceFilter(args) : undefined;
      return { id: "cli:agent:list", result: { type: "agent_list", agents: [...live.filter((agent) => only === undefined || workspaceOf(agent.paneId) === only).map(agentRecord), ...(malformed.agents ?? [])] } };
    }
    if (group === "agent" && command === "start") {
      const pane = args[args.indexOf("--pane") + 1] ?? "";
      const kind = args[args.indexOf("--kind") + 1] ?? "";
      const timeoutAt = args.indexOf("--timeout");
      const rest = args.indexOf("--") < 0 ? [] : args.slice(args.indexOf("--") + 1);
      starts.push({ name: target ?? "", kind, pane, args: rest, timeout: timeoutAt < 0 ? undefined : args[timeoutAt + 1] });
      if (startBehavior === "fails") throw new Error("agent_start_failed: the pane is not at a shell prompt");
      if (live.some((agent) => agent.paneId === pane)) throw new Error("agent_start_failed: the pane already has an agent");
      const plainIndex = plain.findIndex((candidate) => candidate.paneId === pane);
      const plainPane = plain[plainIndex];
      if (plainIndex >= 0) plain.splice(plainIndex, 1);
      const lost = startBehavior === "timeout-after-start";
      const blocked = startBehavior === "blocked";
      const folder = plainIndex >= 0 ? plainPane?.cwd : undefined;
      live.push({ paneId: pane, kind: kind === "claude" ? "claude" : "codex", status: blocked ? "blocked" : "idle", ...(folder ? { cwd: folder } : {}), ...(lost ? {} : { name: target ?? "" }) });
      if (lost) throw new Error("agent_start_timeout: the agent was not ready within the time allowed");
      if (blocked) throw new Error("agent_not_ready: the agent is waiting for an answer in its pane");
      return { id: "cli:agent:start", result: { type: "agent_started" } };
    }
    if (group === "agent" && command === "rename") {
      const found = live.find((agent) => agent.paneId === target || agent.name === target);
      if (!found) throw new Error(`agent_not_found: ${target}`);
      found.name = value;
      return { id: "cli:agent:rename", result: { type: "agent_renamed" } };
    }
    if (group === "agent" && command === "prompt") {
      const found = live.find((agent) => agent.paneId === target || agent.name === target);
      if (!found) throw new Error(`agent_not_found: ${target}`);
      prompts.push({ target: found.paneId, text: value ?? "" });
      return { id: "cli:agent:prompt", result: { type: "agent_prompted" } };
    }
    if (group === "pane" && command === "split") {
      const paneId = `${workspaceOf(target ?? "w1:p1")}:p${nextPane++}`;
      plain.push({ paneId });
      return { id: "cli:pane:split", result: { type: "pane_split", pane: { pane_id: paneId, workspace_id: workspaceOf(paneId) } } };
    }
    if (group === "pane" && command === "rename") {
      const pane = [...live, ...plain].find((candidate) => candidate.paneId === target);
      if (!pane) throw new Error(`pane_not_found: ${target}`);
      pane.label = value;
      return { id: "cli:pane:rename", result: { type: "pane_renamed" } };
    }
    if (group === "pane" && command === "close") {
      closed.push(target ?? "");
      for (const list of [live, plain]) {
        const index = list.findIndex((pane) => pane.paneId === target);
        if (index >= 0) list.splice(index, 1);
      }
      return { id: "cli:pane:close", result: { type: "pane_closed" } };
    }
    if (group === "pane" && command === "run") return { id: "cli:pane:run", result: { type: "pane_run" } };
    throw new Error(`Unexpected Herdr command ${args.join(" ")}`);
  };
  return { calls, prompts, closed, starts, setDown: (value) => { down = value; }, setFault: (value) => { fault = value; }, setStart: (behavior) => { startBehavior = behavior; },
    addAgent: (agent) => { const index = plain.findIndex((candidate) => candidate.paneId === agent.paneId); if (index >= 0) plain.splice(index, 1); live.push(agent); },
    get agents() { return live; }, run, runAsync: async (args) => run(args) };
}
