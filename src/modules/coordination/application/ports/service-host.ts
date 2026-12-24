/** @fileoverview Everything the installer touches outside itself: files, systemd, the running service and the database. */
import type { ServiceEnvironment, SystemdIntent } from "../../domain/service-layout";

/** What is at a path, following links. A link to a folder is a "folder"; a link that leads nowhere is "none". */
export type PathKind = "file" | "folder" | "none";

export interface LaunchSummary {
  readonly session: string;
  readonly stream: string;
  readonly state: string;
  readonly deadlineAt: string;
}

/** What the launch list said, and how the question ended: only a refused connection means that nothing runs. */
export type LaunchesAnswer =
  | { readonly kind: "refused" }
  | { readonly kind: "rows"; readonly rows: readonly LaunchSummary[] }
  | { readonly kind: "unreadable"; readonly reason: string };

export interface HealthAnswer {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
}

export interface ServiceHost {
  readonly platform: string;
  /** This process, so an update can write down who runs it. */
  readonly pid: number;
  /** When the process with this id started, or undefined when none runs. The same id with another start time is another process. */
  processStart(pid: number): string | undefined;
  readonly env: ServiceEnvironment;
  // Files.
  /** What is at the path, following links. */
  pathKind(path: string): PathKind;
  /** Whether the path itself is a symbolic link, even one that leads nowhere. */
  isLink(path: string): boolean;
  /** The permission bits of the path, following links, or undefined when there is none. */
  modeOf(path: string): number | undefined;
  readText(path: string): string | undefined;
  readLink(path: string): string | undefined;
  realPath(path: string): string;
  listFolder(path: string): string[];
  sha256(path: string): string;
  sha256OfText(text: string): string;
  isExecutable(path: string): boolean;
  makeFolder(path: string, mode: number): void;
  copyFile(from: string, to: string, mode: number): void;
  writeFile(path: string, text: string, mode: number): void;
  /** Replaces the link in one rename, so the link names the old or the new target and nothing between. */
  moveLink(link: string, target: string): void;
  removeFile(path: string): void;
  // The machine.
  /** Runs `FILE --version`, the operator's own build, and returns what it printed. */
  versionOutput(binary: string): Promise<string>;
  findOnPath(command: string): string | undefined;
  canBind(port: number): Promise<boolean>;
  journalIsPersistent(): boolean;
  linger(): Promise<"yes" | "no" | "unknown">;
  // systemd.
  runSystemd(intent: SystemdIntent): Promise<void>;
  isActive(unit: string): Promise<string>;
  // The service and its database.
  health(port: number): Promise<HealthAnswer | undefined>;
  launches(port: number): Promise<LaunchesAnswer>;
  backupDatabase(database: string, to: string): Promise<void>;
  /** A digest of the database's table and index definitions, or undefined when there is no database. */
  schemaDigest(database: string): Promise<string | undefined>;
  /** Validates a launch configuration with the service's own loader and names its profiles. Throws when it is invalid. */
  launchProfiles(file: string): readonly { readonly name: string; readonly kind: string }[];
  sleep(ms: number): Promise<void>;
  now(): Date;
}
