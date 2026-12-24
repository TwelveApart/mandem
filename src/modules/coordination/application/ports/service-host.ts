/** @fileoverview Everything the installer touches outside itself: files, systemd, the running service and the database. */
import type { ServiceEnvironment, SystemdIntent } from "../../domain/service-layout";

export type PathKind = "file" | "folder" | "link" | "none";

export interface LaunchSummary {
  readonly session: string;
  readonly stream: string;
  readonly state: string;
  readonly deadlineAt: string;
}

export interface HealthAnswer {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
}

export interface ServiceHost {
  readonly platform: string;
  readonly env: ServiceEnvironment;
  // Files.
  pathKind(path: string): PathKind;
  readText(path: string): string | undefined;
  readLink(path: string): string | undefined;
  realPath(path: string): string;
  listFolder(path: string): string[];
  sha256(path: string): string;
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
  /** The launch rows, or undefined when the service does not answer. */
  launches(port: number): Promise<readonly LaunchSummary[] | undefined>;
  backupDatabase(database: string, to: string): Promise<void>;
  /** A digest of the database's table and index definitions, or undefined when there is no database. */
  schemaDigest(database: string): Promise<string | undefined>;
  /** Validates a launch configuration with the service's own loader and names its profiles. Throws when it is invalid. */
  launchProfiles(file: string): readonly { readonly name: string; readonly kind: string }[];
  sleep(ms: number): Promise<void>;
  now(): Date;
}
