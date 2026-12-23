/**
 * @fileoverview A fake `herdr` program, for tests that run the real service as a process. State lives in the JSON file
 * named by FAKE_HERDR_STATE. `agent start` sleeps for `startDelayMs`, then adds the agent, so it can outlive a service
 * that was killed while waiting for it. Responses use the shapes real Herdr returned in a read-only check.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

interface State {
  agents: { paneId: string; kind: string; status: string; name?: string; cwd: string }[];
  panes: { paneId: string; cwd: string; label?: string }[];
  starts: { name: string; pane: string }[];
  startDelayMs: number;
  startLosesName: boolean;
  startFinished: number;
}

const path = process.env.FAKE_HERDR_STATE ?? "";
const read = (): State => JSON.parse(readFileSync(path, "utf8")) as State;
const write = (state: State): void => writeFileSync(path, JSON.stringify(state));
const workspace = (paneId: string): string => paneId.split(":")[0] ?? paneId;
const base = (paneId: string, cwd: string) => ({ cwd, focused: false, foreground_cwd: cwd, pane_id: paneId, revision: 1, tab_id: `${workspace(paneId)}:t1`, terminal_id: `term_${paneId}`, workspace_id: workspace(paneId) });
const out = (value: unknown): void => { console.log(JSON.stringify(value)); };

const args = process.argv.slice(2);
const [group, command, target, extra] = args;
if (!existsSync(path)) { out({ id: "cli", error: { code: "server_not_running", message: "no herdr server is running" } }); process.exit(1); }
const state = read();
if (group === "pane" && command === "list") {
  const agents = state.agents.map((agent) => ({ ...base(agent.paneId, agent.cwd), agent: agent.kind, agent_status: agent.status }));
  const plain = state.panes.map((pane) => ({ ...base(pane.paneId, pane.cwd), agent_status: "unknown", ...(pane.label ? { label: pane.label } : {}) }));
  out({ id: "cli:pane:list", result: { type: "pane_list", panes: [...agents, ...plain] } });
} else if (group === "agent" && command === "list") {
  out({ id: "cli:agent:list", result: { type: "agent_list", agents: state.agents.map((agent) => ({ ...base(agent.paneId, agent.cwd), agent: agent.kind, agent_status: agent.status, ...(agent.name ? { name: agent.name } : {}) })) } });
} else if (group === "agent" && command === "start") {
  const pane = args[args.indexOf("--pane") + 1] ?? "";
  const kind = args[args.indexOf("--kind") + 1] ?? "";
  state.starts.push({ name: target ?? "", pane });
  write(state);
  await Bun.sleep(state.startDelayMs);
  const next = read();
  const cwd = next.panes.find((candidate) => candidate.paneId === pane)?.cwd ?? "/work";
  next.panes = next.panes.filter((candidate) => candidate.paneId !== pane);
  next.agents.push({ paneId: pane, kind, status: "idle", cwd, ...(next.startLosesName ? {} : { name: target ?? "" }) });
  next.startFinished += 1;
  write(next);
  out({ id: "cli:agent:start", result: { type: "agent_started" } });
} else if (group === "agent" && command === "rename") {
  const found = state.agents.find((agent) => agent.paneId === target || agent.name === target);
  if (!found) { out({ id: "cli", error: { code: "agent_not_found", message: `not found: ${target}` } }); process.exit(1); }
  found.name = extra;
  write(state);
  out({ id: "cli:agent:rename", result: { type: "agent_renamed" } });
} else if (group === "status") {
  out({ status: "running", running: true, compatible: true });
} else {
  out({ id: "cli", error: { code: "unsupported", message: args.join(" ") } });
  process.exit(1);
}
