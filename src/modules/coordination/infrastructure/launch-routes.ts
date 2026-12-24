/** @fileoverview Launch routes: reserve-start-confirm, recover and release, and the list of launches. */
import type { Launcher } from "../application/launcher";
import type { LaunchStore } from "../application/ports/launch-store";
import { HerdrUnavailable } from "./herdr-connection";
import { LaunchRefused, LaunchUncertain, type LaunchRequest } from "../domain/launches";

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("The request body must be a JSON object");
  return value as Record<string, unknown>;
}
function text(input: Record<string, unknown>, name: string): string {
  const value = input[name];
  if (typeof value !== "string" || value.trim() === "") throw new Error(`Missing ${name}: it must be a non-empty string`);
  return value;
}
function parseRequest(input: Record<string, unknown>): LaunchRequest {
  const data = input.data;
  if (data !== undefined && (data === null || typeof data !== "object" || Array.isArray(data))) throw new Error("data must be a JSON object");
  return { session: text(input, "session"), stream: text(input, "stream"), profile: text(input, "profile"), pane: text(input, "pane"), worktree: text(input, "worktree"), briefFile: text(input, "briefFile"), role: text(input, "role"),
    ...(data ? { data: data as Record<string, unknown> } : {}) };
}

export async function handleLaunchRoutes(request: Request, url: URL, store?: LaunchStore, launcher?: Launcher): Promise<Response | undefined> {
  if (!url.pathname.startsWith("/launches")) return undefined;
  if (url.pathname === "/launches" && request.method === "GET") {
    return store ? Response.json(await store.list()) : Response.json({ error: "launch store not configured" }, { status: 503 });
  }
  if (request.method !== "POST") return undefined;
  if (!launcher) return Response.json({ error: "launching is disabled; start the service with --launch-config" }, { status: 503 });
  try {
    const body = record(await request.json());
    if (url.pathname === "/launches") return Response.json(await launcher.launch(parseRequest(body)));
    if (url.pathname === "/launches/recover") return Response.json(await launcher.recover(text(body, "session")));
    if (url.pathname === "/launches/release") return Response.json(await launcher.release(text(body, "session"), { confirmNoAgent: body.confirmNoAgent === true }));
    return undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof LaunchUncertain) return Response.json({ error: message, state: error.row.state, row: error.row }, { status: 409 });
    if (error instanceof HerdrUnavailable) return Response.json({ error: `Herdr is not reachable: ${message}` }, { status: 503 });
    if (error instanceof LaunchRefused) return Response.json({ error: message }, { status: 409 });
    return Response.json({ error: message }, { status: 400 });
  }
}
