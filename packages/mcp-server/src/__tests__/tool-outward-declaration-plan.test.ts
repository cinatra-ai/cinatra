import { describe, it, expect } from "vitest";
import {
  CapabilityPlanRecorder,
  HOST_PRIMITIVE_OWNER_PACKAGE,
  HOST_PRIMITIVE_RELEASE_VERSION,
  MALFORMED_OUTWARD_SUBJECT,
  planPrimitiveRegistration,
  primitiveProvenanceStamp,
  readDeclaredOutward,
} from "../capability-plan";

// ---------------------------------------------------------------------------
// A tool's outward declaration on its planned entry (cinatra#3745).
//
// A registration may declare, with `outward`, that its tool acts outward on a
// person's behalf, and optionally name the two input fields that carry the
// stored item the call acts on and its revision. The capability plan reads that
// declaration ONCE, with one total reader, and carries it on the planned entry
// of every registration. A declaration can only add a tool to what the host
// holds: a present declaration without a subject (or with a null one) reads as
// outward without a subject, a present subject the host cannot read reads as a
// malformed subject (never as no subject), and the reader never throws.
//
// These cases drive the real reader, the real `planPrimitiveRegistration` and
// the real `CapabilityPlanRecorder`; nothing is replaced.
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

describe("the planned entry carries the outward declaration of its registration", () => {
  it("plans no declaration for a registration that declares nothing", () => {
    expect(plan(baseConfig()).declaredOutward).toBeNull();
    expect(plan({ ...baseConfig(), outward: undefined }).declaredOutward).toBeNull();
    expect(plan({ ...baseConfig(), outward: null }).declaredOutward).toBeNull();
    expect(readDeclaredOutward(undefined)).toBeNull();
    expect(readDeclaredOutward(null)).toBeNull();
    expect(readDeclaredOutward("config")).toBeNull();
    expect(readDeclaredOutward(baseConfig())).toBeNull();
  });

  it("plans an outward declaration without a subject for an empty declaration", () => {
    expect(plan({ ...baseConfig(), outward: {} }).declaredOutward).toEqual({ subject: null });
    expect(readDeclaredOutward({ ...baseConfig(), outward: {} })).toEqual({ subject: null });
  });

  it("plans the two named input fields as a copy the author's object cannot change later", () => {
    const subject: { artifactId: string; representationRevisionId: string } = { ...SUBJECT_FIELDS };
    const config = { ...baseConfig(), outward: { subject } };
    const planned = plan(config);
    expect(planned.declaredOutward).toEqual({ subject: { ...SUBJECT_FIELDS } });
    expect(planned.declaredOutward?.subject).not.toBe(subject);
    subject.artifactId = "otherItemId";
    subject.representationRevisionId = "otherRevisionId";
    expect(planned.declaredOutward).toEqual({ subject: { ...SUBJECT_FIELDS } });
  });

  it.each(OUTWARD_WITHOUT_SUBJECT)("plans %s as an outward declaration without a subject", (_label, value) => {
    expect(plan({ ...baseConfig(), outward: value }).declaredOutward).toEqual({ subject: null });
    expect(readDeclaredOutward({ ...baseConfig(), outward: value })).toEqual({ subject: null });
  });

  it.each(OUTWARD_WITH_MALFORMED_SUBJECT)("plans %s as an outward declaration with a malformed subject", (_label, value) => {
    expect(plan({ ...baseConfig(), outward: value }).declaredOutward).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    expect(readDeclaredOutward({ ...baseConfig(), outward: value })).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
  });

  it.each(THROWING_ACCESSORS)(
    "plans a throwing accessor on %s as an outward declaration with a malformed subject, and the recorder does not throw",
    (_label, makeConfig) => {
      expect(plan(makeConfig()).declaredOutward).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
      expect(() => readDeclaredOutward(makeConfig())).not.toThrow();
      const recorder = new CapabilityPlanRecorder({ host: HOST });
      let recorded: ReturnType<CapabilityPlanRecorder["record"]> | undefined;
      expect(() => {
        recorded = recorder.record(NAME, makeConfig());
      }).not.toThrow();
      expect(recorded?.declaredOutward).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    },
  );

  it("carries the declaration on the entry of a registration whose identity cannot be resolved", () => {
    const stamp = primitiveProvenanceStamp({ ownerPackage: "", resolvedVersion: "1.0.0" });
    const declared = plan({ ...baseConfig(), ...stamp, outward: { subject: { ...SUBJECT_FIELDS } } });
    expect(declared.identityFailure).toBe("provenance_malformed");
    expect(declared.declaredOutward).toEqual({ subject: { ...SUBJECT_FIELDS } });
    const outward = plan({ ...baseConfig(), ...stamp, outward: {} });
    expect(outward.identityFailure).toBe("provenance_malformed");
    expect(outward.declaredOutward).toEqual({ subject: null });
    expect(plan({ ...baseConfig(), ...stamp }).declaredOutward).toBeNull();
  });

  it("carries the declaration on the entry of a registration that names the host as its owner", () => {
    const stamp = primitiveProvenanceStamp({ ownerPackage: HOST_PRIMITIVE_OWNER_PACKAGE, resolvedVersion: "1.0.0" });
    const declared = plan({ ...baseConfig(), ...stamp, outward: {} });
    expect(declared.identityFailure).toBe("host_owner_claimed");
    expect(declared.declaredOutward).toEqual({ subject: null });
    expect(plan({ ...baseConfig(), ...stamp }).declaredOutward).toBeNull();
  });
});

