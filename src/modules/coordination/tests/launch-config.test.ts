/** @fileoverview The consumer's launch configuration: named profiles, worktree and brief rules, and a trust check that cannot pass by overrunning. */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadLaunchPolicy } from "../infrastructure/launch-config";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(profiles: Record<string, unknown>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mandem-launch-config-")));
  dirs.push(root);
  const worktree = join(root, "work");
  mkdirSync(worktree);
  const briefFile = join(worktree, "brief.md");
  writeFileSync(briefFile, "Do the work.\n");
  const path = join(root, "launch.json");
  const write = (next: Record<string, unknown>) => writeFileSync(path, JSON.stringify({ version: 1, profiles: next }));
  write(profiles);
  const request = { session: "builder-a", stream: "issue:1", profile: "codex-builder", pane: "w4:p1", worktree, briefFile, role: "engineer" };
  return { root, path, worktree, briefFile, request, write };
}

const codex = { kind: "codex", args: ["--cd", "{worktree}", "-c", "model_instructions_file={briefFile}", "{session}"] };

describe("launch profiles", () => {
  it("picks a profile by name, fills its arguments from the request, and passes the brief only as a file", async () => {
    const f = fixture({ "codex-builder": codex, "claude-builder": { kind: "claude", args: ["--model", "x"], timeoutMs: 90_000, startMarginMs: 5_000 } });
    const policy = loadLaunchPolicy(f.path);
    expect(await policy.prepare(f.request)).toEqual({ kind: "codex", args: ["--cd", f.worktree, "-c", `model_instructions_file=${f.briefFile}`, "builder-a"], timeoutMs: 60_000, marginMs: 30_000, worktree: f.worktree });
    expect(await policy.prepare({ ...f.request, profile: "claude-builder" })).toMatchObject({ kind: "claude", timeoutMs: 90_000, marginMs: 5_000 });
  });

  it("refuses a profile the file does not name, whatever the request says about commands", async () => {
    const f = fixture({ "codex-builder": codex });
    await expect(loadLaunchPolicy(f.path).prepare({ ...f.request, profile: "nope" })).rejects.toThrow(/profile nope.*codex-builder/u);
    await expect(loadLaunchPolicy(f.path).prepare({ ...f.request, profile: "kind" })).rejects.toThrow(/profile kind/u);
  });

  it("keeps literal braces, and replaces only the four known tokens", async () => {
    const f = fixture({ "codex-builder": { kind: "codex", args: ["-c", 'x={"permissions":{}}', "y={a=1}", "{unknown}", "{pane}"] } });
    expect((await loadLaunchPolicy(f.path).prepare(f.request)).args).toEqual(["-c", 'x={"permissions":{}}', "y={a=1}", "{unknown}", "w4:p1"]);
  });

  it("refuses a worktree or brief that is relative, missing, or empty", async () => {
    const f = fixture({ "codex-builder": codex });
    const policy = loadLaunchPolicy(f.path);
    await expect(policy.prepare({ ...f.request, worktree: "work" })).rejects.toThrow(/absolute/u);
    await expect(policy.prepare({ ...f.request, worktree: join(f.root, "nope") })).rejects.toThrow(/worktree/u);
    await expect(policy.prepare({ ...f.request, briefFile: join(f.worktree, "nope.md") })).rejects.toThrow(/brief/u);
    writeFileSync(f.briefFile, "  \n");
    await expect(policy.prepare(f.request)).rejects.toThrow(/empty/u);
  });

  it("runs the trust check with the worktree and refuses the launch when it fails", async () => {
    const f = fixture({});
    const script = join(f.root, "trust.sh");
    writeFileSync(script, `#!/bin/sh\n[ "$1" = "${f.worktree}" ]\n`);
    chmodSync(script, 0o755);
    f.write({ "codex-builder": { ...codex, trustCheck: [script, "{worktree}"] } });
    const policy = loadLaunchPolicy(f.path);
    await expect(policy.prepare(f.request)).resolves.toMatchObject({ kind: "codex" });
    writeFileSync(script, `#!/bin/sh\necho "folder is not trusted" >&2\nexit 3\n`);
    await expect(policy.prepare(f.request)).rejects.toThrow(/trust check failed.*not trusted/su);
  });

  it("kills a trust check that ignores SIGTERM at its time limit, and a timeout is a refusal", async () => {
    const f = fixture({});
    const script = join(f.root, "slow.sh");
    writeFileSync(script, `#!/bin/sh\ntrap '' TERM\nsleep 5\nexit 0\n`);
    chmodSync(script, 0o755);
    f.write({ "codex-builder": { ...codex, trustCheck: [script], trustTimeoutMs: 300 } });
    const started = Date.now();
    await expect(loadLaunchPolicy(f.path).prepare(f.request)).rejects.toThrow(/trust check failed/u);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("refuses a trust check whose program is not an absolute path, so it cannot run from the worktree being checked", async () => {
    const f = fixture({});
    f.write({ "codex-builder": { ...codex, trustCheck: ["./check", "{worktree}"] } });
    expect(() => loadLaunchPolicy(f.path)).toThrow(/absolute/u);
    for (const program of ["{worktree}/check", "{briefFile}", "/{worktree}/check", "/opt/{session}/check"]) {
      f.write({ "codex-builder": { ...codex, trustCheck: [program] } });
      expect(() => loadLaunchPolicy(f.path)).toThrow(/absolute path.*no \{token\}/u);
    }
  });

  it("rejects a configuration it cannot read, with the reason", () => {
    const f = fixture({});
    const bad = (value: unknown) => { writeFileSync(f.path, JSON.stringify(value)); return () => loadLaunchPolicy(f.path); };
    expect(bad({ version: 2, profiles: {} })).toThrow(/version 1/u);
    expect(bad({ version: 1, profiles: {} })).toThrow(/at least one profile/u);
    expect(bad({ version: 1, profiles: { "Bad Name": codex } })).toThrow(/profile name/u);
    expect(bad({ version: 1, profiles: { a: { kind: "", args: [] } } })).toThrow(/kind/u);
    expect(bad({ version: 1, profiles: { a: { kind: "codex", args: [], timeoutMs: 1 } } })).toThrow(/timeoutMs/u);
    expect(bad({ version: 1, profiles: { a: { kind: "codex", args: [], startMarginMs: -1 } } })).toThrow(/startMarginMs/u);
  });
});
