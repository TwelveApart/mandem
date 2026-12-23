/** @fileoverview Herdr problems are logged when they appear or change, and again after they clear, never on every listing. */
import { describe, expect, it } from "vitest";
import { createProblemLog } from "../infrastructure/problem-log";

function setup() {
  const lines: string[] = [];
  return { lines, log: createProblemLog((line) => lines.push(line)) };
}

describe("problem log", () => {
  it("logs a problem once however many listings see it", () => {
    const { lines, log } = setup();
    for (let round = 0; round < 3; round++) log.report({ panes: ["bad pane"], agents: ["bad agent"] });
    expect(lines).toEqual(["bad pane", "bad agent"]);
  });

  it("does not log again when a pane-only listing and a full listing alternate", () => {
    const { lines, log } = setup();
    for (let round = 0; round < 5; round++) { log.report({ panes: ["bad pane"] }); log.report({ panes: ["bad pane"], agents: ["bad agent"] }); }
    expect(lines).toEqual(["bad pane", "bad agent"]);
  });

  it("logs a problem again when it cleared and returned, and a changed problem as new", () => {
    const { lines, log } = setup();
    log.report({ panes: ["bad pane"], agents: [] });
    log.report({ panes: [], agents: [] });
    log.report({ panes: ["bad pane"], agents: [] });
    log.report({ panes: ["bad pane 2"] });
    expect(lines).toEqual(["bad pane", "bad pane", "bad pane 2"]);
  });

  it("a pane-only listing cannot clear an agent problem", () => {
    const { lines, log } = setup();
    log.report({ panes: [], agents: ["bad agent"] });
    log.report({ panes: [] });
    log.report({ panes: [], agents: ["bad agent"] });
    expect(lines).toEqual(["bad agent"]);
  });

  it("reports the current problems, newest listing first, for health", () => {
    const { log } = setup();
    expect(log.current()).toEqual([]);
    log.report({ panes: ["p"], agents: ["a"] });
    expect(log.current()).toEqual(["p", "a"]);
    log.report({ panes: [], agents: [] });
    expect(log.current()).toEqual([]);
  });
});
