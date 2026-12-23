/** @fileoverview Herdr pane and agent operations across every workspace, with ownership by Mandem label. */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { parseLiveAgent } from "../domain/stream-values";
import { createProblemLog } from "./problem-log";
import type { LiveAgent } from "../domain/streams";
import type { LiveServer } from "../domain/live-agents";
import type { PaneFacts } from "../domain/launches";
import type { ProblemReport } from "./problem-log";
import { realpathSync } from "node:fs";
import type { PaneQueueIo } from "../application/ports/pane-queue";

interface HerdrOptions {
  /** The pane that a new pane is split from. Only launching needs it; reading, waking and closing do not. */
  parentPaneId?: string;
  run?: (args: string[]) => unknown;
  runAsync?: (args: string[], timeoutMs?: number) => Promise<unknown>;
  /** Called after every listing with the entries it skipped because they cannot be read, empty when there are none. */
  onProblems?: (report: ProblemReport) => void;
}


function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function result(value: unknown): Record<string, unknown> {
  if (!record(value) || !record(value.result)) throw new Error("Invalid Herdr response");
  return value.result;
}
function runHerdr(args: string[]): unknown {
  if (process.env.HERDR_ENV !== "1") throw new Error("Herdr requires a managed pane (HERDR_ENV=1)");
  return JSON.parse(execFileSync("herdr", args, { encoding: "utf8", timeout: 10_000 }));
}
const execFileAsync = promisify(execFile);
async function runHerdrAsync(args: string[], timeoutMs = 10_000): Promise<unknown> {
  if (process.env.HERDR_ENV !== "1") throw new Error("Herdr requires a managed pane (HERDR_ENV=1)");
  const { stdout } = await execFileAsync("herdr", args, { encoding: "utf8", timeout: timeoutMs });
  return JSON.parse(stdout);
}

