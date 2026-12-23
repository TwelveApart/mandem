/** @fileoverview Reads a consumer's launch configuration file into the launch policy. Mandem has no defaults for any of it. */
import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import type { LaunchPolicy } from "../application/ports/launch-effects";
import type { LaunchRequest } from "../domain/launches";

const execute = promisify(execFile);
const tokens = ["session", "pane", "worktree", "briefFile"] as const;
type Token = (typeof tokens)[number];
const defaultTimeoutMs = 60_000;

interface LaunchConfig {
  readonly kind: string;
  readonly args: readonly string[];
  readonly trustCheck?: readonly string[];
  readonly timeoutMs: number;
}

function strings(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error(`Launch configuration ${name} must be a list of strings`);
  return value as string[];
}

function checkTokens(values: readonly string[], name: string): void {
  for (const value of values) {
    for (const match of value.matchAll(/\{([^{}]*)\}/gu)) {
      if (!tokens.includes(match[1] as Token)) throw new Error(`Launch configuration ${name} uses ${match[0]}; only {session}, {pane}, {worktree} and {briefFile} are known`);
    }
  }
}

function parse(text: string): LaunchConfig {
  const value: unknown = JSON.parse(text);
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Launch configuration must be a JSON object");
  const input = value as Record<string, unknown>;
  if (input.version !== 1) throw new Error("Launch configuration must be version 1");
  if (typeof input.kind !== "string" || !/^[a-z][a-z0-9-]*$/u.test(input.kind)) throw new Error("Launch configuration kind must be a Herdr agent kind such as codex or claude");
  const args = strings(input.args ?? [], "args");
  checkTokens(args, "args");
  const trustCheck = input.trustCheck === undefined ? undefined : strings(input.trustCheck, "trustCheck");
  if (trustCheck && trustCheck.length === 0) throw new Error("Launch configuration trustCheck must name a program");
  if (trustCheck) checkTokens(trustCheck, "trustCheck");
  const timeoutMs = input.timeoutMs === undefined ? defaultTimeoutMs : input.timeoutMs;
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 300_000) {
    throw new Error("Launch configuration timeoutMs must be a whole number from 1000 to 300000 (Herdr's own limit)");
  }
  return { kind: input.kind, args, ...(trustCheck ? { trustCheck } : {}), timeoutMs };
}

function fill(values: readonly string[], request: LaunchRequest): string[] {
  const filled: Record<Token, string> = { session: request.session, pane: request.pane, worktree: request.worktree, briefFile: request.briefFile };
  return values.map((value) => value.replace(/\{([^{}]*)\}/gu, (_, name: Token) => filled[name]));
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

export function loadLaunchPolicy(path: string): LaunchPolicy {
  const config = parse(readFileSync(path, "utf8"));
  return {
    async prepare(request) {
      if (!isAbsolute(request.worktree)) throw new Error("The worktree must be an absolute path");
      if (!isDirectory(request.worktree)) throw new Error(`The worktree ${request.worktree} is not a directory`);
      if (!isAbsolute(request.briefFile)) throw new Error("The brief file must be an absolute path");
      let brief: string;
      try { brief = readFileSync(request.briefFile, "utf8"); } catch { throw new Error(`The brief file ${request.briefFile} cannot be read`); }
      if (brief.trim() === "") throw new Error(`The brief file ${request.briefFile} is empty`);
      if (config.trustCheck) {
        const [program, ...args] = fill(config.trustCheck, request);
        try { await execute(program ?? "", args, { cwd: request.worktree, timeout: 30_000 }); }
        catch (error) {
          const detail = error instanceof Error && "stderr" in error && typeof error.stderr === "string" && error.stderr.trim() ? error.stderr.trim() : error instanceof Error ? error.message : String(error);
          throw new Error(`The trust check failed: ${detail}`);
        }
      }
      return { kind: config.kind, args: fill(config.args, request), timeoutMs: config.timeoutMs };
    },
  };
}
