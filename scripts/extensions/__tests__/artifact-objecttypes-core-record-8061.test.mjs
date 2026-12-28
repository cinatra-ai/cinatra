// The core record a type declares (cinatra#8061), as the manifest schema, the
// conformance check and the generator judge it. Both sides must agree.

import { describe, it, expect } from "vitest";

import { validateArtifactObjectTypeClaims } from "../artifact-objecttypes-claims.mjs";
import * as rules from "../../../packages/extensions/check/src/conformance-rules.mjs";
import * as canonical from "../../../packages/objects/src/claims.ts";

const PACK = "@fixture-scope/notice-artifact";
const NOTICE = `${PACK}:notice`;
const claim = (coreRecord, type = NOTICE) => ({ type, claim: "dedicated", coreRecord, schema: { type: "object" } });
const cin = (entry) => ({ kind: "artifact", artifact: { objectTypes: [entry] } });
const refusal = (value) => `coreRecord names ${JSON.stringify(value)}, which is no record kind of this Cinatra version (known: dashboard)`;

describe("the core record declaration", () => {
  it("has the same kinds on both sides", () => {
    // red-first-expect: expected undefined to deeply equal [ 'dashboard' ]
    expect(canonical.CORE_RECORD_KINDS).toEqual(["dashboard"]);
    expect(rules.CORE_RECORD_KINDS).toEqual(canonical.CORE_RECORD_KINDS);
  });

  it("is admitted for a kind core has, on a type the package owns", () => {
    // red-first-expect: objectTypes entry has unknown key 'coreRecord'
    const errors = validateArtifactObjectTypeClaims(PACK, cin(claim("dashboard")));
    expect(errors, errors.join("\n")).toEqual([]);
    expect(canonical.parseArtifactObjectTypeClaims([claim("dashboard")])).toMatchObject({ ok: true, claims: [{ coreRecord: "dashboard" }] });
  });

  it.each(["ledger", "Dashboard", "", "constructor"])("refuses the unknown kind %j by name on both sides", (kind) => {
    // red-first-expect: Unrecognized key: "coreRecord"
    const parsed = canonical.parseArtifactObjectTypeClaims([claim(kind)]);
    expect(parsed, parsed.errors?.join("\n")).toEqual({ ok: false, errors: [`0.coreRecord: ${refusal(kind)}`] });
    expect(validateArtifactObjectTypeClaims(PACK, cin(claim(kind)))).toEqual([`${PACK}: objectTypes claim '${NOTICE}': ${refusal(kind)}`]);
  });

  it.each([[["dashboard"]], [null], [1], [{ kind: "dashboard" }]])("refuses %j, which is no string, on both sides", (value) => {
    expect(validateArtifactObjectTypeClaims(PACK, cin(claim(value))).join("\n")).toContain(refusal(value));
    expect(canonical.parseArtifactObjectTypeClaims([claim(value)]).ok).toBe(false);
  });

  it("is refused on a type another package owns", () => {
    const type = "@fixture-scope/other-artifact:note";
    expect(validateArtifactObjectTypeClaims(PACK, cin(claim("dashboard", type)))).toEqual([
      `${PACK}: objectTypes claim '${type}': coreRecord may only be declared on a type this package owns`,
    ]);
  });
});
