/** @fileoverview Which build a service process is: its version and the SHA-256 of the executable file it runs, read once at start. */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

export interface RunningBuild {
  readonly version: string;
  /** Settles with the digest of the executable, or undefined when it cannot be read. */
  sha256(): Promise<string | undefined>;
}

/** Starts reading the executable now, so a health answer later does not wait for the hash. */
export function runningBuild(version: string, executable: string = process.execPath): RunningBuild {
  const digest = new Promise<string | undefined>((resolve) => {
    const hash = createHash("sha256");
    const stream = createReadStream(executable);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.once("end", () => resolve(hash.digest("hex")));
    stream.once("error", () => resolve(undefined));
  });
  return { version, sha256: () => digest };
}
