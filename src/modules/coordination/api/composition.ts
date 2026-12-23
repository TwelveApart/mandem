/** @fileoverview Composition of SQLite, Herdr and the local coordination server. */
import { mkdirSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { openCoordinationStores } from "../infrastructure/sqlite-stores";
import { createSubscriptions } from "../application/ports/message-store";
import { createPaneQueue } from "../application/ports/pane-queue";
import { createCoordServiceRequestHandler } from "../infrastructure/http-handler";
import { parseStreamSession } from "../domain/stream-values";
import { createRepairDispatcher } from "../application/repair-dispatch";
import type { RepairConsumer } from "../application/ports/repair-store";
import { loadRepairConfiguration } from "../infrastructure/repair-command-consumer";
import { createSlotDispatcher } from "../application/slot-dispatch";
import type { SlotConsumer } from "../application/ports/slot-store";
import type { SlotTemplate } from "../domain/slots";
import { loadSlotConfiguration } from "../infrastructure/slot-command-consumer";
import { createReviewDispatcher } from "../application/review-dispatch";
import type { ReviewEffects } from "../application/ports/review-effects";
import type { ReviewPolicy } from "../domain/reviews";
import { loadReviewConfiguration } from "../infrastructure/review-command-effects";
import { createStreamMonitor } from "../application/stream-monitor";
import { createHerdrPaneIo } from "../infrastructure/herdr-pane";
import { wakeRoute } from "../domain/live-agents";
import { createLauncher } from "../application/launcher";
import type { Registration } from "../domain/launches";
import { claimDatabase } from "../infrastructure/database-owner";
import { createProblemLog } from "../infrastructure/problem-log";
import type { LaunchPolicy } from "../application/ports/launch-effects";
import { loadLaunchPolicy } from "../infrastructure/launch-config";
import { prepareRegistration } from "../infrastructure/session-routes";
export { openCoordinationStores };
export * from "../infrastructure/coord-client";

export function defaultDatabasePath(): string {
  return process.env.MANDEM_COORD_DB ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "mandem", "coordination.sqlite");
}

export interface CoordinationServerOptions {
  databasePath?: string;
  port?: number;
  now?: () => Date;
  repairConfigPath?: string;
  repairs?: { repository: string; consumer: RepairConsumer };
  slotConfigPath?: string;
  slots?: { repository: string; template: SlotTemplate; consumer: SlotConsumer };
  reviewConfigPath?: string;
  reviews?: { policy: ReviewPolicy; effects: ReviewEffects };
  /** A consumer's launch configuration file. Without it, or an injected policy, nothing can be launched. */
  launchConfigPath?: string;
  launchPolicy?: LaunchPolicy;
  herdr?: false | { parentPaneId?: string; run?: (args: string[]) => unknown; runAsync?: (args: string[], timeoutMs?: number) => Promise<unknown> };
}

/**
 * Starts the service. A service that launches agents first claims its database: only the process that owns the database
 * settles or changes launches, and a second one on the same database exits before it changes anything.
 */
export function startCoordinationServer(options: CoordinationServerOptions = {}) {
  const databasePath = options.databasePath ?? defaultDatabasePath();
  const launching = Boolean(options.launchConfigPath || options.launchPolicy);
  if (launching && (options.herdr === false || (options.herdr === undefined && process.env.HERDR_ENV !== "1"))) throw new Error("Launching needs Herdr; start the service with Herdr enabled");
  mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
  const claim = launching ? claimDatabase(databasePath) : undefined;
  try {
    const service = startOwned(options, databasePath);
    return { ...service, async stop() { try { await service.stop(); } finally { claim?.release(); } } };
  } catch (error) { claim?.release(); throw error; }
}