describe("the outward declaration leaves the delegated-chat declaration as it is", () => {
  const cases: ReadonlyArray<readonly [string, (base: Record<string, unknown>) => Record<string, unknown>]> = [
    ["no field", (base) => ({ ...base })],
    ["an undefined field", (base) => ({ ...base, outward: undefined })],
    ["a null field", (base) => ({ ...base, outward: null })],
    ["an empty declaration", (base) => ({ ...base, outward: {} })],
    ["a declaration with a subject", (base) => ({ ...base, outward: { subject: { ...SUBJECT_FIELDS } } })],
    ...OUTWARD_WITHOUT_SUBJECT.map(
      ([label, value]) => [label, (base: Record<string, unknown>) => ({ ...base, outward: value })] as const,
    ),
    ["a throwing accessor on outward", (base) => withThrowingAccessor(base, "outward")],
    ["a throwing accessor on subject", (base) => ({ ...base, outward: withThrowingAccessor({}, "subject") })],
    [
      "a throwing accessor on an input name",
      (base) => ({
        ...base,
        outward: { subject: withThrowingAccessor({ representationRevisionId: "revisionId" }, "artifactId") },
      }),
    ],
  ];

  const bases: ReadonlyArray<Record<string, unknown>> = [
    baseConfig(),
    { ...baseConfig(), delegatedChat: "read" },
    { ...baseConfig(), delegatedChat: "an unknown class" },
  ];

  it.each(cases)("plans the same delegated-chat class and malformed state with %s", (_label, withOutward) => {
    for (const base of bases) {
      const without = plan(base);
      const planned = plan(withOutward(base));
      expect(planned.declaredClass).toEqual(without.declaredClass);
      expect(planned.declarationMalformed).toBe(without.declarationMalformed);
    }
  });
});

