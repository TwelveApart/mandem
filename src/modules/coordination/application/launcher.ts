/** @fileoverview Safe launch: reserve a row, start once, confirm, and treat every doubt as uncertain until someone looks. */
import { blockedBy, LaunchRefused, LaunchUncertain, liveConflict, recoveryFor, type LaunchRequest, type LaunchRow } from "../domain/launches";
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
  /** Frees the session and pane after a person has confirmed that no agent runs in the pane. */
  release(session: string, input: { readonly confirmNoAgent: boolean }): Promise<LaunchRow>;
  list(): Promise<LaunchRow[]>;
  /** Call once at startup: a launch that was reserved or starting when the process stopped is uncertain. */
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
    const moved = await store.move(row.session, ["reserved", "starting"], "uncertain", reason);
    return new LaunchUncertain(`The launch for ${row.session} is uncertain: ${reason}. Nothing will retry it; recover it or release it`, moved ?? row);
  }
  async function confirm(row: LaunchRow, from: readonly LaunchRow["state"][]): Promise<LaunchRow> {
    const server = await herdr.readServer();
    const recovery = recoveryFor(row, server);
    if (recovery.kind === "wait") throw new Error(recovery.reason);
    if (recovery.rename) await herdr.renameAgent(recovery.paneId, row.session);
    await registry.register({ session: row.session, role: row.role, pane: row.pane, ...(row.data ? { data: row.data } : {}) });
    const confirmed = await store.move(row.session, from, "confirmed");
    if (!confirmed) throw new Error(`The launch for ${row.session} changed while it was being confirmed`);
    return confirmed;
  }
  return {
    async launch(request) {
      // The consumer's rules come first, so a failed prerequisite leaves no row and registers nothing.
      const spec = await policy.prepare(request);
      const held = await store.holding(request.session, request.pane);
      if (held) throw new LaunchRefused(blockedBy(held, request));
      const conflict = liveConflict(request, await herdr.readServer());
      if (conflict) throw new LaunchRefused(conflict);
      const reserved = await store.reserve({ session: request.session, pane: request.pane, kind: spec.kind, role: request.role,
        ...(request.data ? { data: request.data } : {}), reservedAt: now().toISOString() });
      if (!reserved.created) throw new LaunchRefused(blockedBy(reserved.row, request));
      const row = reserved.row;
      const starting = await store.move(row.session, ["reserved"], "starting");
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
        if (row.state === "confirmed") return { row, adopted: false, reason: "already confirmed" };
        if (row.state !== "uncertain") throw new LaunchRefused(`The launch for ${session} is ${row.state}; wait for it, or restart the service to settle it`);
        const recovery = recoveryFor(row, await herdr.readServer());
        if (recovery.kind === "wait") return { row, adopted: false, reason: recovery.reason };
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
        const agent = (await herdr.readServer()).agents.find((candidate) => candidate.paneId === row.pane);
        if (agent) throw new LaunchRefused(`An agent is running in pane ${row.pane}; recover the launch instead of releasing it`);
        const released = await store.move(session, ["uncertain", "confirmed"], "released", "released after the pane was found empty");
        if (!released) throw new LaunchRefused(`The launch for ${session} is ${row.state} and cannot be released`);
        return released;
      });
    },
    list: () => store.list(),
    settleAfterRestart: () => store.settleInterrupted(),
  };
}
