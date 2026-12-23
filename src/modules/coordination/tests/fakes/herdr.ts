/** @fileoverview A fake Herdr server that answers with the response shapes real Herdr returned in a read-only check. */

export interface FakeAgent {
  /** Herdr's workspace-qualified pane ID, for example `w3J:p4`. */
  readonly paneId: string;
  readonly kind: "claude" | "codex";
  readonly status: "idle" | "working" | "done" | "blocked" | "unknown";
  /** The unique live agent name, absent when the agent was never named. */
  readonly name?: string;
  /** The pane label, present only after `herdr pane rename`. */
  label?: string;
}

export interface FakeHerdr {
  readonly calls: string[][];
  readonly prompts: { readonly target: string; readonly text: string }[];
  readonly closed: string[];
  readonly run: (args: string[]) => unknown;
  readonly runAsync: (args: string[]) => Promise<unknown>;
}

const workspaceOf = (paneId: string): string => paneId.split(":")[0] ?? paneId;

function paneRecord(agent: FakeAgent | { readonly paneId: string; readonly label?: string }): Record<string, unknown> {
  const withAgent = "kind" in agent;
  const workspace = workspaceOf(agent.paneId);
  return {
    ...(withAgent ? { agent: agent.kind, agent_session: { agent: agent.kind, kind: "id", source: `herdr:${agent.kind}`, value: `session-${agent.paneId}` } } : {}),
    agent_status: withAgent ? agent.status : "unknown",
    cwd: "/work",
    focused: false,
    foreground_cwd: "/work",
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
  plainPanes: readonly { readonly paneId: string; label?: string }[] = [],
  /** Records that real Herdr should never send, to prove one bad entry cannot break unrelated work. */
  malformed: { readonly panes?: readonly unknown[]; readonly agents?: readonly unknown[] } = {},
): FakeHerdr {
  const live = [...agents];
  const plain = [...plainPanes];
  const calls: string[][] = [];
  const prompts: { target: string; text: string }[] = [];
  const closed: string[] = [];
  let nextPane = 100;
  const workspaceFilter = (args: string[]): string | undefined => args[args.indexOf("--workspace") + 1];

  const run = (args: string[]): unknown => {
    calls.push(args);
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
  return { calls, prompts, closed, run, runAsync: async (args) => run(args) };
}
