// The record address a type declares (cinatra#3092), as the generator, the
// conformance check and the install road judge it. The plain-script restatement
// must give the same verdict as the canonical TS parse
// (packages/objects/src/claims.ts `parseClaimRecordAddress`).

import { describe, it, expect } from "vitest";

import { validateArtifactObjectTypeClaims } from "../artifact-objecttypes-claims.mjs";
import * as rules from "../lib/conformance-rules.mjs";
import * as canonical from "../../../packages/objects/src/claims.ts";

const KEYWORD = "x-cinatra-record-address";
const PACK = "@fixture-scope/notice-artifact";
const NOTICE = `${PACK}:notice`;

const schema = (...declaration) => ({
  type: "object",
  properties: { title: { type: "string" } },
  additionalProperties: true,
  ...(declaration.length === 0 ? {} : { [KEYWORD]: declaration[0] }),
});
const cin = (type, s) => ({ kind: "artifact", artifact: { objectTypes: [{ type, claim: "dedicated", schema: s }] } });

const CASES = [
  ["no declaration", schema(), true],
  ["one key", schema("address"), true],
  ["three keys", schema("item.page.address"), true],
  ["four keys", schema("a.b.c.d"), false],
  ["two fields", schema(["page.address", "page.other"]), false],
  ["a map", schema({ "page.address": "address" }), false],
  ["a list index", schema("pages.0.address"), false],
  ["a prototype key", schema("page.constructor"), false],
  ["the prototype accessor", schema("__proto__.address"), false],
  ["an empty key", schema("page..address"), false],
  ["an empty path", schema(""), false],
  ["null", schema(null), false],
];

describe("the record address declaration", () => {
  it("has the same keyword on both sides", () => {
    // red-first-expect: expected undefined to be 'x-cinatra-record-address'
    expect(rules.CLAIM_RECORD_ADDRESS_KEYWORD).toBe(KEYWORD);
    expect(canonical.CLAIM_RECORD_ADDRESS_KEYWORD).toBe(KEYWORD);
  });

  it.each(CASES)("%s: the same verdict on both sides", (_name, s, valid) => {
    // red-first-expect: recordAddressDeclarationProblem is not a function
    const problem = rules.recordAddressDeclarationProblem(s);
    const parsed = canonical.parseClaimRecordAddress(s);
    expect(problem === null).toBe(valid);
    expect(parsed.ok).toBe(valid);
    expect(parsed.ok ? null : parsed.error).toBe(problem);
    const errors = validateArtifactObjectTypeClaims(PACK, cin(NOTICE, s));
    expect(errors.some((error) => error.includes(KEYWORD))).toBe(!valid);
  });

  it("is refused on a type another package owns", () => {
    const errors = validateArtifactObjectTypeClaims(PACK, cin("@fixture-scope/other-artifact:note", schema("page.address")));
    // red-first-expect: expected '' to match /x-cinatra-record-address may only be
    expect(errors.join("\n")).toMatch(/x-cinatra-record-address may only be declared on a type this package owns/);
  });
});
