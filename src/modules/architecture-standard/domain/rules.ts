/** @fileoverview Mandem owns its stable rule catalog and architecture policy. */
import { evaluateArchitecture as checkArchitecture } from "@twelveapart/arch-check";
import type { ArchitecturePolicy } from "@twelveapart/arch-check";
import { authoredSourcePolicyV1 } from "./repository-policy";
import type { AnalysisResult, ArchitectureRule, RepositoryFile } from "./types";

const ruleDescriptions = {
  "ARCH-MODULE-NAME": "module names are lowercase kebab-case", "ARCH-MODULE-DOMAIN": "modules contain domain", "ARCH-MODULE-APPLICATION": "modules contain application", "ARCH-MODULE-INFRASTRUCTURE": "modules contain infrastructure", "ARCH-MODULE-API": "modules contain api", "ARCH-MODULE-README": "modules contain README.md", "ARCH-MODULE-ROOT-BARREL": "modules contain index.ts", "ARCH-DOMAIN-TYPES": "modules contain domain/types.ts", "ARCH-API-COMPOSITION": "modules contain api/composition.ts", "ARCH-MODULE-TESTS": "modules contain tests", "ARCH-MODULE-TEST-FAKES": "modules contain tests/fakes", "ARCH-DOMAIN-DEPENDENCY": "domain imports no outer layer", "ARCH-APPLICATION-DEPENDENCY": "application imports only domain or application", "ARCH-CROSS-MODULE-DEEP-IMPORT": "modules use other module barrels", "ARCH-INFRASTRUCTURE-ROOT-EXPORT": "root barrels do not export infrastructure", "ARCH-IO-PLACEMENT": "IO is limited to infrastructure and composition", "ARCH-FILEOVERVIEW": "TypeScript begins with @fileoverview", "ARCH-NO-EXPLICIT-ANY": "explicit any is forbidden", "ARCH-UNSCOPED-TYPESCRIPT": "TypeScript path is not covered by authored-source policy", "ARCH-DOMAIN-ENTITY-PLACEMENT": "domain entities belong in types.ts", "ARCH-COMPONENT-SIZE": "components are at most 150 physical lines", "ARCH-HOOK-SIZE": "hooks are at most 200 physical lines", "ARCH-COMPONENT-STATE": "components have fewer than five direct useState calls", "DOC-LOCAL-README": "documentation directories contain README.md", "DOC-LOCAL-INDEX": "README.md links local maintained documents", "DOC-PARENT-INDEX": "parent README.md links child documentation directories", "DOC-BROKEN-LOCAL-LINK": "README.md local links resolve inside the repository", "DOC-UNSCOPED-DOCUMENT": "maintained documents are covered by documentation policy"
} as const;
export const repositoryRules: readonly ArchitectureRule[] = Object.entries(ruleDescriptions).map(([id, description]) => ({ id, severity: "error", description }));
export const architectureRules: readonly ArchitectureRule[] = repositoryRules.filter(({ id }) => id.startsWith("ARCH-"));
export const documentationRules: readonly ArchitectureRule[] = repositoryRules.filter(({ id }) => id.startsWith("DOC-"));

export const architecturePolicyV1: ArchitecturePolicy = {
  source: authoredSourcePolicyV1,
  moduleRoot: "src/modules",
  moduleNamePattern: "^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$",
  requiredDirectories: { domain: "ARCH-MODULE-DOMAIN", application: "ARCH-MODULE-APPLICATION", infrastructure: "ARCH-MODULE-INFRASTRUCTURE", api: "ARCH-MODULE-API", tests: "ARCH-MODULE-TESTS", "tests/fakes": "ARCH-MODULE-TEST-FAKES" },
  requiredFiles: { "README.md": "ARCH-MODULE-README", "index.ts": "ARCH-MODULE-ROOT-BARREL", "domain/types.ts": "ARCH-DOMAIN-TYPES", "api/composition.ts": "ARCH-API-COMPOSITION" },
  aliases: { "@/": "src/" },
  productionRoots: ["src/"],
  testSegments: ["tests"],
  ioPackages: ["fs", "fs/promises", "child_process", "net", "http", "https", "tls", "dgram", "process", "sqlite", "prisma", "axios", "@octokit/rest", "fetch"],
  ioPackagePrefixes: ["fs/"],
  ioGlobals: ["Bun.file", "Bun.write", "Bun.spawn", "Bun.serve", "Bun.connect", "process.cwd", "process.exit", "process.env", "process.stdin", "process.stdout.write"],
  ioFunctions: ["fetch"],
  ioAllowedPaths: ["src/cli/main.ts", "src/server/main.ts"],
  applicationPackages: [],
  moduleDependencies: null,
  componentMaxLines: 150,
  hookMaxLines: 200,
  componentStateLimit: 5,
  messages: ruleDescriptions,
};
export function evaluateArchitecture(files: readonly RepositoryFile[]): AnalysisResult { return checkArchitecture(files, architecturePolicyV1); }
