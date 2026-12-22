/** @fileoverview Focused behavior tests for runtime protocol scalar primitives v1. */
import { describe, expect, it } from "vitest";
import { scalarFixtureOraclesV1 } from "../../../../docs/plans/contracts/u2a1-runtime-protocol-contract";
import {
  parseBranchNameV1,
  parseExternalArtifactIdV1,
  parseGitShaV1,
  parseNonnegativeSafeIntegerV1,
  parsePositiveSafeIntegerV1,
  parseProtocolTokenV1,
  parseRepoPathV1,
  parseRepositorySlugV1,
  parseSha256V1,
  parseUtcTimestampV1,
  parseUuidV1,
} from "./protocol-primitives-v1";

const parsers = {
  uuid: parseUuidV1,
  sha256: parseSha256V1,
  "git-sha": parseGitShaV1,
  timestamp: parseUtcTimestampV1,
  "repo-path": parseRepoPathV1,
  "repository-slug": parseRepositorySlugV1,
  branch: parseBranchNameV1,
  token: parseProtocolTokenV1,
  "external-id": parseExternalArtifactIdV1,
  "safe-integer": parseNonnegativeSafeIntegerV1,
  "positive-integer": parsePositiveSafeIntegerV1,
} as const;

const fixtureParser = (id: string): (value: unknown, path?: string) => unknown => {
  if (id.startsWith("uuid-")) return parsers.uuid;
  if (id.startsWith("sha256-")) return parsers.sha256;
  if (id.startsWith("git-sha-")) return parsers["git-sha"];
  if (id.startsWith("timestamp-")) return parsers.timestamp;
  if (id.startsWith("repo-path-")) return parsers["repo-path"];
  if (id.startsWith("repository-slug-")) return parsers["repository-slug"];
  if (id.startsWith("branch-")) return parsers.branch;
  if (id.startsWith("token-")) return parsers.token;
  if (id.startsWith("external-id-")) return parsers["external-id"];
  return id.startsWith("positive-") ? parsers["positive-integer"] : parsers["safe-integer"];
};

describe("protocol primitives v1", () => {
  it.each(Object.entries(scalarFixtureOraclesV1))("matches scalar oracle %s", (id, fixture) => {
    const result = fixtureParser(id)(fixture.input, fixture.path);
    if ("value" in fixture) expect(result).toEqual({ ok: true, value: fixture.input });
    else expect(result).toEqual({ ok: false, error: { code: fixture.code, path: fixture.path, detail: fixture.detail } });
  });

  it("enforces scalar boundaries and does not coerce", () => {
    expect(parseRepoPathV1(["a".repeat(255), "a".repeat(255), "a".repeat(255), "a".repeat(251)].join("/"))).toMatchObject({ ok: true });
    expect(parseRepoPathV1(["a".repeat(255), "a".repeat(255), "a".repeat(255), "a".repeat(252)].join("/"))).toEqual({ ok: false, error: { code: "invalid-scalar", path: "", detail: "repository path must be 1 through 1024 UTF-8 bytes" } });
    expect(parseRepositorySlugV1("a/a")).toMatchObject({ ok: true });
    expect(parseBranchNameV1("a".repeat(255))).toMatchObject({ ok: true });
    expect(parseProtocolTokenV1("a".repeat(64))).toMatchObject({ ok: true });
    expect(parseExternalArtifactIdV1("x".repeat(256))).toMatchObject({ ok: true });
    expect(parseNonnegativeSafeIntegerV1(-0)).toEqual({ ok: false, error: { code: "invalid-scalar", path: "", detail: "expected nonnegative safe integer" } });
    expect(parsePositiveSafeIntegerV1("1")).toEqual({ ok: false, error: { code: "invalid-scalar", path: "", detail: "expected positive safe integer" } });
  });
});