// ---------------------------------------------------------------------------
// A tool whose host fills its arguments from the released decision (cinatra#4860).
//
// `outward.bind` names which tool arguments the
// host fills: `fromRow` maps an argument to a publish row the card draws (a
// text row by its input, or one column of a list row), and `revisionText`
// names the argument that receives the pinned revision's text. An optional
// belongsTo names the input for the undrawn reference. Every other
// shape reads as a malformed subject, so the outward run call is refused. A
// key the reader does not know is malformed too: that is what makes a host
// that does not know `bind` (or any later key) refuse instead of ignoring it.
// ---------------------------------------------------------------------------
describe("the outward declaration's bind (cinatra#4860)", () => {
  const BIND = {
    fromRow: { heading: { input: "title" }, target: { input: "people", field: "address", key: "item" } },
    revisionText: "content",
  };

  it("plans bind beside the subject as a copy the author's object cannot change later", () => {
    const bind = structuredClone(BIND);
    const planned = plan({ ...baseConfig(), outward: { subject: { ...SUBJECT_FIELDS }, bind } });
    expect(planned.declaredOutward).toEqual({ subject: { ...SUBJECT_FIELDS }, bind: BIND });
    bind.fromRow.heading.input = "other";
    bind.revisionText = "other";
    expect(planned.declaredOutward).toEqual({ subject: { ...SUBJECT_FIELDS }, bind: BIND });
    // Only fromRow, or only revisionText, is a bind too.
    expect(readDeclaredOutward({ outward: { subject: { ...SUBJECT_FIELDS }, bind: { revisionText: "content" } } }))
      .toEqual({ subject: { ...SUBJECT_FIELDS }, bind: { fromRow: {}, revisionText: "content" } });
    expect(readDeclaredOutward({ outward: { subject: { ...SUBJECT_FIELDS }, bind: { fromRow: BIND.fromRow } } }))
      .toEqual({ subject: { ...SUBJECT_FIELDS }, bind: { fromRow: BIND.fromRow, revisionText: null } });
  });

  // red-first-expect: expected undefined to be 'reference'
  it("plans belongsTo as a frozen copy of the input name", () => {
    const belongsTo = { input: "reference" };
    const bind = readDeclaredOutward({ outward: { subject: SUBJECT_FIELDS, bind: { ...BIND, belongsTo } } })?.bind;
    belongsTo.input = "other";
    expect(bind?.belongsTo?.input).toBe("reference");
    expect(Object.isFrozen(bind)).toBe(true);
    expect(Object.isFrozen(bind?.belongsTo)).toBe(true);
  });

  // red-first-pin: keeps belongsTo available as a row argument without the optional source
  it("keeps belongsTo available as a row argument without the optional source", () => {
    const fromRow = { belongsTo: { input: "title" } };
    const bind = readDeclaredOutward({ outward: { subject: SUBJECT_FIELDS, bind: { fromRow } } })?.bind;
    expect(bind).toEqual({ fromRow, revisionText: null });
    expect(bind).not.toHaveProperty("belongsTo");
  });

  // red-first-pin: rejects a malformed or lone belongsTo source
  it("rejects a malformed or lone belongsTo source", () => {
    for (const belongsTo of ["reference", null, { input: "reference", field: "extra" }, { input: "" },
      { input: 1 }, withThrowingAccessor({}, "input"), Object.defineProperty({}, "input", { value: "reference" })]) {
      expect(readDeclaredOutward({ outward: { subject: SUBJECT_FIELDS, bind: { ...BIND, belongsTo } } }))
        .toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    }
    for (const bind of [{ belongsTo: { input: "reference" } }, withThrowingAccessor({ ...BIND }, "belongsTo")]) {
      expect(readDeclaredOutward({ outward: { subject: SUBJECT_FIELDS, bind } })).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    }
  });

  // red-first-pin: rejects a second use of the fixed belongsTo argument
  it("rejects a second use of the fixed belongsTo argument", () => {
    const bind = { ...BIND, belongsTo: { input: "reference" } };
    for (const outward of [
      { subject: SUBJECT_FIELDS, bind: { ...bind, fromRow: { belongsTo: { input: "title" } } } },
      { subject: SUBJECT_FIELDS, bind: { ...bind, revisionText: "belongsTo" } },
      { subject: { ...SUBJECT_FIELDS, artifactId: "belongsTo" }, bind },
      { subject: { ...SUBJECT_FIELDS, representationRevisionId: "belongsTo" }, bind },
    ]) expect(readDeclaredOutward({ outward })).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
  });

  it("plans a text row and a whole column without a subject", () => {
    const fromRow = { heading: { input: "title" }, targets: { input: "people", field: "address" } };
    const plan = readDeclaredOutward({ outward: { bind: { fromRow } } });
    expect(plan).toEqual({ subject: null, bind: { fromRow, revisionText: null } });
    expect(Object.isFrozen(plan?.bind?.fromRow.targets)).toBe(true);
    for (const bind of [{ fromRow: {} }, { fromRow: BIND.fromRow }, { fromRow, revisionText: "body" },
      { fromRow, belongsTo: { input: "reference" } }]) {
      expect(readDeclaredOutward({ outward: { bind } })).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    }
  });

  it("refuses an item binding without a subject", () => {
    for (const outward of [{ bind: BIND }, { subject: null, bind: BIND }, { subject: undefined, bind: BIND }]) {
      expect(readDeclaredOutward({ outward })).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    }
  });

  // red-first-pin: plans a declaration with a key the reader does not know as a malformed subject
  it("plans a declaration with a key the reader does not know as a malformed subject", () => {
    for (const outward of [
      { subject: { ...SUBJECT_FIELDS }, bind: BIND, later: true },
      { subject: { ...SUBJECT_FIELDS }, bind: { ...BIND, later: "x" } },
      { subject: { ...SUBJECT_FIELDS }, binds: BIND },
    ]) {
      expect(readDeclaredOutward({ outward })).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    }
  });

  // red-first-pin: plans a bound source that is not a drawn row's value or column as a malformed subject
  it("plans a bound source that is not a drawn row's value or column as a malformed subject", () => {
    const bound = (bind: unknown) => readDeclaredOutward({ outward: { subject: { ...SUBJECT_FIELDS }, bind } });
    for (const source of [
      { input: "items", member: "title" },
      { input: "items", kind: "artifacts" },
      { input: "items", field: "address", key: "item", index: 0 },
      { input: "" },
      { input: "people", field: "", key: "item" },
      { field: "address" },
      "title",
      ["title"],
      null,
      Object.assign(new Date(0), { input: "title" }),
    ]) {
      expect(bound({ fromRow: { heading: source } })).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    }
    // An empty bind, an argument that is a subject field, an argument named twice, and a bad revision argument.
    expect(bound({})).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    expect(bound({ fromRow: {} })).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    expect(bound({ fromRow: { itemId: { input: "title" } } })).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    expect(bound({ revisionText: "revisionId" })).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    expect(bound({ fromRow: { content: { input: "title" } }, revisionText: "content" }))
      .toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    expect(bound({ revisionText: "" })).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    expect(bound({ revisionText: 1 })).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    expect(bound({ fromRow: withThrowingAccessor({}, "heading") })).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
  });

  // A list row's column is taken from the record at the item's position only when that record's `key` field holds the
  // item's artifact id: a list source names its key, so pairing by position alone can never be declared.
  it("refuses an item binding whose list source has no key", () => {
    const bound = (bind: unknown) => readDeclaredOutward({ outward: { subject: { ...SUBJECT_FIELDS }, bind } });
    expect(bound({ fromRow: { target: { input: "people", field: "address" } } })).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    expect(bound({ fromRow: { heading: { input: "title" }, target: { input: "people", field: "address" } } }))
      .toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
  });

  // red-first-pin: plans a list-row key that is not a valid name, or a key beside a text row, as a malformed subject
  it("plans a list-row key that is not a valid name, or a key beside a text row, as a malformed subject", () => {
    const bound = (bind: unknown) => readDeclaredOutward({ outward: { subject: { ...SUBJECT_FIELDS }, bind } });
    for (const key of ["", 1, null, "x".repeat(257), "__proto__", "constructor", "prototype"]) {
      expect(bound({ fromRow: { target: { input: "people", field: "address", key } } }), String(key))
        .toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    }
    expect(bound({ fromRow: { heading: { input: "title", key: "item" } } })).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
  });

  // red-first-pin: plans two list-row sources over one input that name different keys as a malformed subject
  it("plans two list-row sources over one input that name different keys as a malformed subject", () => {
    const bound = (bind: unknown) => readDeclaredOutward({ outward: { subject: { ...SUBJECT_FIELDS }, bind } });
    expect(bound({ fromRow: { target: { input: "people", field: "address", key: "item" },
      line: { input: "people", field: "subject", key: "other" } } })).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
  });

  it("plans two list-row sources over one input with the same key, and a text row without one", () => {
    const fromRow = { heading: { input: "title" }, target: { input: "people", field: "address", key: "item" },
      line: { input: "people", field: "subject", key: "item" } };
    expect(readDeclaredOutward({ outward: { subject: { ...SUBJECT_FIELDS }, bind: { fromRow } } }))
      .toEqual({ subject: { ...SUBJECT_FIELDS }, bind: { fromRow, revisionText: null } });
  });

  it("plans a bind that names __proto__, constructor or prototype as an argument as a malformed subject", () => {
    const bound = (bind: unknown) => readDeclaredOutward({ outward: { subject: { ...SUBJECT_FIELDS }, bind } });
    for (const reserved of ["__proto__", "constructor", "prototype"]) {
      // An own key of that name, as a parsed declaration carries it.
      const fromRow = JSON.parse(`{"${reserved}": {"input": "title"}}`) as Record<string, unknown>;
      expect(Object.keys(fromRow)).toEqual([reserved]);
      expect(bound({ fromRow }), reserved).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
      expect(bound({ revisionText: reserved }), reserved).toEqual({ subject: MALFORMED_OUTWARD_SUBJECT });
    }
    expect(bound({ revisionText: "content" })).toEqual({ subject: { ...SUBJECT_FIELDS }, bind: { fromRow: {}, revisionText: "content" } });
  });
});
