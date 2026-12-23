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
  /** Sessions waiting for a reconnect, the oldest failure, and the prompts that may have arrived and were not repeated. */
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
  const problem = (text: string, error: unknown) => options.onProblem?.(`${text}: ${error instanceof Error ? error.message : String(error)}`);
  /** Wakes whoever `wakeRoute` says, or nobody. Throws a reason when the wake failed, PossiblyDelivered when the prompt timed out. */
  async function deliver(topic: string, id: string, urgent: boolean, waiting: number): Promise<void> {
    const session = topic.slice(prefix.length);
    const registered = await sessions.get(session);
    const server = await herdr.readServer();
    const route = wakeRoute({ session, registered: registered !== undefined, urgent,
      ...(registered?.paneId ? { paneId: registered.paneId } : {}), ...server });
    if (route.kind === "fail") throw new Error(route.reason);
    if (route.kind === "none") return;
    try { await herdr.wake(route.paneId, topic, id, waiting); }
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
        if (await messages.unacknowledgedSince(wake.topic, wake.firstId, session) === 0) { await store.remove(wake.topic); continue; }
        await deliver(wake.topic, wake.lastId, wake.urgent, wake.messages);
        await store.remove(wake.topic);
      } catch (error) {
        if (error instanceof PossiblyDelivered) {
          noteDelivered(wake.topic, wake.lastId, error);
          try { await store.remove(wake.topic); } catch (storeError) { problem(`Could not clear the wake for ${wake.topic}`, storeError); }
          continue;
        }
        const text = error instanceof Error ? error.message : String(error);
        options.onFailure?.(`Message ${wake.lastId} for ${session}: ${text}`);
        try { await store.failedAgain(wake.topic, text); } catch (storeError) { problem(`Could not record the failed wake for ${wake.topic}`, storeError); }
      }
    }
  }
  return {
    async attempt(message) {
      if (!message.topic.startsWith(prefix)) return;
      try { await deliver(message.topic, message.id, message.type === "stream.need", 1); }
      catch (error) {
        if (error instanceof PossiblyDelivered) { noteDelivered(message.topic, message.id, error); return; }
        const text = error instanceof Error ? error.message : String(error);
        options.onFailure?.(`Message ${message.id} for ${message.topic.slice(prefix.length)}: ${text}`);
        try { await store.keep({ id: message.id, topic: message.topic, type: message.type }, options.now().toISOString(), text); }
        catch (storeError) { problem(`Could not keep the wake for message ${message.id}`, storeError); }
      }
    },
    retryPending() {
      retrying ??= retryAll().catch((error) => problem("A retry of the kept wakes failed", error)).finally(() => { retrying = undefined; });
      return retrying;
    },
    async pending() {
      const list = await store.list();
      const oldest = list[0]?.firstFailureAt;
      return { count: list.length, ...(oldest ? { oldest } : {}), possiblyDelivered };
    },
  };
}
