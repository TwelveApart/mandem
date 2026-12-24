/** @fileoverview A temporary home with a fake systemctl and loginctl, built dist folders and a scripted health answer, for the service installer. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServiceHost } from "../../application/ports/service-host";
import type { ServiceRequest } from "../../application/service-installer";
import { createServiceHost } from "../../infrastructure/service-host";

export interface Machine {
  readonly root: string;
  readonly home: string;
  readonly bin: string;
  readonly env: Record<string, string>;
  /** The `systemctl` commands so far that change something, one line each, such as `--user enable --now mandem-alpha.service`. Questions (`is-active`) are left out. */
  systemctlCalls(): string[];
  setLinger(value: "yes" | "no"): void;
  /** Makes a `systemctl` verb fail from now on. */
  failSystemctl(verb: string | undefined): void;
  isActive(): boolean;
  /**
   * A built dist folder whose `mandem-server --version` prints the version. `marker` makes two builds differ; a `broken`
   * build is one whose service exits at once, so nothing answers after the fake systemctl starts it.
   */
  dist(version: string, marker?: string, options?: { broken?: boolean; onlyCli?: boolean }): string;
  /** The SHA-256 of the executable the fake service manager started last, or undefined when nothing runs. */
  running(): string | undefined;
  /** Stops the fake process, as if it died. */
  crash(): void;
  /** Makes the fake service run as this build, as if it had been started earlier from another file. */
  runAs(sha256: string): void;
  /** Moves the fake clock on, as time passing between two commands. */
  tick(ms: number): void;
  herdr(): string;
  launchFile(profile?: string): string;
  /**
   * How a running service answers health: by default 200 with the build of the executable that runs. A test replaces
   * `answer`; it is not asked when nothing runs (the connection is refused).
   */
  health: { answer: (running: { current: string | undefined; sha256: string }) => { status: number; body: Record<string, unknown> } | undefined; build(sha256: string): Record<string, unknown> };
  /** The launch list: rows, or a refused connection, a timeout, or an HTTP 500. */
  launches: { rows: unknown[] | undefined; fail?: "timeout" | "500" };
  host(overrides?: Partial<ServiceHost>): ServiceHost;
  /** Every path under the home and state, for "nothing changed" checks. */
  tree(): string[];
  cleanup(): void;
}