export function createHerdrPaneIo(options: HerdrOptions): PaneQueueIo & {
  wake(paneId: string, topic: string, id: string): Promise<void>;
  readServer(): Promise<LiveServer>;
  readPane(paneId: string): Promise<PaneFacts | undefined>;
  startAgent(input: { name: string; kind: string; pane: string; args: readonly string[]; timeoutMs: number }): Promise<void>;
  renameAgent(paneId: string, name: string): Promise<void>;
} {
  const run = options.run ?? runHerdr;
  const runAsync = options.runAsync ?? (options.run ? async (args: string[]) => options.run!(args) : runHerdrAsync);
  const prefix = "mandem:";
  const defaultLog = createProblemLog(line => console.error(`mandem: ${line}`));
  const report = options.onProblems ?? defaultLog.report;
  /** Panes by owned label. A pane or label that cannot be read is skipped and reported, never fatal. */
  function ownedPanes(value: unknown, problems: string[], blank: string[] = problems): Record<string, string[]> {
    const response = result(value);
    if (!Array.isArray(response.panes)) throw new Error("Invalid Herdr pane list");
    const owned: Record<string, string[]> = Object.create(null);
    for (const pane of response.panes) {
      if (!record(pane) || typeof pane.pane_id !== "string") { problems.push("Skipped a Herdr pane record that cannot be read"); continue; }
      if (typeof pane.label !== "string" || !pane.label.startsWith(prefix)) continue;
      const label = pane.label.slice(prefix.length);
      if (label.trim() === "") { blank.push(`Skipped Herdr pane ${pane.pane_id}: its mandem: label is blank`); continue; }
      (owned[label] ??= []).push(pane.pane_id);
    }
    return owned;
  }
  /** The one pane for a label. Launching and killing refuse a label that two panes share. */
  function ownedPane(owned: Record<string, string[]>, label: string): string | undefined {
    const panes = owned[label];
    if (panes && panes.length > 1) throw new Error(`Duplicate Herdr pane label: ${label}`);
    return panes?.[0];
  }
  function readOwned(): Record<string, string[]> {
    const problems: string[] = [];
    const owned = ownedPanes(run(["pane", "list"]), problems);
    report({ panes: problems });
    return owned;
  }
  function readMap(): Record<string, string> {
    const map: Record<string, string> = Object.create(null);
    for (const [label, panes] of Object.entries(readOwned())) if (panes.length === 1) map[label] = panes[0]!;
    return map;
  }
  return {
    readMap,
    async readServer() {
      const [agentList, paneList] = await Promise.all([runAsync(["agent", "list"]), runAsync(["pane", "list"])]);
      const response = result(agentList);
      if (!Array.isArray(response.agents)) throw new Error("Invalid Herdr agent list");
      const paneProblems: string[] = [];
      const agentProblems: string[] = [];
      const blankLabels: string[] = [];
      const owned = ownedPanes(paneList, paneProblems, blankLabels);
      const agents: LiveAgent[] = [];
      for (const agent of response.agents) {
        try {
          if (!record(agent) || typeof agent.pane_id !== "string" || typeof agent.agent_status !== "string") throw new Error("not an agent record");
          // An agent takes the label of its own pane even when another pane shares the label, so a registered pane is judged by its pane.
          const label = Object.keys(owned).find(session => owned[session]!.includes(agent.pane_id as string));
          agents.push(parseLiveAgent({ paneId: agent.pane_id, state: agent.agent_status, ...(typeof agent.agent === "string" ? { kind: agent.agent } : {}),
            ...(label ? { name: label } : agent.name !== undefined ? { name: agent.name } : {}) }));
        } catch (error) {
          agentProblems.push(`Skipped a Herdr agent record that cannot be read: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // A pane with a blank label holds no session, so it is logged but never makes the listing unreadable for a launch.
      report({ panes: [...paneProblems, ...blankLabels], agents: agentProblems });
      return { agents, owned, unreadable: [...paneProblems, ...agentProblems] };
    },
    async readPane(paneId) {
      const response = result(await runAsync(["pane", "list"]));
      if (!Array.isArray(response.panes)) throw new Error("Invalid Herdr pane list");
      const pane = response.panes.find(candidate => record(candidate) && candidate.pane_id === paneId);
      if (!record(pane)) return undefined;
      const folder = typeof pane.foreground_cwd === "string" ? pane.foreground_cwd : typeof pane.cwd === "string" ? pane.cwd : undefined;
      if (folder === undefined) return {};
      try { return { folder: realpathSync(folder) }; } catch { return { folder }; }
    },
    async startAgent(input) {
      // Herdr waits up to --timeout for the agent to be ready; give the command a little longer than that.
      await runAsync(["agent", "start", input.name, "--kind", input.kind, "--pane", input.pane, "--timeout", String(input.timeoutMs), "--", ...input.args], input.timeoutMs + 5_000);
    },
    async renameAgent(paneId, name) {
      await runAsync(["agent", "rename", paneId, name]);
    },
    async launchPane(request) {
      const parentPaneId = options.parentPaneId;
      if (!parentPaneId) throw new Error("Launching a pane needs a parent pane to split; start the service in a Herdr pane or configure one");
      const existing = ownedPane(readOwned(), request.label);
      if (existing && !request.fresh) return existing;
      if (existing) run(["pane", "close", existing]);
      const args = ["pane", "split", parentPaneId, "--direction", "down"];
      if (request.cwd) args.push("--cwd", request.cwd);
      args.push("--no-focus");
      const split = result(run(args));
      if (!record(split.pane) || typeof split.pane.pane_id !== "string") throw new Error("Invalid Herdr split response");
      const id = split.pane.pane_id;
      try {
        run(["pane", "rename", id, prefix + request.label]);
        run(["pane", "run", id, request.command]);
      } catch (error) {
        try { run(["pane", "close", id]); } catch (cleanupError) { console.error("mandem: Herdr launch cleanup failed", cleanupError); }
        throw error;
      }
      return id;
    },
    async killPane(label) {
      const id = ownedPane(readOwned(), label);
      if (id) run(["pane", "close", id]);
    },
    async wake(paneId, topic, id) {
      await runAsync(["agent", "prompt", paneId, `Mandem message ${id} is waiting on ${topic}. Read and acknowledge it through mandem msg inbox/ack.`]);
    },
  };
}
