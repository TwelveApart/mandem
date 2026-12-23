/** @fileoverview One process owns a database for launching; the operating system frees the claim when that process dies. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimDatabase } from "../infrastructure/database-owner";

test("a second claim on the same database fails while the first holds it, and succeeds after release", () => {
  const dir = mkdtempSync(join(tmpdir(), "mandem-owner-"));
  try {
    const db = join(dir, "coordination.sqlite");
    const first = claimDatabase(db);
    expect(() => claimDatabase(db)).toThrow(/already owned by another Mandem service/u);
    expect(claimDatabase(join(dir, "other.sqlite"))).toBeDefined();
    first.release();
    claimDatabase(db).release();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a process that dies without releasing, even by kill -9, frees its claim", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mandem-owner-"));
  try {
    const db = join(dir, "coordination.sqlite");
    const child = Bun.spawn(["bun", "-e", `import { claimDatabase } from ${JSON.stringify(join(import.meta.dir, "../infrastructure/database-owner.ts"))}; claimDatabase(${JSON.stringify(db)}); console.log("claimed"); setInterval(() => undefined, 1000);`], { stdout: "pipe", stderr: "pipe" });
    const reader = child.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("claimed");
    expect(() => claimDatabase(db)).toThrow(/already owned/u);
    child.kill("SIGKILL");
    await child.exited;
    claimDatabase(db).release();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
