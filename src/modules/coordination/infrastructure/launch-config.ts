/** @fileoverview Reads a consumer's launch profiles into the launch policy. Mandem has no defaults, and a request never carries a command. */
import { execFile } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import type { LaunchPolicy } from "../application/ports/launch-effects";
import type { LaunchRequest } from "../domain/launches";

const execute = promisify(execFile);
type Token = "session" | "pane" | "worktree" | "briefFile";
const defaultTimeoutMs = 60_000;
const defaultMarginMs = 30_000;
const defaultTrustTimeoutMs = 30_000;

interface Profile {
  readonly kind: string;
  readonly args: readonly string[];
  readonly trustCheck?: readonly string[];
  readonly trustTimeoutMs: number;
  readonly timeoutMs: number;
  readonly marginMs: number;
}

function strings(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error(`Launch profile ${name} must be a list of strings`);
  return value as string[];
}

function whole(value: unknown, name: string, fallback: number, min: number, max: number): number {
  const chosen = value === undefined ? fallback : value;
  if (typeof chosen !== "number" || !Number.isInteger(chosen) || chosen < min || chosen > max) throw new Error(`Launch profile ${name} must be a whole number from ${min} to ${max}`);
  return chosen;
}

function parseProfile(name: string, value: unknown): Profile {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`Launch profile ${name} must be a JSON object`);
  const input = value as Record<string, unknown>;
  if (typeof input.kind !== "string" || !/^[a-z][a-z0-9-]*$/u.test(input.kind)) throw new Error(`Launch profile ${name}: kind must be a Herdr agent kind such as codex or claude`);
  const args = strings(input.args ?? [], `${name} args`);
  const trustCheck = input.trustCheck === undefined ? undefined : strings(input.trustCheck, `${name} trustCheck`);
  if (trustCheck && trustCheck.length === 0) throw new Error(`Launch profile ${name}: trustCheck must name a program`);
  if (trustCheck && (!isAbsolute(trustCheck[0] ?? "") || /\{(session|pane|worktree|briefFile)\}/u.test(trustCheck[0] ?? ""))) {
    throw new Error(`Launch profile ${name}: the trustCheck program must be an absolute path with no {token} in it, so it cannot run from the worktree being checked`);
  }
  return {
    kind: input.kind, args, ...(trustCheck ? { trustCheck } : {}),
    trustTimeoutMs: whole(input.trustTimeoutMs, `${name} trustTimeoutMs`, defaultTrustTimeoutMs, 100, 300_000),
    timeoutMs: whole(input.timeoutMs, `${name} timeoutMs`, defaultTimeoutMs, 1_000, 300_000),
    marginMs: whole(input.startMarginMs, `${name} startMarginMs`, defaultMarginMs, 0, 600_000),
  };
}

function parse(text: string): ReadonlyMap<string, Profile> {
  const value: unknown = JSON.parse(text);
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Launch configuration must be a JSON object");
  const input = value as Record<string, unknown>;
  if (input.version !== 1) throw new Error("Launch configuration must be version 1");
  const profiles = input.profiles;
  if (profiles === null || typeof profiles !== "object" || Array.isArray(profiles) || Object.keys(profiles).length === 0) throw new Error("Launch configuration needs at least one profile");
  const map = new Map<string, Profile>();
  for (const [name, profile] of Object.entries(profiles)) {
    if (!/^[a-z][a-z0-9-]{0,31}$/u.test(name)) throw new Error(`The profile name ${JSON.stringify(name)} must be lowercase letters, digits and "-", from 1 to 32 characters`);
    map.set(name, parseProfile(name, profile));
  }
  return map;
}

/** Replaces only the four known tokens. Any other brace is literal, so inline JSON settings work. */
function fill(values: readonly string[], request: LaunchRequest, worktree: string): string[] {
  const filled: Record<Token, string> = { session: request.session, pane: request.pane, worktree, briefFile: request.briefFile };
  return values.map((value) => value.replace(/\{(session|pane|worktree|briefFile)\}/gu, (_, name: Token) => filled[name]));
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** The profiles of a launch configuration, read with the service's own parser. Throws when the file is not valid. */
export function describeLaunchConfig(path: string): { name: string; kind: string }[] {
  return [...parse(readFileSync(path, "utf8")).entries()].map(([name, profile]) => ({ name, kind: profile.kind }));
}

export function loadLaunchPolicy(path: string): LaunchPolicy {
  const profiles = parse(readFileSync(path, "utf8"));
  return {
    async prepare(request) {
      const profile = profiles.get(request.profile);
      if (!profile) throw new Error(`There is no launch profile ${request.profile}; the configuration has: ${[...profiles.keys()].join(", ")}`);
      if (!isAbsolute(request.worktree)) throw new Error("The worktree must be an absolute path");
      if (!isDirectory(request.worktree)) throw new Error(`The worktree ${request.worktree} is not a directory`);
      const worktree = realpathSync(request.worktree);
      if (!isAbsolute(request.briefFile)) throw new Error("The brief file must be an absolute path");
      let brief: string;
      try { brief = readFileSync(request.briefFile, "utf8"); } catch { throw new Error(`The brief file ${request.briefFile} cannot be read`); }
      if (brief.trim() === "") throw new Error(`The brief file ${request.briefFile} is empty`);
      if (profile.trustCheck) {
        const [program = "", ...args] = [profile.trustCheck[0] ?? "", ...fill(profile.trustCheck.slice(1), request, worktree)];
        try { await execute(program, args, { cwd: worktree, timeout: profile.trustTimeoutMs, killSignal: "SIGKILL" }); }
        catch (error) {
          const stderr = error instanceof Error && "stderr" in error && typeof error.stderr === "string" ? error.stderr.trim() : "";
          const killed = error instanceof Error && "killed" in error && error.killed === true;
          const detail = killed ? `it did not finish within ${profile.trustTimeoutMs} ms` : stderr || (error instanceof Error ? error.message : String(error));
          throw new Error(`The trust check failed: ${detail}`);
        }
      }
      return { kind: profile.kind, args: fill(profile.args, request, worktree), timeoutMs: profile.timeoutMs, marginMs: profile.marginMs, worktree };
    },
  };
}
