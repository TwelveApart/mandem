/** @fileoverview Focused behavior tests for canonical JSON v1. */
import { describe, expect, it } from "vitest";
import {
  canonicalFixtureOraclesV1,
  digestFixtureOraclesV1,
  structuralFailureOraclesV1,
} from "../../../../docs/plans/contracts/u2a1-runtime-protocol-contract";
import { canonicalDigestV1, parseCanonicalJsonV1, serializeCanonicalJsonV1 } from "./canonical-json-v1";

describe("canonical JSON v1", () => {
  it.each([
    "null", "boolean", "zero", "max-safe-integer", "nfc-unicode", "control-escapes", "nested-key-order",
    "depth-limit-accepted", "collection-limit-accepted", "string-limit-accepted", "byte-limit-accepted",
  ] as const)("parses and serializes canonical fixture %s", (id) => {
    const fixture = canonicalFixtureOraclesV1[id];
    const parsed = parseCanonicalJsonV1(fixture.bytes);
    expect(parsed).toMatchObject({ ok: true, value: { json: fixture.value } });
    if (!parsed.ok) return;
    expect(parsed.value.canonical_bytes).toEqual(fixture.bytes);
    expect(serializeCanonicalJsonV1(parsed.value.json)).toEqual({ ok: true, value: fixture.bytes });
  });

  it.each([
    "duplicate-key", "noncanonical-key-order", "leading-zero", "negative-number", "fraction", "exponent",
    "unsafe-integer", "invalid-utf8", "bom", "missing-final-lf", "extra-final-lf", "non-nfc",
    "lone-surrogate", "depth-limit-rejected", "collection-limit-rejected", "string-limit-rejected", "byte-limit-rejected",
  ] as const)("rejects canonical fixture %s with its literal oracle", (id) => {
    const fixture = canonicalFixtureOraclesV1[id];
    expect(parseCanonicalJsonV1(fixture.bytes)).toEqual({ ok: false, error: { code: fixture.code, path: fixture.path, detail: fixture.detail } });
  });

  it("uses the fixed digest framing for every digest oracle", () => {
    for (const fixture of digestFixtureOraclesV1) {
      const parsed = parseCanonicalJsonV1(fixture.bytes);
      expect(parsed).toMatchObject({ ok: true, value: { digest: fixture.digest } });
      expect(canonicalDigestV1(fixture.domain, parsed.ok ? parsed.value.json : null)).toEqual({ ok: true, value: fixture.digest });
    }
  });

  it("rejects unsupported serializer object-model values with literal errors", () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    const cases: Record<string, unknown> = {
      undefined: undefined,
      function: () => undefined,
      symbol: Symbol("x"),
      bigint: 1n,
      "cyclic-object": cyclic,
      "sparse-array": Array(1),
      "symbol-key": { [Symbol("x")]: 1 },
      "non-plain-object": new Date(0),
      "output-too-large": "a".repeat(1_048_574),
    };
    for (const fixture of structuralFailureOraclesV1.serializer) {
      expect(serializeCanonicalJsonV1(cases[fixture.id])).toEqual({ ok: false, error: { code: fixture.code, path: fixture.path, detail: fixture.detail } });
    }
  });

  it("does not invoke accessors while serializing", () => {
    const value = Object.create(null) as { readonly visible: number; readonly hidden: number };
    Object.defineProperty(value, "visible", { enumerable: true, value: 1 });
    Object.defineProperty(value, "hidden", { enumerable: true, get: () => { throw new Error("getter invoked"); } });
    expect(serializeCanonicalJsonV1(value)).toEqual({ ok: false, error: { code: "invalid-json", path: "/hidden", detail: "unsupported JavaScript value" } });
  });
});
