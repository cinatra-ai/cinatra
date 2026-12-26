import { describe, it, expect } from "vitest";
import {
  HOST_PRIMITIVE_OWNER_PACKAGE,
  HOST_PRIMITIVE_RELEASE_VERSION,
  planPrimitiveRegistration,
  primitiveProvenanceStamp,
  readDeclaredOutward,
  readOutwardStatement,
} from "../capability-plan";

// ---------------------------------------------------------------------------
// The three states of `outward` (cinatra#4515): the tool acts outward, it
// states that it does not (`outward: "none"`), or nothing is stated. Only the
// exact text `"none"` is the second state; a value the host cannot read stays
// outward. Neither of the last two carries a declaration, so a reader of
// `declaredOutward` decides both as it did before.
//
// These cases drive the real reader and the real `planPrimitiveRegistration`;
// nothing is replaced. How a declaration itself is read is proven in
// tool-outward-declaration-plan.test.ts.
// ---------------------------------------------------------------------------

const HOST = { packageName: HOST_PRIMITIVE_OWNER_PACKAGE, version: HOST_PRIMITIVE_RELEASE_VERSION };
const NAME = "example_outward_tool";
const SUBJECT_FIELDS = { artifactId: "itemId", representationRevisionId: "revisionId" } as const;

function baseConfig(): Record<string, unknown> {
  return { title: NAME, description: NAME };
}

function plan(config: unknown) {
  return planPrimitiveRegistration({ name: NAME, config, order: 0, host: HOST });
}

/** A copy of `source` whose `key` accessor throws when read. */
function withThrowingAccessor(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...source };
  Object.defineProperty(copy, key, {
    enumerable: true,
    get() {
      throw new Error(`the ${key} accessor throws`);
    },
  });
  return copy;
}

// Every present value the host reads as outward without a subject.
const OUTWARD_WITHOUT_SUBJECT: ReadonlyArray<readonly [string, unknown]> = [
  ["true", true],
  ["false", false],
  ["a string", "yes"],
  ["a number", 1],
  ["a declaration with an undefined subject", { subject: undefined }],
  ["a declaration with a null subject", { subject: null }],
];

// Every present declaration whose subject the host cannot read: a malformed
// subject, never outward without a subject (cinatra#3745).
const OUTWARD_WITH_MALFORMED_SUBJECT: ReadonlyArray<readonly [string, unknown]> = [
  ["an array", []],
  ["a function", () => undefined],
  ["a declaration with a misspelt subject key", { subjects: { artifactId: "itemId", representationRevisionId: "revisionId" } }],
  ["a declaration with a capitalised subject key", { Subject: { artifactId: "itemId", representationRevisionId: "revisionId" } }],
  ["a declaration with another key beside a valid subject", { subject: { artifactId: "itemId", representationRevisionId: "revisionId" }, item: "x" }],
  ["a subject missing one input name", { subject: { artifactId: "itemId" } }],
  ["a subject with an empty input name", { subject: { artifactId: "", representationRevisionId: "revisionId" } }],
  ["a subject with a non-string input name", { subject: { artifactId: 1, representationRevisionId: "revisionId" } }],
  ["a subject that is an array", { subject: ["itemId", "revisionId"] }],
  ["a declaration that is not a plain object", Object.assign(new Date(0), { subject: { ...SUBJECT_FIELDS } })],
  ["a subject that is not a plain object", { subject: Object.assign(new Date(0), { ...SUBJECT_FIELDS }) }],
];

// Configs whose `outward` accessor, `subject` accessor or input-name accessor throws.
const THROWING_ACCESSORS: ReadonlyArray<readonly [string, () => Record<string, unknown>]> = [
  ["outward", () => withThrowingAccessor(baseConfig(), "outward")],
  ["subject", () => ({ ...baseConfig(), outward: withThrowingAccessor({}, "subject") })],
  [
    "an input name",
    () => ({
      ...baseConfig(),
      outward: { subject: withThrowingAccessor({ representationRevisionId: "revisionId" }, "artifactId") },
    }),
  ],
];

describe("the plan tells apart acts outward, does not act outward and nothing stated (cinatra#4515)", () => {
  it("plans `none` as the statement that the tool does not act outward, with no declaration", () => {
    const planned = plan({ ...baseConfig(), outward: "none" });
    expect(planned.outwardStatement).toBe("none");
    expect(planned.declaredOutward).toBeNull();
    expect(readOutwardStatement({ outward: "none" })).toEqual({ statement: "none", declaration: null });
    expect(readDeclaredOutward({ outward: "none" })).toBeNull();
  });

  it("plans a missing, undefined or null value as nothing stated, never as the statement", () => {
    for (const config of [baseConfig(), { ...baseConfig(), outward: undefined }, { ...baseConfig(), outward: null }]) {
      expect(plan(config).outwardStatement).toBe("unstated");
      expect(plan(config).declaredOutward).toBeNull();
    }
    for (const config of [undefined, null, "none", 1]) {
      expect(readOutwardStatement(config)).toEqual({ statement: "unstated", declaration: null });
    }
  });

  it.each([
    ["an empty declaration", {}],
    ["a declaration with a subject", { subject: { ...SUBJECT_FIELDS } }],
    ...OUTWARD_WITHOUT_SUBJECT,
    ...OUTWARD_WITH_MALFORMED_SUBJECT,
    ["none in capitals", "NONE"],
    ["none with a space", "none "],
    ["an empty text", ""],
    ["zero", 0],
    ["a text object of none", new String("none")],
    ["a list that holds none", ["none"]],
    ["an object that says none", { none: true }],
  ] as ReadonlyArray<readonly [string, unknown]>)("plans %s as acting outward", (_label, value) => {
    const planned = plan({ ...baseConfig(), outward: value });
    expect(planned.outwardStatement).toBe("acts-outward");
    expect(planned.declaredOutward).not.toBeNull();
  });

  it.each(THROWING_ACCESSORS)("plans a throwing accessor on %s as acting outward", (_label, makeConfig) => {
    expect(plan(makeConfig()).outwardStatement).toBe("acts-outward");
  });

  it("takes the statement and the declaration from one reading of the field", () => {
    const answers: unknown[] = ["none", {}];
    let reads = 0;
    const config = Object.defineProperty(baseConfig(), "outward", {
      enumerable: true,
      get: () => answers[reads++],
    });
    const planned = plan(config);
    expect(reads).toBe(1);
    expect(planned.outwardStatement).toBe("none");
    expect(planned.declaredOutward).toBeNull();
  });

  it("carries the statement on the entry of a registration whose identity cannot be used", () => {
    const malformed = primitiveProvenanceStamp({ ownerPackage: "", resolvedVersion: "1.0.0" });
    const claimed = primitiveProvenanceStamp({ ownerPackage: HOST_PRIMITIVE_OWNER_PACKAGE, resolvedVersion: "1.0.0" });
    for (const stamp of [malformed, claimed]) {
      expect(plan({ ...baseConfig(), ...stamp, outward: "none" }).outwardStatement).toBe("none");
      expect(plan({ ...baseConfig(), ...stamp, outward: {} }).outwardStatement).toBe("acts-outward");
      expect(plan({ ...baseConfig(), ...stamp }).outwardStatement).toBe("unstated");
    }
  });
});
