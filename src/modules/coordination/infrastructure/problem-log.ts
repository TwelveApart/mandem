/** @fileoverview Logs each Herdr problem when it appears or returns, not on every listing, and tracks the current ones. */

/** What one listing found unreadable. `agents` is absent when the listing did not read agents, so it cannot say they are fine. */
export interface ProblemReport {
  readonly panes: readonly string[];
  readonly agents?: readonly string[];
}

export function createProblemLog(write: (line: string) => void) {
  let panes = new Set<string>();
  let agents = new Set<string>();
  function absorb(known: Set<string>, seen: readonly string[]): Set<string> {
    for (const problem of seen) if (!known.has(problem)) write(problem);
    return new Set(seen);
  }
  return {
    report(report: ProblemReport): void {
      panes = absorb(panes, report.panes);
      if (report.agents) agents = absorb(agents, report.agents);
    },
    /** The problems the latest listings still see. */
    current(): string[] {
      return [...panes, ...agents];
    },
  };
}
