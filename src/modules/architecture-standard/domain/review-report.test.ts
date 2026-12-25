/** @fileoverview Specifies the strict reading of a typed review report and the verdict that follows from its findings. */
import { describe, expect, it } from "vitest";
import { assertReportConsistent, deriveVerdict, findingsNeedingIssues, parseReviewReport } from "./review-report";

const head = "a".repeat(40);
const header = (verdict = "clean", reviewed = head, review = "first"): string => `Verdict: ${verdict}\nReviewed: ${reviewed}\nReview: ${review}\n\n`;

const finding = (number: number, fields: Record<string, string> = {}): string => {
  const values: Record<string, string> = { Severity: "minor", Evidence: "proved", Counts: "yes", Location: "src/a.ts:10", Consequence: "an empty list throws", Fix: "check for empty first", ...fields };
  const lines = Object.entries(values).filter(([, value]) => value !== "").map(([label, value]) => `   ${label}: ${value}`);
  return `${number}. the empty list case fails\n${lines.join("\n")}\n`;
};

describe("parseReviewReport", () => {
  it("reads a report with no findings", () => {
    expect(parseReviewReport(`${header()}No findings.\n`)).toEqual({ verdict: "clean", reviewed: head, review: "first", findings: [] });
  });

  it("reads findings with every field, a reason when a finding does not count, and the review kind", () => {
    const report = parseReviewReport(`${header("changes-required", head, "repeat")}${finding(1, { Severity: "major" })}\n${finding(2, { Severity: "blocker", Evidence: "inferred", Counts: "no", "Counts reason": "the old save function was already like this" })}`);
    expect(report.verdict).toBe("changes-required");
    expect(report.review).toBe("repeat");
    expect(report.findings).toHaveLength(2);
    expect(report.findings[0]).toEqual({ number: 1, summary: "the empty list case fails", severity: "major", evidence: "proved", counts: true, countsReason: undefined, location: "src/a.ts:10", consequence: "an empty list throws", fix: "check for empty first" });
    expect(report.findings[1]).toMatchObject({ number: 2, severity: "blocker", evidence: "inferred", counts: false, countsReason: "the old save function was already like this" });
  });

  it("accepts Reviewed: none, CRLF line endings, a byte-order mark, trailing spaces and a continued value", () => {
    const text = `\uFEFF${header("clean", "none")}${finding(1)}`.replace("   Consequence: an empty list throws", "   Consequence: an empty list throws   \n       and the file is lost").replaceAll("\n", "\r\n");
    const report = parseReviewReport(text);
    expect(report.reviewed).toBe("none");
    expect(report.findings[0]?.consequence).toBe("an empty list throws and the file is lost");
  });

  it("ignores free text after the last finding, however it is written, so long as it has no finding label", () => {
    const text = `${header()}${finding(1)}\nAutomated staff engineer review.\n\nChecks run:\n- bun run test passed\n- limits: I did not run the installer\nFile before merge: finding 1\n1 more thing I checked.\n`;
    expect(parseReviewReport(text).findings).toHaveLength(1);
    expect(parseReviewReport(`${header()}No findings.\n\nAutomated review. Checks: all passed.\n`).findings).toEqual([]);
  });

  it("refuses a finding label that is outside any finding, so a badly written finding is never dropped silently", () => {
    expect(() => parseReviewReport(`${header()}${finding(1)}\n**2.** a second\nSeverity: major\n`)).toThrow(/line \d+.*Severity.*outside a finding/u);
    expect(() => parseReviewReport(`${header()}No findings.\n\n  Counts: yes\n`)).toThrow(/outside a finding/u);
  });

  it("joins a first sentence that is wrapped onto lines indented four or more spaces, and refuses a label indented by four", () => {
    const wrapped = `${header()}1. the empty list case fails when\n    the list comes from a retry\n   Severity: minor\n   Evidence: proved\n   Counts: yes\n   Location: a.ts:1\n   Consequence: c\n   Fix: f\n`;
    expect(parseReviewReport(wrapped).findings[0]?.summary).toBe("the empty list case fails when the list comes from a retry");
    const misIndented = `${header()}1. fails\n    Severity: minor\n   Evidence: proved\n   Counts: yes\n   Location: a.ts:1\n   Consequence: c\n   Fix: f\n`;
    expect(() => parseReviewReport(misIndented)).toThrow(/line 6.*looks like a label.*exactly three spaces/u);
  });

  it("refuses a finding label after free text, whatever list, quote or bold marker it comes behind (#88 item 2)", () => {
    const after = (text: string): string => `${header("changes-required")}${finding(1, { Severity: "minor" })}\nSome prose after the finding.\n${text}\n`;
    const forms = [
      "2. data loss\n   - Severity: blocker",
      "- **Severity:** blocker",
      "**Severity**: blocker",
      "> Severity: blocker",
      "* Counts: yes",
      "1) Fix: change it",
      "   `Location: a.ts:1`",
      "__Consequence__: data is lost",
      "    severity: blocker",
      "## Counts reason: old",
    ];
    for (const form of forms) expect(() => parseReviewReport(after(form)), form).toThrow(/finding label.*outside a finding/u);
  });

  it("refuses a second finding that is indented into the first one's value, instead of absorbing it", () => {
    const text = `${header("changes-required")}${finding(1)}`.replace("   Fix: check for empty first", "   Fix: check for empty first\n    2. data loss\n       Severity: blocker\n       Counts: yes");
    expect(() => parseReviewReport(text)).toThrow(/line \d+.*finding label.*inside the value of Fix/u);
  });

  it("still accepts free text that merely mentions a label word, and a numbered list after prose", () => {
    const text = `${header()}${finding(1)}\nThe severity of each finding is above. Counts were checked by hand.\n\n1. first check\n2. second check\n- a bullet\n`;
    expect(parseReviewReport(text).findings).toHaveLength(1);
  });

  const malformed: readonly (readonly [string, string, RegExp])[] = [
    ["a missing first line", "Reviewed: x\n", /line 1.*Verdict/u],
    ["a verdict outside the list", header("Clean") + "No findings.\n", /line 1.*clean or changes-required/u],
    ["text after a verdict", header("clean now") + "No findings.\n", /line 1/u],
    ["header lines out of order", `Reviewed: ${head}\nVerdict: clean\nReview: first\n\nNo findings.\n`, /line 1/u],
    ["a short commit", header("clean", "a90f559") + "No findings.\n", /line 2.*40-character/u],
    ["an upper-case commit", header("clean", head.toUpperCase()) + "No findings.\n", /line 2/u],
    ["a review kind outside the list", header("clean", head, "second") + "No findings.\n", /line 3.*first or repeat/u],
    ["no blank line after the header", `Verdict: clean\nReviewed: ${head}\nReview: first\nNo findings.\n`, /line 4.*blank/u],
    ["neither findings nor No findings.", header(), /line \d+.*No findings/u],
    ["an unknown severity", header("changes-required") + finding(1, { Severity: "critical" }), /line \d+.*Severity.*blocker, major or minor/u],
    ["an unknown evidence value", header() + finding(1, { Evidence: "guessed" }), /Evidence.*proved or inferred/u],
    ["a Counts value outside the list", header() + finding(1, { Counts: "maybe" }), /Counts.*yes or no/u],
    ["text after an enumerated value", header() + finding(1, { Severity: "minor (probably)" }), /Severity/u],
    ["a missing label", header() + finding(1, { Fix: "" }), /finding 1.*no Fix/u],
    ["a duplicated label", header() + finding(1).replace("   Fix:", "   Severity: minor\n   Fix:"), /finding 1.*Severity.*twice/u],
    ["an unknown label", header() + finding(1).replace("   Fix:", "   Risk: low\n   Fix:"), /finding 1.*unknown label Risk/u],
    ["a Counts reason on a finding that counts", header() + finding(1, { "Counts reason": "why" }), /finding 1.*Counts reason.*only when Counts is no/u],
    ["no Counts reason on a finding that does not count", header() + finding(1, { Counts: "no" }), /finding 1.*Counts: no.*Counts reason/u],
    ["numbering that does not run 1, 2", header() + finding(1) + finding(3), /finding 3.*finding 2 is expected/u],
    ["numbering that does not start at 1", header() + finding(2), /finding 1 is expected/u],
    ["an empty Location", header() + finding(1, { Location: " " }), /finding 1.*Location/u],
    ["a tab for indentation", header() + finding(1).replace("   Fix", "\tFix"), /indent/u],
    ["findings and No findings.", header() + "No findings.\n" + finding(1), /outside a finding|No findings/u],
  ];
  for (const [name, text, message] of malformed) {
    it(`refuses ${name}, and the message says where`, () => {
      expect(() => parseReviewReport(text)).toThrow(message);
    });
  }
});

