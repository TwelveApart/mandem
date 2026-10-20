/** @fileoverview Mandem owns authored-source and documentation policy values. */
import { evaluateDocumentation as checkDocumentation, evaluateAuthoredSources as checkSources, isExcludedAuthoredPath as excluded, isIncludedAuthoredTypeScriptPath as included } from "@twelveapart/arch-check";
import type { AnalysisResult, RepositoryPolicy, RepositorySnapshot } from "./types";
export { hasUsefulFileoverview } from "@twelveapart/arch-check";

export const documentationPolicyV1: RepositoryPolicy = {
  recursiveDocumentationRoots: ["docs"],
  rootIndexEntries: ["AGENTS.md", "CLAUDE.md", "PLANS.md", ".agents/OPERATING.md", ".agents/PLAN_AUTHORING.md", "docs/README.md", "scripts/README.md", ".githooks/README.md", "src/modules/README.md"],
  specialIndexes: {
    ".agents/skills": ["SKILL.md"],
    "scripts": ["README.md"],
    ".githooks": ["README.md"],
    "src/modules": ["README.md"]
  },
  excludedSegments: [".git", ".codex", ".claude", ".github", "node_modules", "dist", "coverage", "generated", "vendor", "vendored"],
  excludedPrefixes: ["tests/fixtures/"],
  authoredSourceIncludes: ["src/", "scripts/", "tests/", "docs/plans/contracts/", "*.config.ts", "*.config.tsx"],
  authoredSourceExcludes: ["tests/fixtures/", "*.d.ts"]
};

export const authoredSourcePolicyV1: RepositoryPolicy = documentationPolicyV1;


export function evaluateDocumentation(snapshot: RepositorySnapshot, policy: RepositoryPolicy = documentationPolicyV1): AnalysisResult { return checkDocumentation(snapshot, policy); }
export function evaluateAuthoredSources(snapshot: RepositorySnapshot, policy: RepositoryPolicy = authoredSourcePolicyV1): AnalysisResult { return checkSources(snapshot, policy); }
export function isExcludedAuthoredPath(path: string, policy: RepositoryPolicy = authoredSourcePolicyV1): boolean { return excluded(path, policy); }
export function isIncludedAuthoredTypeScriptPath(path: string, policy: RepositoryPolicy = authoredSourcePolicyV1): boolean { return included(path, policy); }
