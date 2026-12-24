/** @fileoverview Reads a typed review report strictly and derives the verdict from its findings. */
import { IndependentReviewError } from "./independent-review-error";

export type ReviewVerdict = "clean" | "changes-required";
export type Severity = "blocker" | "major" | "minor";
export type Evidence = "proved" | "inferred";

export interface ReviewFinding {
  readonly number: number;
  readonly summary: string;
  readonly severity: Severity;
  readonly evidence: Evidence;
  readonly counts: boolean;
  readonly countsReason: string | undefined;
  readonly location: string;
  readonly consequence: string;
  readonly fix: string;
}

export interface ReviewReport {
  readonly verdict: ReviewVerdict;
  /** The full commit the review covers, or `none` for a document that is not in git. */
  readonly reviewed: string;
  readonly review: "first" | "repeat";
  readonly findings: readonly ReviewFinding[];
}

const verdicts = ["clean", "changes-required"] as const;
const reviewKinds = ["first", "repeat"] as const;
const severities = ["blocker", "major", "minor"] as const;
const evidences = ["proved", "inferred"] as const;
const yesNo = ["yes", "no"] as const;
const findingLabels = ["Severity", "Evidence", "Counts", "Counts reason", "Location", "Consequence", "Fix"] as const;
type FindingLabel = (typeof findingLabels)[number];
const textLabels: readonly FindingLabel[] = ["Counts reason", "Location", "Consequence", "Fix"];
const commitPattern = /^[0-9a-f]{40}$/u;
/**
 * A finding label, however it is dressed: behind indentation, a list number, a bullet, a quote or a heading marker, and
 * in bold, italics or code. Free text may not contain one, and neither may a continued value, so a finding that was
 * written in a slightly different form is refused and never dropped without a word.
 */
const labelPattern = new RegExp(`^[\\s>*+\\-_#\`]*(?:\\d+[.)]\\s*)?[*_\`]*(${findingLabels.join("|")})[*_\`]*:`, "iu");

function refuse(line: number, message: string): never {
  throw new IndependentReviewError(`the review report is not in the required form (line ${line}): ${message}`);
}

function choice<T extends string>(allowed: readonly T[], value: string): T | undefined {
  return allowed.find((candidate) => candidate === value);
}

function words(allowed: readonly string[]): string {
  return allowed.length === 2 ? allowed.join(" or ") : `${allowed.slice(0, -1).join(", ")} or ${allowed.at(-1)}`;
}

/** Reads `Label: value` on one line, where the value is one of a closed list or free text. */
function headerValue(lines: readonly string[], index: number, label: string, allowed: readonly string[] | undefined): string {
  const line = lines[index] ?? "";
  const prefix = `${label}: `;
  if (!line.startsWith(prefix)) refuse(index + 1, `write "${prefix}${allowed ? words(allowed) : "…"}" here, as the report's ${["first", "second", "third"][index]} line. Found "${line.slice(0, 60)}".`);
  const value = line.slice(prefix.length);
  if (allowed && !allowed.includes(value)) refuse(index + 1, `${label} must be exactly ${words(allowed)}, with nothing after it. Found "${value}".`);
  return value;
}

interface FindingDraft {
  readonly number: number;
  summary: string;
  readonly values: Map<FindingLabel, string>;
}

function finish(draft: FindingDraft, line: number): ReviewFinding {
  const where = `finding ${draft.number}`;
  for (const label of findingLabels) {
    if (label === "Counts reason") continue;
    if (!draft.values.has(label)) refuse(line, `${where} has no ${label}. Add the line "   ${label}: …".`);
  }
  const value = (label: FindingLabel): string => draft.values.get(label) ?? "";
  for (const label of ["Location", "Consequence", "Fix"] as const) {
    if (value(label).trim() === "") refuse(line, `${where} has an empty ${label}.`);
  }
  const counts = value("Counts") === "yes";
  const reason = draft.values.get("Counts reason");
  if (counts && reason !== undefined) refuse(line, `${where} has a Counts reason, which is written only when Counts is no.`);
  if (!counts && (reason === undefined || reason.trim() === "")) refuse(line, `${where} has Counts: no, so it needs a "Counts reason" line.`);
  return {
    number: draft.number,
    summary: draft.summary,
    severity: choice(severities, value("Severity")) ?? "minor",
    evidence: choice(evidences, value("Evidence")) ?? "inferred",
    counts,
    countsReason: reason,
    location: value("Location"),
    consequence: value("Consequence"),
    fix: value("Fix"),
  };
}

/**
 * Reads the report form of the shared review skill: three header lines, a blank line, then `No findings.` or
 * numbered findings. Anything after the last finding is free text and is not read, except that a finding label there
 * is refused, so a finding that was written badly cannot be dropped without a word.
 */
