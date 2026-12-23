/** @fileoverview One process owns a database for launching; the operating system frees the claim when that process dies. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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

test("a symlink to the database is the same database", () => {
  const dir = mkdtempSync(join(tmpdir(), "mandem-owner-"));
  try {
    const db = join(dir, "coordination.sqlite");
    const link = join(dir, "link.sqlite");
    writeFileSync(db, ""); // a real service has a database file by its second start
    const first = claimDatabase(db);
    symlinkSync(db, link);
    expect(() => claimDatabase(link)).toThrow(/already owned/u);
    first.release();
    unlinkSync(link);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("two services that claim at the same instant yield exactly one winner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mandem-owner-"));
  try {
    for (let trial = 0; trial < 6; trial++) {
      const db = join(dir, `trial-${trial}.sqlite`);
      const at = Date.now() + 1500;
      const script = `import { claimDatabase } from ${JSON.stringify(join(import.meta.dir, "../infrastructure/database-owner.ts"))};
        while (Date.now() < ${at}) { /* start together */ }
        try { claimDatabase(${JSON.stringify(db)}); console.log("won"); await Bun.sleep(2500); } catch { console.log("lost"); }`;
      const children = [0, 1].map(() => Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" }));
      const outcomes = await Promise.all(children.map(async (child) => { const text = await new Response(child.stdout).text(); await child.exited; return text.trim(); }));
      expect({ trial, outcomes: outcomes.sort() }).toEqual({ trial, outcomes: ["lost", "won"] });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);
