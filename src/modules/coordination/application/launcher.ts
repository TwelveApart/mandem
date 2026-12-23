/** @fileoverview Safe launch: refuse before reserving, start once, confirm the agent that was started, and treat every doubt as uncertain. */
import {
  blockedBy, LaunchRefused, LaunchUncertain, recoveryFor, refusalBeforeReserve, releaseProblem, sessionNameProblem,
  type LaunchRequest, type LaunchRow,
} from "../domain/launches";
import type { LaunchHerdr, LaunchPolicy, LaunchRegistry } from "./ports/launch-effects";
import type { LaunchStore } from "./ports/launch-store";

export interface RecoveryResult {
  readonly row: LaunchRow;
  readonly adopted: boolean;
  readonly reason?: string;
}

export interface Launcher {
  /** Returns the confirmed row, throws LaunchRefused when nothing started, and LaunchUncertain when something may have. */
  launch(request: LaunchRequest): Promise<LaunchRow>;
  /** Looks at the reserved pane and acts on what is there. It never starts an agent. */
  recover(session: string): Promise<RecoveryResult>;
  /** Frees the session, task and pane after a person has confirmed that no agent runs, and the start's deadline has passed. */
  release(session: string, input: { readonly confirmNoAgent: boolean }): Promise<LaunchRow>;
  list(): Promise<LaunchRow[]>;
  /** Call once at startup, and only in the process that owns the database. A launch that was reserved or starting is uncertain. */
  settleAfterRestart(): Promise<number>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createLauncher(options: { store: LaunchStore; herdr: LaunchHerdr; policy: LaunchPolicy; registry: LaunchRegistry; now?: () => Date }): Launcher {
  const { store, herdr, policy, registry } = options;
  const now = options.now ?? (() => new Date());
  /** One recovery or release per session at a time, so a registration cannot happen twice. */
  const busy = new Map<string, Promise<unknown>>();
  function exclusive<T>(session: string, work: () => Promise<T>): Promise<T> {
    const run = (busy.get(session) ?? Promise.resolve()).catch(() => undefined).then(work);
    busy.set(session, run);
    return run.finally(() => { if (busy.get(session) === run) busy.delete(session); });
  }
  async function uncertain(row: LaunchRow, reason: string): Promise<LaunchUncertain> {
    const moved = await store.move(row.id, ["reserved", "starting"], "uncertain", reason);
    return new LaunchUncertain(`The launch for ${row.session} is uncertain: ${reason}. Nothing will retry it; recover it or release it`, moved ?? row);
  }
  /** Confirms only the agent this launch started: the pane's agent, of the recorded kind, ready. */
  async function confirm(row: LaunchRow, from: readonly LaunchRow["state"][]): Promise<LaunchRow> {
    const server = await herdr.readServer();
    const recovery = recoveryFor(row, server);
    if (recovery.kind === "wait") throw new Error(recovery.reason);
    if (recovery.rename) await herdr.renameAgent(recovery.paneId, row.session);
    await registry.register({ session: row.session, role: row.role, pane: row.pane, ...(row.data ? { data: row.data } : {}) });
    const confirmed = await store.move(row.id, from, "confirmed");
    if (!confirmed) throw new Error(`The launch for ${row.session} changed while it was being confirmed`);
    return confirmed;
  }
  return {
    async launch(request) {
      // Everything that can refuse runs here, before any row exists. A refusal changes nothing.
      const naming = sessionNameProblem(request.session);
      if (naming) throw new LaunchRefused(naming);
      if (request.task.trim() === "" || request.task.includes("\n")) throw new LaunchRefused("The task must be one non-empty line");
      registry.validate(request.session, request.role, { ...request.data, herdrPaneId: request.pane });
      const held = await store.holding(request.session, request.task, request.pane);
      if (held) throw new LaunchRefused(blockedBy(held, request));
      const spec = await policy.prepare(request);
      const [server, pane, registeredPane] = await Promise.all([herdr.readServer(), herdr.readPane(request.pane), registry.registeredPane(request.session)]);
      const refusal = refusalBeforeReserve(request, spec, server, pane, registeredPane);
      if (refusal) throw new LaunchRefused(refusal);
      const reservedAt = now();
      const reserved = await store.reserve({
        session: request.session, task: request.task, profile: request.profile, pane: request.pane, worktree: spec.worktree, briefFile: request.briefFile,
        kind: spec.kind, role: request.role, ...(request.data ? { data: request.data } : {}),
        reservedAt: reservedAt.toISOString(), deadlineAt: new Date(reservedAt.getTime() + spec.timeoutMs + spec.marginMs).toISOString(),
      });
      if (!reserved.created) throw new LaunchRefused(blockedBy(reserved.row, request));
      const row = reserved.row;
      const starting = await store.move(row.id, ["reserved"], "starting");
      if (!starting) throw await uncertain(row, "the launch changed before it started");
      try {
        await herdr.startAgent({ name: request.session, kind: spec.kind, pane: request.pane, args: spec.args, timeoutMs: spec.timeoutMs });
      } catch (error) {
        throw await uncertain(starting, `Herdr did not confirm the start: ${message(error)}`);
      }
      try {
        return await confirm(starting, ["starting"]);
      } catch (error) {
        throw await uncertain(starting, `the agent started but was not confirmed: ${message(error)}`);
      }
    },
    recover(session) {
      return exclusive(session, async () => {
        const row = await store.get(session);
        if (!row || row.state === "released") throw new LaunchRefused(`There is no open launch for ${session}`);
        const server = await herdr.readServer();
        if (row.state === "confirmed") {
          const present = server.agents.some((agent) => agent.paneId === row.pane);
          return present ? { row, adopted: false, reason: "already confirmed" }
            : { row, adopted: false, reason: `The launch is confirmed but pane ${row.pane} is empty. If the agent is gone, release the launch` };
        }
        if (row.state !== "uncertain") throw new LaunchRefused(`The launch for ${session} is ${row.state}; wait for it, or restart the service to settle it`);
        const recovery = recoveryFor(row, server);
        if (recovery.kind === "wait") {
          const after = recovery.empty ? Date.parse(row.deadlineAt) > now().getTime()
            ? `. It can be released after ${row.deadlineAt}, once the start can no longer be running, if no agent appears`
            : `. If you are sure none started, release the launch` : "";
          return { row, adopted: false, reason: `${recovery.reason}${after}` };
        }
        try {
          return { row: await confirm(row, ["uncertain"]), adopted: true };
        } catch (error) {
          return { row, adopted: false, reason: message(error) };
        }
      });
    },
    release(session, input) {
      return exclusive(session, async () => {
        if (!input.confirmNoAgent) throw new LaunchRefused("Releasing a launch needs the confirmation that no agent runs in its pane");
        const row = await store.get(session);
        if (!row || row.state === "released") throw new LaunchRefused(`There is no open launch for ${session}`);
        const problem = releaseProblem(row, await herdr.readServer(), now());
        if (problem) throw new LaunchRefused(problem);
        const released = await store.move(row.id, ["uncertain", "confirmed"], "released", "released after the pane was found empty");
        if (!released) throw new LaunchRefused(`The launch for ${session} is ${row.state} and cannot be released`);
        return released;
      });
    },
    list: () => store.list(),
    settleAfterRestart: () => store.settleInterrupted(),
  };
}
