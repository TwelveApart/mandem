/** @fileoverview Delivers a wake, keeps one that fails per session, and tries each kept session once when Herdr is back. */
import { wakeRoute, type LiveServer } from "../domain/live-agents";
import { HerdrUnavailable } from "../domain/herdr-unavailable";
import type { PlaneMessage } from "./ports/message-store";
import type { WakeStore } from "./ports/wake-store";

export interface WakeDispatcher {
  /** Delivers a wake for a message. A failure is kept for the next reconnect and never thrown. */
  attempt(message: Pick<PlaneMessage, "id" | "topic" | "type">): Promise<void>;
  /**
   * Tries every kept session once, oldest first, with one prompt per session that says to read the inbox. A session
   * whose messages were all acknowledged, or whose route says nobody is to be woken, is dropped without a prompt. A
   * wake that fails again stays for the next reconnect. A prompt that timed out is never sent again. Nothing loops,
   * nothing throws, and a stopped service stops between sessions.
   */
  retryPending(): Promise<void>;
  /**
   * True when a live wake failed as unavailable (not a stale pane, not a timed-out prompt) and no retry has run since.
   * The next good probe then retries once, so one slow listing while Herdr is healthy does not wait for the next outage.
   * A retry that fails does not set it again.
   */
  needsRetry(): boolean;
  /** Sessions waiting for a reconnect (not those whose messages were all acknowledged), the oldest failure, and the prompts that may have arrived and were not repeated. */
  pending(): Promise<{ readonly count: number; readonly oldest?: string; readonly possiblyDelivered: number }>;
}

export interface WakeDispatcherOptions {
  store: WakeStore;
  herdr: { readServer(): Promise<LiveServer>; wake(paneId: string, topic: string, id: string, waiting?: number): Promise<void> };
  sessions: { get(session: string): Promise<{ readonly paneId?: string | undefined } | undefined> };
  /** How many messages on the topic, from this one on, the session has not acknowledged. */
  messages: { unacknowledgedSince(topic: string, id: string, session: string): Promise<number> };
  now(): Date;
  /** Called with a sentence for each failed delivery. */
  onFailure?(text: string): void;
  /** Called with a sentence when the service could not record or clear a wake. */
  onProblem?(text: string): void;
  /** Called with a sentence for a prompt that timed out, which may have arrived and is not sent again. */
  onPossiblyDelivered?(text: string): void;
  /**
   * Called after a live wake failed as unavailable and `needsRetry` is set, so the service probes Herdr now: the probe
   * that the failed call asked for may already have finished before the dispatcher knew the wake failed.
   */
  askForProbe?(): void;
  /** True once the service is stopping, so a retry ends between sessions. */
  stopped?(): boolean;
}

const prefix = "session:";

/** The prompt command timed out: the agent may have received it. */
class PossiblyDelivered extends Error {}