function script(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

export function machine(): Machine {
  const root = mkdtempSync(join(tmpdir(), "mandem-service-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const control = join(root, "control");
  for (const folder of [home, bin, control]) mkdirSync(folder, { recursive: true });
  const unitFolder = join(home, "config", "systemd", "user");
  // Starting a unit runs what its ExecStart names, as systemd would: the file `current` links to at that moment. A build
  // that is marked BROKEN exits at once, so nothing answers.
  script(join(bin, "systemctl"), `echo "$*" >> '${control}/systemctl.log'
[ -f '${control}/fail-'"$2" ] && { echo "Failed to $2: Unit not found." >&2; exit 1; }
for unit in "$@"; do :; done
start() {
  exe="$(sed -n 's/^ExecStart=\\([^ ]*\\) .*/\\1/p' '${unitFolder}'/"$unit")"
  if [ -f "$exe" ] && ! grep -q BROKENBUILD "$exe"; then sha256sum "$exe" | cut -d' ' -f1 > '${control}/running'; else rm -f '${control}/running'; fi
  touch '${control}/active'
}
case "$2" in
  enable|start) if [ -f '${control}/active' ] && [ -f '${control}/running' ]; then :; else start; fi;; # enable --now leaves a running unit alone, as systemd does
  restart) start;;
  disable|stop) rm -f '${control}/active' '${control}/running';;
  is-active) if [ -f '${control}/active' ]; then echo active; else echo inactive; exit 3; fi;;
esac`);
  script(join(bin, "loginctl"), `echo "Linger=$(cat '${control}/linger')"`);
  writeFileSync(join(control, "linger"), "yes");
  script(join(bin, "herdr"), "exit 0");
  const env: Record<string, string> = { HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"), XDG_CONFIG_HOME: join(home, "config"), PATH: `${bin}:/usr/bin:/bin`, USER: "tester" };
  let builds = 0;
  const state: Pick<Machine, "health" | "launches"> = {
    health: { answer: ({ sha256 }) => ({ status: 200, body: { ok: true, herdr: "connected", build: { version: "x", sha256 } } }), build: (sha256) => ({ version: "x", sha256 }) },
    launches: { rows: [] },
  };
  let hosts = 0;
  let clock = Date.parse("2026-12-24T10:11:12.345Z");
  const refused = (): Error => Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
  const walk = (folder: string, found: string[]): string[] => {
    if (!existsSync(folder)) return found;
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      found.push(path);
      if (entry.isDirectory()) walk(path, found);
    }
    return found;
  };
  return {
    root, home, bin, env, ...state,
    systemctlCalls: () => (existsSync(join(control, "systemctl.log")) ? readFileSync(join(control, "systemctl.log"), "utf8").trim().split("\n").filter((line) => line !== "" && !line.includes(" is-active ")) : []),
    setLinger: (value) => writeFileSync(join(control, "linger"), value),
    failSystemctl: (verb) => { for (const name of readdirSync(control)) if (name.startsWith("fail-")) rmSync(join(control, name)); if (verb) writeFileSync(join(control, `fail-${verb}`), ""); },
    isActive: () => existsSync(join(control, "active")),
    dist(version, marker = "", options = {}) {
      const folder = join(root, `dist-${++builds}`);
      mkdirSync(folder);
      script(join(folder, "mandem-server"), `[ "$1" = "--version" ] && echo "mandem-server ${version}"\n# build ${version} ${marker} ${options.onlyCli ? 0 : builds} ${options.broken ? "BROKENBUILD" : ""}`);
      script(join(folder, "mandem"), `echo mandem # build ${version} ${marker} ${builds}`);
      return folder;
    },
    running: () => (existsSync(join(control, "running")) ? readFileSync(join(control, "running"), "utf8").trim() : undefined),
    crash: () => rmSync(join(control, "running"), { force: true }),
    tick: (ms) => { clock += ms; },
    runAs: (sha256) => { writeFileSync(join(control, "running"), sha256); writeFileSync(join(control, "active"), ""); },
    herdr: () => join(bin, "herdr"),
    launchFile(profile = "builder") {
      const path = join(root, `launch-${profile}.json`);
      writeFileSync(path, JSON.stringify({ version: 1, profiles: { [profile]: { kind: "codex", args: [], timeoutMs: 1000, startMarginMs: 0 } } }));
      return path;
    },
    host(overrides = {}) {
      const real = createServiceHost({
        env, systemctl: join(bin, "systemctl"), loginctl: join(bin, "loginctl"), journalFolder: join(root, "no-journal"),
        // A sleep moves the clock, so a wait that ends by the clock ends here without really waiting.
        sleep: async (ms) => { clock += ms; }, now: () => new Date(clock),
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          const current = join(env.XDG_DATA_HOME!, "mandem", "consumers", "alpha", "current");
          let target: string | undefined;
          try { target = readlinkSync(current); } catch { target = undefined; }
          const sha256 = existsSync(join(control, "running")) ? readFileSync(join(control, "running"), "utf8").trim() : undefined;
          if (sha256 === undefined) throw refused();
          if (url.endsWith("/launches")) {
            if (state.launches.rows === undefined) throw refused();
            if (state.launches.fail === "timeout") throw Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
            if (state.launches.fail === "500") return new Response("oops", { status: 500 });
            return Response.json(state.launches.rows);
          }
          const answer = state.health.answer({ current: target, sha256 });
          if (!answer) throw refused();
          return Response.json(answer.body, { status: answer.status });
        }) as typeof fetch,
      });
      // Every command is a new fake process, and none of them runs after the command ends, unless a test says so.
      return { ...real, pid: 400_000 + ++hosts, processStart: () => undefined, ...overrides };
    },
    tree: () => [...walk(home, []), ...walk(control, []).filter((path) => !path.endsWith("systemctl.log"))].sort(),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export const quickWait: NonNullable<ServiceRequest["wait"]> = { timeoutMs: 50, intervalMs: 10 };
