/** @fileoverview The real machine behind `mandem service`: files, systemctl and loginctl, the running service and its database. */
import { Database } from "bun:sqlite";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { HealthAnswer, LaunchSummary, PathKind, ServiceHost } from "../application/ports/service-host";
import { systemctlArgs } from "../domain/service-layout";
import { describeLaunchConfig } from "./launch-config";

const run = promisify(execFile);

export interface ServiceHostOptions {
  env: ServiceHost["env"];
  platform?: string;
  /** The `systemctl` and `loginctl` programs. A test points them at scripts that only write a log. */
  systemctl?: string;
  loginctl?: string;
  journalFolder?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

function failure(error: unknown, what: string): Error {
  const detail = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
  const text = [detail.stderr, detail.stdout].find((part) => typeof part === "string" && part.trim() !== "");
  return new Error(`${what} failed: ${typeof text === "string" ? text.trim() : String(detail.message ?? error)}`);
}

export function createServiceHost(options: ServiceHostOptions): ServiceHost {
  const systemctl = options.systemctl ?? "systemctl";
  const loginctl = options.loginctl ?? "loginctl";
  const fetchImpl = options.fetchImpl ?? fetch;
  /** Writes next to the target and renames, so a reader sees the old file or the whole new one. */
  const place = (path: string, mode: number, write: (temporary: string) => void): void => {
    const temporary = `${path}.part-${process.pid}`;
    try { write(temporary); chmodSync(temporary, mode); renameSync(temporary, path); }
    catch (error) { rmSync(temporary, { force: true }); throw error; }
  };
  const answer = async (port: number, path: string): Promise<Response | undefined> => {
    try { return await fetchImpl(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(3000) }); } catch { return undefined; }
  };
  return {
    platform: options.platform ?? process.platform,
    env: options.env,
    pathKind(path): PathKind {
      try { const stat = lstatSync(path); return stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "folder" : "file"; } catch { return "none"; }
    },
    readText(path) { try { return readFileSync(path, "utf8"); } catch { return undefined; } },
    readLink(path) { try { return readlinkSync(path); } catch { return undefined; } },
    realPath: (path) => realpathSync(path),
    listFolder(path) { try { return readdirSync(path); } catch { return []; } },
    sha256: (path) => createHash("sha256").update(readFileSync(path)).digest("hex"),
    isExecutable(path) { try { accessSync(path, constants.X_OK); return true; } catch { return false; } },
    makeFolder(path, mode) { mkdirSync(path, { recursive: true, mode }); chmodSync(path, mode); },
    copyFile(from, to, mode) { place(to, mode, (temporary) => copyFileSync(from, temporary)); },
    writeFile(path, text, mode) { place(path, mode, (temporary) => writeFileSync(temporary, text)); },
    moveLink(link, target) {
      const temporary = `${link}.new-${process.pid}`;
      rmSync(temporary, { force: true });
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(target, temporary);
      try { renameSync(temporary, link); } catch (error) { rmSync(temporary, { force: true }); throw error; }
    },
    removeFile(path) { rmSync(path, { force: true }); },
    async versionOutput(binary) {
      try { return (await run(binary, ["--version"], { timeout: 10_000 })).stdout; } catch (error) { throw failure(error, `${binary} --version`); }
    },
    findOnPath(command) {
      for (const folder of (options.env.PATH ?? "").split(delimiter)) {
        if (folder === "") continue;
        const candidate = join(folder, command);
        try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* not here */ }
      }
      return undefined;
    },
    canBind(port) {
      return new Promise((resolve) => {
        const probe = createServer();
        probe.once("error", () => resolve(false));
        probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
      });
    },
    journalIsPersistent: () => existsSync(options.journalFolder ?? "/var/log/journal"),
    async linger() {
      const user = options.env.USER ?? userInfo().username;
      try {
        const text = (await run(loginctl, ["show-user", user, "-p", "Linger"], { timeout: 10_000 })).stdout.trim();
        return text === "Linger=yes" ? "yes" : text === "Linger=no" ? "no" : "unknown";
      } catch { return "unknown"; }
    },
    async runSystemd(intent) {
      const args = systemctlArgs(intent);
      try { await run(systemctl, args, { timeout: 60_000 }); } catch (error) { throw failure(error, `systemctl ${args.join(" ")}`); }
    },
    async isActive(unit) {
      try { return (await run(systemctl, ["--user", "is-active", unit], { timeout: 10_000 })).stdout.trim() || "unknown"; }
      catch (error) { const out = (error as { stdout?: unknown }).stdout; return typeof out === "string" && out.trim() !== "" ? out.trim() : "unknown"; }
    },
    async health(port): Promise<HealthAnswer | undefined> {
      const response = await answer(port, "/health");
      if (!response) return undefined;
      try { const body: unknown = await response.json(); return typeof body === "object" && body !== null && !Array.isArray(body) ? { status: response.status, body: body as Record<string, unknown> } : undefined; }
      catch { return undefined; }
    },
    async launches(port): Promise<readonly LaunchSummary[] | undefined> {
      const response = await answer(port, "/launches");
      if (!response) return undefined;
      if (!response.ok) return [];
      try {
        const rows: unknown = await response.json();
        return Array.isArray(rows) ? rows.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null)
          .map((row) => ({ session: String(row.session), stream: String(row.stream), state: String(row.state), deadlineAt: String(row.deadlineAt) })) : [];
      } catch { return []; }
    },
    async backupDatabase(database, to) {
      const target = to.replace(/'/gu, "''");
      let source: Database;
      try { source = new Database(database, { readonly: true }); } catch { source = new Database(database); }
      try { source.exec(`VACUUM INTO '${target}'`); } finally { source.close(); }
      chmodSync(to, 0o600);
    },
    async schemaDigest(database) {
      if (!existsSync(database)) return undefined;
      const source = new Database(database, { readonly: true });
      try {
        const rows = source.query<{ type: string; name: string; tbl_name: string; sql: string | null }, []>("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
        return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
      } finally { source.close(); }
    },
    launchProfiles: (file) => describeLaunchConfig(file),
    sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    now: options.now ?? (() => new Date()),
  };
}