export function createWakeDispatcher(options: WakeDispatcherOptions): WakeDispatcher {
  const { store, herdr, sessions, messages } = options;
  let retrying: Promise<void> | undefined;
  let possiblyDelivered = 0;
  let retryNext = false;
  let rerun = false;
  /** The newest message of a session that needs no prompt (it was prompted, or read) whose row the database could not clear. */
  const settled = new Map<string, string>();
  /** Message ids are numbers in text. A row whose newest message is not newer than the settled one needs no prompt. */
  function coveredBySettled(topic: string, id: string): boolean {
    const done = settled.get(topic);
    if (done === undefined) return false;
    return /^\d+$/u.test(done) && /^\d+$/u.test(id) ? BigInt(id) <= BigInt(done) : id === done;
  }
  async function clear(topic: string, id: string): Promise<void> {
    try { await store.remove(topic, id); settled.delete(topic); }
    catch (error) { if (!coveredBySettled(topic, id)) settled.set(topic, id); problem(`Could not clear the wake for ${topic}`, error); }
  }
  const problem = (text: string, error: unknown) => options.onProblem?.(`${text}: ${error instanceof Error ? error.message : String(error)}`);
  /** Wakes whoever `wakeRoute` says, or nobody. Throws a reason when the wake failed, PossiblyDelivered when the prompt timed out. */
  async function deliver(topic: string, id: string, urgent: boolean, waiting: number): Promise<boolean> {
    const session = topic.slice(prefix.length);
    const registered = await sessions.get(session);
    const server = await herdr.readServer();
    const route = wakeRoute({ session, registered: registered !== undefined, urgent,
      ...(registered?.paneId ? { paneId: registered.paneId } : {}), ...server });
    if (route.kind === "fail") throw new Error(route.reason);
    if (route.kind === "none") return false;
    try { await herdr.wake(route.paneId, topic, id, waiting); return true; }
    catch (error) {
      if (error instanceof HerdrUnavailable && error.reason === "timeout") throw new PossiblyDelivered(`The prompt to pane ${route.paneId} timed out and may have arrived`);
      throw error;
    }
  }
  function noteDelivered(topic: string, id: string, error: PossiblyDelivered): void {
    possiblyDelivered++;
    options.onPossiblyDelivered?.(`Message ${id} for ${topic.slice(prefix.length)}: ${error.message}; it is not sent again, and stays in the inbox`);
  }
  async function retryAll(): Promise<void> {
    for (const wake of await store.list()) {
      if (options.stopped?.()) return;
      const session = wake.topic.slice(prefix.length);
      try {
        // A prompt already went out for this very message and only the clearing failed: clear again, never prompt again.
        if (coveredBySettled(wake.topic, wake.lastId) || await messages.unacknowledgedSince(wake.topic, wake.firstId, session) === 0) { await clear(wake.topic, wake.lastId); continue; }
        await deliver(wake.topic, wake.lastId, wake.urgent, wake.messages);
      } catch (error) {
        if (error instanceof PossiblyDelivered) {
          noteDelivered(wake.topic, wake.lastId, error);
          await clear(wake.topic, wake.lastId);
          continue;
        }
        const text = error instanceof Error ? error.message : String(error);
        options.onFailure?.(`Message ${wake.lastId} for ${session}: ${text}`);
        try { await store.failedAgain(wake.topic, text); } catch (storeError) { problem(`Could not record the failed wake for ${wake.topic}`, storeError); }
        continue;
      }
      // The prompt went out. A database that cannot clear the row now is a problem to log, never a failed wake, and the row
      // is remembered as settled so the next pass clears it without prompting again.
      await clear(wake.topic, wake.lastId);
    }
  }
  /** One pass, then another while a live wake failed as unavailable after the pass read its list, or a pass was asked for meanwhile. */
  async function passes(): Promise<void> {
    do {
      rerun = false;
      retryNext = false;
      await retryAll();
    } while (!options.stopped?.() && (rerun || retryNext));
  }
  return {
    async attempt(message) {
      if (!message.topic.startsWith(prefix)) return;
      let sent = false;
      try {
        // A prompt that went out says to read the inbox, so it covers the session's kept row up to this message.
        sent = await deliver(message.topic, message.id, message.type === "stream.need", 1);
      } catch (error) {
        if (error instanceof PossiblyDelivered) { noteDelivered(message.topic, message.id, error); return; }
        if (error instanceof HerdrUnavailable) { retryNext = true; options.askForProbe?.(); }
        const text = error instanceof Error ? error.message : String(error);
        options.onFailure?.(`Message ${message.id} for ${message.topic.slice(prefix.length)}: ${text}`);
        try { await store.keep({ id: message.id, topic: message.topic, type: message.type }, options.now().toISOString(), text); }
        catch (storeError) { problem(`Could not keep the wake for message ${message.id}`, storeError); }
        return;
      }
      if (sent) await clear(message.topic, message.id);
    },
    needsRetry: () => retryNext,
    retryPending() {
      if (retrying) { rerun = true; return retrying; }
      retrying = passes().catch((error) => problem("A retry of the kept wakes failed", error)).finally(() => { retrying = undefined; });
      return retrying;
    },
    async pending() {
      const waiting = [];
      for (const row of await store.list()) {
        let unread = 1;
        try { unread = await messages.unacknowledgedSince(row.topic, row.firstId, row.topic.slice(prefix.length)); } catch { /* count it: better to show a row than to hide one */ }
        if (unread > 0) { waiting.push(row); continue; }
        try { await store.remove(row.topic, row.lastId); } catch (error) { problem(`Could not clear the wake for ${row.topic}`, error); }
      }
      const oldest = waiting[0]?.firstFailureAt;
      return { count: waiting.length, ...(oldest ? { oldest } : {}), possiblyDelivered };
    },
  };
}