export function parseReviewReport(text: string): ReviewReport {
  const lines = text.replace(/^\uFEFF/u, "").split(/\r?\n/u).map((line) => line.trimEnd());
  const verdict = headerValue(lines, 0, "Verdict", verdicts);
  const reviewed = headerValue(lines, 1, "Reviewed", undefined);
  if (reviewed !== "none" && !commitPattern.test(reviewed)) refuse(2, `Reviewed must be a full 40-character lowercase commit, or none. Found "${reviewed}".`);
  const review = headerValue(lines, 2, "Review", reviewKinds);
  if ((lines[3] ?? "x") !== "") refuse(4, "leave a blank line after the three header lines.");
  let index = 4;
  while (index < lines.length && lines[index] === "") index += 1;
  const findings: ReviewFinding[] = [];
  if (lines[index] === "No findings.") {
    index += 1;
  } else {
    if (!/^\d+\. /u.test(lines[index] ?? "")) refuse(index + 1, 'after the header, write "No findings." or the first finding as "1. <what fails>".');
    let draft: FindingDraft | undefined;
    let last: FindingLabel | undefined;
    for (; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (line === "") continue;
      const start = /^(\d+)\. (.*\S.*)$/u.exec(line);
      if (start) {
        if (draft) findings.push(finish(draft, index));
        const number = Number(start[1]);
        if (number !== findings.length + 1) refuse(index + 1, `finding ${number} comes where finding ${findings.length + 1} is expected. Number the findings 1, 2, 3 in order, and do not start free text with a number.`);
        draft = { number, summary: (start[2] ?? "").trim(), values: new Map() };
        last = undefined;
        continue;
      }
      if (!draft) break;
      if (/^\t/u.test(line)) refuse(index + 1, "indent with spaces, not tabs.");
      const labelled = /^ {3}(\S[^:]*):(?: (.*))?$/u.exec(line);
      if (labelled && !line.startsWith("    ")) {
        const name = labelled[1] ?? "";
        const label = choice(findingLabels, name);
        if (!label) refuse(index + 1, `finding ${draft.number} has an unknown label ${name}. The labels are ${findingLabels.join(", ")}.`);
        if (draft.values.has(label)) refuse(index + 1, `finding ${draft.number} has the label ${label} twice.`);
        const value = (labelled[2] ?? "").trim();
        const allowed = label === "Severity" ? severities : label === "Evidence" ? evidences : label === "Counts" ? yesNo : undefined;
        if (allowed && !allowed.some((candidate) => candidate === value)) refuse(index + 1, `${label} must be exactly ${words(allowed)}, with nothing after it. Found "${value}".`);
        draft.values.set(label, value);
        last = label;
        continue;
      }
      if (/^ {4,}\S/u.test(line)) {
        const dressed = labelPattern.exec(line);
        if (dressed && last === undefined) refuse(index + 1, `"${dressed[1]}:" looks like a label of finding ${draft.number}, but a label is indented by exactly three spaces. Indent it so, or leave it out of the summary.`);
        if (dressed && last !== undefined) refuse(index + 1, `"${dressed[1]}:" is a finding label inside the value of ${last}, so the finding it belongs to would be absorbed into finding ${draft.number}. Write each finding as its own numbered block, or leave the label out of the value.`);
        if (last === undefined) {
          draft.summary = `${draft.summary} ${line.trim()}`;
          continue;
        }
        if (textLabels.includes(last)) {
          draft.values.set(last, `${draft.values.get(last) ?? ""} ${line.trim()}`.trim());
          continue;
        }
      }
      if (/^ /u.test(line)) refuse(index + 1, `finding ${draft.number}: indent each label by exactly three spaces, and continue a long value on lines indented four or more spaces.`);
      break;
    }
    if (draft) findings.push(finish(draft, index));
  }
  for (let rest = index; rest < lines.length; rest += 1) {
    const found = labelPattern.exec(lines[rest] ?? "");
    if (found) refuse(rest + 1, `"${found[1]}:" is a finding label, but it is outside a finding, so the finding it belongs to would be dropped. Write every finding as a numbered block in the required form, or leave the label out of the free text.`);
  }
  return { verdict: choice(verdicts, verdict) ?? "clean", reviewed, review: choice(reviewKinds, review) ?? "first", findings };
}

function blocks(finding: ReviewFinding): boolean {
  return finding.counts && finding.severity !== "minor";
}

/** `changes-required` when a finding that counts is a blocker or a major, otherwise `clean`. */
export function deriveVerdict(findings: readonly ReviewFinding[]): ReviewVerdict {
  return findings.some(blocks) ? "changes-required" : "clean";
}

/** Every finding that does not block: each minor, and each finding that does not count whatever its severity. */
export function findingsNeedingIssues(findings: readonly ReviewFinding[]): readonly ReviewFinding[] {
  return findings.filter((finding) => !blocks(finding));
}

function readCount(findings: readonly ReviewFinding[]): string {
  if (findings.length === 0) return "No findings were read.";
  const numbers = findings.map((finding) => finding.number).join(", ");
  return `${findings.length} ${findings.length === 1 ? "finding was" : "findings were"} read (${numbers}).`;
}

/** Refuses a report whose own `Verdict:` line is not the verdict that its findings give. */
export function assertReportConsistent(report: ReviewReport): void {
  const derived = deriveVerdict(report.findings);
  if (report.verdict === derived) return;
  const forcing = report.findings.find(blocks);
  throw new IndependentReviewError(
    forcing
      ? `the report says Verdict: ${report.verdict}, but finding ${forcing.number} is a ${forcing.severity} that counts, so the verdict is changes-required. Fix the verdict line, or rate the finding again if it is wrong.`
      : `the report says Verdict: ${report.verdict}, but no finding that counts is a blocker or major, so the verdict is clean. ${readCount(report.findings)} Check that none is missing before changing the verdict, and rate a finding again if it is wrong.`,
  );
}