function startOwned(options: CoordinationServerOptions, databasePath: string) {
  if (options.reviewConfigPath && options.reviews) throw new Error("Choose a review config file or injected review adapters");
  if (options.slotConfigPath && options.slots) throw new Error("Choose a slot config file or injected slot consumer");
  if (options.launchConfigPath && options.launchPolicy) throw new Error("Choose a launch config file or an injected launch policy");
  if (options.repairConfigPath && options.repairs) throw new Error("Choose a repair config file or injected repair consumer");
  const repairOptions = options.repairConfigPath ? loadRepairConfiguration(options.repairConfigPath) : options.repairs;
  const slotOptions = options.slotConfigPath ? loadSlotConfiguration(options.slotConfigPath) : options.slots;
  const reviewOptions = options.reviewConfigPath ? loadReviewConfiguration(options.reviewConfigPath) : options.reviews;
  const port = options.port ?? Number(process.env.COORD_SERVICE_PORT ?? 8991);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Port must be an integer between 0 and 65535");
  const stores = openCoordinationStores(databasePath);
  chmodSync(databasePath, 0o600);
  const subscriptions = createSubscriptions();
  const herdrOptions = options.herdr === false ? undefined : options.herdr ?? (
    process.env.HERDR_ENV === "1" ? { ...(process.env.HERDR_PANE_ID ? { parentPaneId: process.env.HERDR_PANE_ID } : {}) } : undefined);
  let lastHerdrProblem: { message: string; at: string } | undefined;
  // Every listing repeats the same problems, so each is logged when it appears or returns, not on every listing.
  const problemLog = createProblemLog(line => console.error(`mandem: ${line}`));
  const paneIo = herdrOptions ? createHerdrPaneIo({ ...herdrOptions, onProblems: report => {
    problemLog.report(report);
    const current = [...report.panes, ...(report.agents ?? [])];
    if (current.length > 0) lastHerdrProblem = { message: current.join("; "), at: (options.now?.() ?? new Date()).toISOString() };
  } }) : undefined;
  const paneQueue = paneIo ? createPaneQueue(paneIo) : undefined;
  const launchPolicy = options.launchConfigPath ? loadLaunchPolicy(options.launchConfigPath) : options.launchPolicy;
  const launcher = launchPolicy && paneIo ? createLauncher({
    store: stores.launchStore, herdr: paneIo, policy: launchPolicy, now: options.now,
    registry: {
      validate(session, role, data) { prepareRegistration(session, role, data); },
      async registrations(session, stream) {
        const found: Registration[] = [];
        for (const record of await stores.sessionStore.list()) {
          const registeredStream = typeof record.data?.stream === "string" ? record.data.stream.trim() : undefined;
          if (record.session !== session && registeredStream !== stream) continue;
          found.push({ session: record.session, ...(registeredStream ? { stream: registeredStream } : {}),
            ...(typeof record.data?.herdrPaneId === "string" ? { paneId: record.data.herdrPaneId } : {}) });
        }
        return found;
      },
      async clearPane(session, pane) {
        const record = await stores.sessionStore.get(session);
        if (!record?.data || record.data.herdrPaneId !== pane) return;
        const rest = { ...record.data };
        delete rest.herdrPaneId;
        await stores.sessionStore.register({ session, role: record.role, data: rest });
      },
      async register({ session, role, pane, data }) {
        await stores.sessionStore.register({ session, role, data: prepareRegistration(session, role, { ...data, herdrPaneId: pane }) });
      },
    },
  }) : undefined;
  // A launch that was starting when the last process stopped cannot be trusted. This runs before any request.
  void launcher?.settleAfterRestart();
  let wakeFailures = 0;
  let lastWakeError: string | undefined;
  const wakes = new Set<Promise<void>>();
  subscriptions.subscribe(undefined, message => {
    if (!paneIo || !message.topic.startsWith("session:")) return;
    const session = message.topic.slice("session:".length);
    const wake = (async () => {
      // Let Bun return the persisted message ID before attempting advisory delivery.
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      try {
        const registered = await stores.sessionStore.get(session);
        const registeredPane = typeof registered?.data?.herdrPaneId === "string" ? registered.data.herdrPaneId : undefined;
        const server = await paneIo.readServer();
        const route = wakeRoute({ session, registered: registered !== undefined, urgent: message.type === "stream.need", ...(registeredPane ? { paneId: registeredPane } : {}), ...server });
        if (route.kind === "wake") await paneIo.wake(route.paneId, message.topic, message.id);
        else if (route.kind === "fail") throw new Error(route.reason);
      } catch (error) {
        wakeFailures++;
        lastWakeError = `Message ${message.id} for ${session}: ${error instanceof Error ? error.message : String(error)}`;
        console.error(`mandem: Herdr wake failed; message remains in inbox. ${lastWakeError}`);
      }
    })();
    wakes.add(wake);
    void wake.finally(() => wakes.delete(wake));
  });
  const repairDispatcher = repairOptions ? createRepairDispatcher({ ...repairOptions, store: stores.repairStore, now: options.now }) : undefined;
  const slotDispatcher = slotOptions ? createSlotDispatcher({ ...slotOptions, store: stores.slotStore, now: options.now }) : undefined;
  let slotFailures = 0; let lastSlotError: string | undefined;
  const slotChecks = new Set<Promise<void>>();
  const streamMonitor = createStreamMonitor({ sessions: {
    async list() { return (await stores.sessionStore.list()).map(parseStreamSession); },
    async get(session) { const value = await stores.sessionStore.get(session); return value ? parseStreamSession(value) : undefined; },
  }, store: stores.streamStore, subscriptions, activity: paneIo ? { read: () => paneIo.readServer() } : undefined, now: options.now, onStop: slotDispatcher ? async () => {
    const check = (async () => { try { await slotDispatcher.check(); } catch (error) { slotFailures++; lastSlotError = error instanceof Error ? error.message : String(error); console.error(`mandem: stop persisted but slot refill failed: ${lastSlotError}`); } })();
    slotChecks.add(check); void check.finally(() => slotChecks.delete(check));
  } : undefined });
  const reviewDispatcher = reviewOptions ? createReviewDispatcher({ store: stores.reviewStore, ...reviewOptions }) : undefined;
  const handler = createCoordServiceRequestHandler({ ...stores, subscriptions, paneQueue, streamMonitor, reviewDispatcher, slotDispatcher, repairDispatcher, launcher,
    paneReader: paneQueue ? () => paneQueue.snapshot() : undefined });
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({ hostname: "127.0.0.1", port, maxRequestBodySize: 64 * 1024,
      fetch: async (request, activeServer) => {
        if (["/slots/check", "/repairs/check"].includes(new URL(request.url).pathname)) activeServer.timeout(request, 0);
        if (new URL(request.url).pathname === "/health" && request.method === "GET") {
          try {
            await stores.sessionStore.list();
            return Response.json({ ok: true, herdr: Boolean(paneIo), wakeFailures, ...(lastHerdrProblem ? { lastHerdrProblem: lastHerdrProblem.message, lastHerdrProblemAt: lastHerdrProblem.at } : {}), ...(slotDispatcher ? { slotFailures, ...(lastSlotError ? { lastSlotError } : {}) } : {}), ...(lastWakeError ? { lastWakeError } : {}) });
          } catch { return Response.json({ ok: false, error: "SQLite unavailable" }, { status: 503 }); }
        }
        return handler(request);
      },
    });
  } catch (error) { stores.close(); throw error; }
  return {
    url: server.url.toString().replace(/\/$/, ""),
    async stop() {
      await server.stop(true);
      await Promise.all(wakes);
      await reviewDispatcher?.drain();
      await Promise.all(slotChecks);
      await slotDispatcher?.drain();
      await repairDispatcher?.drain();
      stores.close();
    },
  };
}
