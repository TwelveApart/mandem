/** @fileoverview The consumer's launch configuration: kind, arguments, worktree and brief rules, and an optional trust check. */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadLaunchPolicy } from "../infrastructure/launch-config";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(config: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "mandem-launch-config-"));
  dirs.push(root);
  const worktree = join(root, "work");
  mkdirSync(worktree);
  const briefFile = join(worktree, "brief.md");
  writeFileSync(briefFile, "Do the work.\n");
  const path = join(root, "launch.json");
  writeFileSync(path, JSON.stringify({ version: 1, kind: "codex", args: ["--cd", "{worktree}", "-c", "model_instructions_file={briefFile}", "{session}"], ...config }));
  const request = { session: "builder-a", pane: "w4:p1", worktree, briefFile, role: "engineer" };
  return { root, path, worktree, briefFile, request };
}

describe("launch configuration", () => {
  it("fills the arguments from the request and passes the brief only as a file", async () => {
    const f = fixture({});
    const spec = await loadLaunchPolicy(f.path).prepare(f.request);
    expect(spec).toEqual({ kind: "codex", args: ["--cd", f.worktree, "-c", `model_instructions_file=${f.briefFile}`, "builder-a"], timeoutMs: 60_000 });
  });

  it("refuses a worktree or brief that is relative, missing, or empty", async () => {
    const f = fixture({});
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
    writeFileSync(f.path, JSON.stringify({ version: 1, kind: "claude", args: [], trustCheck: [script, "{worktree}"] }));
    const policy = loadLaunchPolicy(f.path);
    await expect(policy.prepare(f.request)).resolves.toMatchObject({ kind: "claude" });
    writeFileSync(script, `#!/bin/sh\necho "folder is not trusted" >&2\nexit 3\n`);
    await expect(policy.prepare(f.request)).rejects.toThrow(/trust check failed.*not trusted/su);
  });

  it("rejects a configuration it cannot read, with the reason", () => {
    const f = fixture({});
    writeFileSync(f.path, JSON.stringify({ version: 2, kind: "codex", args: [] }));
    expect(() => loadLaunchPolicy(f.path)).toThrow(/version 1/u);
    writeFileSync(f.path, JSON.stringify({ version: 1, kind: "", args: [] }));
    expect(() => loadLaunchPolicy(f.path)).toThrow(/kind/u);
    writeFileSync(f.path, JSON.stringify({ version: 1, kind: "codex", args: ["{unknown}"] }));
    expect(() => loadLaunchPolicy(f.path)).toThrow(/\{unknown\}/u);
    writeFileSync(f.path, JSON.stringify({ version: 1, kind: "codex", args: [], timeoutMs: 1 }));
    expect(() => loadLaunchPolicy(f.path)).toThrow(/timeoutMs/u);
  });
});