describe("the verdict that follows from the findings", () => {
  const report = (body: string, verdict = "clean") => parseReviewReport(header(verdict) + body);
  const only = (fields: Record<string, string>, verdict = "clean") => report(finding(1, fields), verdict);

  it("is changes-required when a finding that counts is a blocker or a major", () => {
    expect(deriveVerdict(only({ Severity: "blocker" }).findings)).toBe("changes-required");
    expect(deriveVerdict(only({ Severity: "major" }).findings)).toBe("changes-required");
  });

  it("is clean for minor findings however many there are, and for a blocker or a major that does not count", () => {
    expect(deriveVerdict(only({ Severity: "minor" }).findings)).toBe("clean");
    expect(deriveVerdict(only({ Severity: "blocker", Counts: "no", "Counts reason": "it was there before" }).findings)).toBe("clean");
    expect(deriveVerdict(only({ Severity: "major", Counts: "no", "Counts reason": "it was there before" }).findings)).toBe("clean");
    expect(deriveVerdict([])).toBe("clean");
  });

  it("lists the findings that need an issue: every minor and every finding that does not count", () => {
    const parsed = report([finding(1, { Severity: "major" }), finding(2), finding(3, { Severity: "blocker", Counts: "no", "Counts reason": "old" }), finding(4, { Severity: "minor", Counts: "no", "Counts reason": "old" })].join("\n"), "changes-required");
    expect(findingsNeedingIssues(parsed.findings).map((entry) => entry.number)).toEqual([2, 3, 4]);
  });

  it("tells how many findings were read when a changes-required verdict has no blocking finding, so a missing one is checked for first", () => {
    const one = only({ Severity: "minor" }, "changes-required");
    expect(() => assertReportConsistent(one)).toThrow(/1 finding was read.*Check that none is missing before changing the verdict/u);
    const two = report([finding(1), finding(2)].join("\n"), "changes-required");
    expect(() => assertReportConsistent(two)).toThrow(/2 findings were read \(1, 2\)/u);
    expect(() => assertReportConsistent(parseReviewReport(`${header("changes-required")}No findings.\n`))).toThrow(/No findings were read/u);
  });

  it("refuses a report whose own verdict disagrees, and names the finding that forces the verdict", () => {
    expect(() => assertReportConsistent(only({ Severity: "major" }, "clean"))).toThrow(/finding 1.*major.*counts.*changes-required/u);
    expect(() => assertReportConsistent(only({ Severity: "minor" }, "changes-required"))).toThrow(/no finding that counts is a blocker or major.*clean/u);
    expect(() => assertReportConsistent(parseReviewReport(`${header("changes-required")}No findings.\n`))).toThrow(/no finding that counts/u);
    expect(() => assertReportConsistent(only({ Severity: "major" }, "changes-required"))).not.toThrow();
    expect(() => assertReportConsistent(only({ Severity: "minor" }, "clean"))).not.toThrow();
  });
});
