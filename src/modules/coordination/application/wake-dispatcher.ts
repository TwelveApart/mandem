/** @fileoverview Delivers a wake, keeps one that fails, and tries each kept wake once when Herdr is back. */
import { wakeRoute, type LiveServer } from "../domain/live-agents";
import type { PlaneMessage } from "./ports/message-store";
import type { WakeStore } from "./ports/wake-store";

export interface WakeDispatcher {
  /** Delivers a wake for a message. A failure is kept for the next reconnect and never thrown. */
  attempt(message: Pick<PlaneMessage, "id" | "topic" | "type">): Promise<void>;
  /**
   * Tries every kept wake once, oldest first. A wake whose message was acknowledged, or whose session is no longer
   * registered, is dropped without a prompt. A wake that fails again stays for the next reconnect. Nothing loops.
   */
  retryPending(): Promise<void>;
  pending(): Promise<{ readonly count: number; readonly oldest?: string }>;
}

export interface WakeDispatcherOptions {
  store: WakeStore;
  herdr: { readServer(): Promise<LiveServer>; wake(paneId: string, topic: string, id: string): Promise<void> };
  sessions: { get(session: string): Promise<{ readonly paneId?: string | undefined } | undefined> };
  messages: { isAcknowledged(topic: string, id: string, session: string): Promise<boolean> };
  now(): Date;
  /** Called with a sentence for each failed delivery. */
  onFailure?(text: string): void;
}

const prefix = "session:";

export function createWakeDispatcher(options: WakeDispatcherOptions): WakeDispatcher {
  const { store, herdr, sessions, messages } = options;
  let retrying: Promise<void> | undefined;
  async function deliver(message: Pick<PlaneMessage, "id" | "topic" | "type">): Promise<void> {
    const session = message.topic.slice(prefix.length);
    const registered = await sessions.get(session);
    const server = await herdr.readServer();
    const route = wakeRoute({ session, registered: registered !== undefined, urgent: message.type === "stream.need",
      ...(registered?.paneId ? { paneId: registered.paneId } : {}), ...server });
    if (route.kind === "wake") await herdr.wake(route.paneId, message.topic, message.id);
    else if (route.kind === "fail") throw new Error(route.reason);
  }
  async function fail(message: Pick<PlaneMessage, "id" | "topic" | "type">, error: unknown): Promise<void> {
    const text = error instanceof Error ? error.message : String(error);
    await store.fail({ id: message.id, topic: message.topic, type: message.type }, options.now().toISOString(), text);
    options.onFailure?.(`Message ${message.id} for ${message.topic.slice(prefix.length)}: ${text}`);
  }
  async function retryAll(): Promise<void> {
    for (const wake of await store.list()) {
      const session = wake.topic.slice(prefix.length);
      if (await messages.isAcknowledged(wake.topic, wake.id, session) || await sessions.get(session) === undefined) { await store.remove(wake.id); continue; }
      try { await deliver(wake); await store.remove(wake.id); }
      catch (error) { await fail(wake, error); }
    }
  }
  return {
    async attempt(message) {
      if (!message.topic.startsWith(prefix)) return;
      try { await deliver(message); } catch (error) { await fail(message, error); }
    },
    retryPending() {
      retrying ??= retryAll().finally(() => { retrying = undefined; });
      return retrying;
    },
    async pending() {
      const list = await store.list();
      const oldest = list[0]?.firstFailureAt;
      return { count: list.length, ...(oldest ? { oldest } : {}) };
    },
  };
}
