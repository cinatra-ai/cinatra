/**
 * A PACK'S OWN CLAIM GOVERNS A TYPE NOBODY REGISTERS (cinatra#3089).
 *
 * A claim of a type in another package's namespace is never registered by the
 * artifact bridge as that package's type. When nothing in the process has
 * registered such a type, the claiming pack's own claim governs it: its inline
 * schema validates the records and the identity it declares in that schema,
 * the keyword `x-cinatra-identity`, gives each record its key. A definition the
 * host or the type's own package makes always wins over such a claim.
 *
 * Every package and type below is under a fixture scope, never a real
 * organisation's slug. The suite never calls `_clearForTests` (other suites of
 * the same worker rely on their registrations): it removes its fixture
 * packages' registrations with `removeByPackage` and drops only its own two
 * fixture host types.
 *
 *   cd packages/objects && pnpm exec vitest run src/__tests__/claim-governed-type.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { hashIdentity, resolveIdentity } from "../identity";
import { objectTypeRegistry } from "../registry";
import { registerParsedArtifactManifest } from "../integration/register-artifact-extensions";
import type { ObjectTypeDefinition, SemanticArtifactManifest } from "../types";

const CLAIMANT = "@fixture-scope/fixture-artifacts";
const SECOND_CLAIMANT = "@fixture-scope/other-artifacts";
const UNOWNED = "@fixture-scope/virtual-mail";
const RECORD = `${UNOWNED}:record`;
const HOSTED = `${UNOWNED}:hosted`;

const DISPOSITIONS = {
  projection: "none",
  pinnable: false,
  snapshotPolicy: "none",
  sensitivity: "sensitive",
  mutability: "record",
} as const;

/** The artifact pack's recipient claim schema, its fields renamed (runId, key,
 *  address), with or without the identity declaration. */
function recordSchema(identity?: unknown): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      runId: { type: "string", minLength: 1 },
      key: { type: "string" },
      address: { type: "string", minLength: 1, pattern: "\\S" },
    },
    required: ["runId"],
    anyOf: [
      { required: ["address"] },
      { required: ["key"], properties: { key: { minLength: 1 } } },
    ],
    additionalProperties: true,
    ...(identity === undefined ? {} : { "x-cinatra-identity": identity }),
  };
}

function schemaWithoutProperties(): Record<string, unknown> {
  const schema = recordSchema(["runId"]);
  delete schema.properties;
  return schema;
}

function manifest(type: string, schema: Record<string, unknown> | undefined): SemanticArtifactManifest {
  return {
    accepts: { file: { mimeTypes: ["text/markdown"] } },
    objectTypes: [
      {
        type,
        claim: "dedicated",
        dispositions: { ...DISPOSITIONS },
        ...(schema === undefined ? {} : { schema }),
      },
    ],
  };
}

function definition(type: string): ObjectTypeDefinition<unknown> {
  return {
    type,
    category: "report",
    schema: z.object({ runId: z.string().min(1), address: z.string().trim().min(1) }),
    lifecycle: { sources: ["agent", "import"], mutableBy: ["agent"] },
    renderers: { listRow: null, card: null, detail: null },
  };
}

/** The registry offers no removal of a provenance-less (host) registration, so
 *  the suite drops its OWN two fixture host ids from the registry's map. */
function dropFixtureHostTypes(): void {
  const entries: unknown = Reflect.get(objectTypeRegistry, "entries");
  if (!(entries instanceof Map)) {
    throw new Error("the object type registry keeps no entry map where this suite reads it");
  }
  for (const id of [RECORD, HOSTED]) {
    if (objectTypeRegistry.resolve(id) !== null && objectTypeRegistry.definerOf(id) === null) {
      entries.delete(id);
    }
  }
}

function cleanUp(): void {
  for (const pkg of [CLAIMANT, SECOND_CLAIMANT, UNOWNED]) objectTypeRegistry.removeByPackage(pkg);
  dropFixtureHostTypes();
}

beforeEach(() => {
  cleanUp();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  cleanUp();
  vi.restoreAllMocks();
  vi.resetModules();
  vi.useRealTimers();
});

describe("a pack's own claim governs a type nobody registers", () => {
  it("A1 the claim governs the unowned type by its own schema, identity and dispositions", () => {
    expect(registerParsedArtifactManifest(manifest(RECORD, recordSchema(["runId", "key"])), CLAIMANT)).toBe(
      false,
    );
    const def = objectTypeRegistry.resolve(RECORD);
    expect(def).not.toBeNull();
    expect(def?.schema.safeParse({ runId: "r1", key: "k1" }).success).toBe(true);
    expect(def?.schema.safeParse({ runId: "r1", address: "a@example.org" }).success).toBe(true);
    expect(def?.schema.safeParse({ runId: "r1" }).success).toBe(false);
    expect(def?.schema.safeParse({ key: "k1" }).success).toBe(false);
    expect(def?.identityKey?.({ runId: "r1", key: "k1" })).toBe(JSON.stringify(["r1", "k1"]));
    expect(def?.identityKey?.({ runId: "r1", key: " " })).toBeNull();
    expect(def?.identityKey?.({ runId: "r1", address: "a@example.org" })).toBeNull();
    expect(def?.dispositions).toEqual(DISPOSITIONS);
    expect(def?.lifecycle).toEqual({ sources: ["agent", "import"], mutableBy: ["agent"] });
    expect(def?.isArtifact).toBeUndefined();
    expect(objectTypeRegistry.listArtifacts().some((d) => d.type === RECORD)).toBe(false);
    expect(objectTypeRegistry.getRegisteringPackage(RECORD)).toBe(CLAIMANT);
    expect(objectTypeRegistry.definerOf(RECORD)).toBe(CLAIMANT);
  });

  it("A2 a type the host registered first is not taken over by the claim", () => {
    const hosted = definition(HOSTED);
    objectTypeRegistry.register(hosted);
    expect(() =>
      registerParsedArtifactManifest(manifest(HOSTED, recordSchema(["runId", "key"])), CLAIMANT),
    ).not.toThrow();
    expect(objectTypeRegistry.resolve(HOSTED)).toBe(hosted);
    expect(objectTypeRegistry.resolve(HOSTED)?.schema.safeParse({ runId: "r1", key: "k1" }).success).toBe(
      false,
    );
    expect(objectTypeRegistry.definerOf(HOSTED)).toBeNull();
  });

  it("A3 a claim-governed type that the host then registers is replaced, and stays the host's", () => {
    const declared = manifest(RECORD, recordSchema(["runId", "key"]));
    registerParsedArtifactManifest(declared, CLAIMANT);
    expect(objectTypeRegistry.definerOf(RECORD)).toBe(CLAIMANT);
    const hosted = definition(RECORD);
    expect(() => objectTypeRegistry.register(hosted)).not.toThrow();
    expect(objectTypeRegistry.resolve(RECORD)).toBe(hosted);
    expect(objectTypeRegistry.definerOf(RECORD)).toBeNull();
    expect(() => registerParsedArtifactManifest(declared, CLAIMANT)).not.toThrow();
    expect(objectTypeRegistry.resolve(RECORD)).toBe(hosted);
    objectTypeRegistry.removeByPackage(CLAIMANT);
    expect(objectTypeRegistry.resolve(RECORD)).toBe(hosted);
  });

  it("A4 removing the claimant removes the claim-governed type, and a rescan registers it again", () => {
    const declared = manifest(RECORD, recordSchema(["runId", "key"]));
    registerParsedArtifactManifest(declared, CLAIMANT);
    expect(objectTypeRegistry.resolve(RECORD)).not.toBeNull();
    expect(objectTypeRegistry.removeByPackage(CLAIMANT)).toEqual([RECORD]);
    expect(objectTypeRegistry.resolve(RECORD)).toBeNull();
    registerParsedArtifactManifest(declared, CLAIMANT);
    expect(objectTypeRegistry.resolve(RECORD)).not.toBeNull();
    expect(objectTypeRegistry.definerOf(RECORD)).toBe(CLAIMANT);
  });

  it("A5 a second claimant of the same id changes nothing and throws nothing", () => {
    registerParsedArtifactManifest(manifest(RECORD, recordSchema(["runId", "key"])), CLAIMANT);
    const first = objectTypeRegistry.resolve(RECORD);
    expect(first).not.toBeNull();
    expect(() =>
      registerParsedArtifactManifest(manifest(RECORD, recordSchema(["runId", "key"])), SECOND_CLAIMANT),
    ).not.toThrow();
    expect(objectTypeRegistry.resolve(RECORD)).toBe(first);
    expect(objectTypeRegistry.definerOf(RECORD)).toBe(CLAIMANT);
    objectTypeRegistry.removeByPackage(SECOND_CLAIMANT);
    expect(objectTypeRegistry.resolve(RECORD)).toBe(first);
    expect(objectTypeRegistry.definerOf(RECORD)).toBe(CLAIMANT);
  });

  it("A6 a claim with an inline schema and no identity declaration registers nothing", () => {
    expect(() => registerParsedArtifactManifest(manifest(RECORD, recordSchema()), CLAIMANT)).not.toThrow();
    expect(objectTypeRegistry.resolve(RECORD)).toBeNull();
    expect(objectTypeRegistry.definerOf(RECORD)).toBeNull();
  });

  it.each([
    { form: "not an array", schema: recordSchema("runId") },
    { form: "an empty array", schema: recordSchema([]) },
    { form: "a repeated field", schema: recordSchema(["runId", "runId"]) },
    { form: "a non-string entry", schema: recordSchema(["runId", 7]) },
    { form: "a field that is not a key of properties", schema: recordSchema(["runId", "missing"]) },
    { form: "a schema without properties", schema: schemaWithoutProperties() },
  ])("A7 a malformed declaration ($form) registers nothing and throws nothing", ({ schema }) => {
    expect(() => registerParsedArtifactManifest(manifest(RECORD, schema), CLAIMANT)).not.toThrow();
    expect(objectTypeRegistry.resolve(RECORD)).toBeNull();
  });

  describe("an identity field inside an object", () => {
    const text = { type: "string" };
    const nested = (identity: unknown, target: unknown = { type: "object", properties: { id: text, site: { type: "object", properties: { id: text } } } }) => ({
      type: "object",
      properties: { runId: text, target },
      "x-cinatra-identity": identity,
    });
    const keyOf = (schema: Record<string, unknown>) => {
      registerParsedArtifactManifest(manifest(RECORD, schema), CLAIMANT);
      return objectTypeRegistry.resolve(RECORD)?.identityKey;
    };

    it("A10 is named by its path, at any depth", () => {
      expect(keyOf(nested(["runId", "target.id"]))?.({ runId: "r1", target: { id: "t1" } })).toBe(JSON.stringify(["r1", "t1"]));
      cleanUp();
      expect(keyOf(nested(["target.site.id"]))?.({ target: { site: { id: "s1" } } })).toBe("s1");
    });

    it.each([
      ["the object is absent", { runId: "r1" }],
      ["the object is null", { runId: "r1", target: null }],
      ["the object is a text", { runId: "r1", target: "t1" }],
      ["the object is a list", { runId: "r1", target: [{ id: "t1" }] }],
      ["the field is absent", { runId: "r1", target: {} }],
      ["the field is empty", { runId: "r1", target: { id: " " } }],
      ["the field is no text", { runId: "r1", target: { id: 7 } }],
      ["the other field is absent", { target: { id: "t1" } }],
    ])("A11 gives no key when %s", (_, data) => {
      const key = keyOf(nested(["runId", "target.id"]));
      expect(key?.({ runId: "r1", target: { id: "t1" } })).toBe(JSON.stringify(["r1", "t1"]));
      expect(key?.(data)).toBeNull();
    });

    it.each([
      ["the object does not declare the field", ["runId", "target.missing"], undefined],
      ["the first part is no field of the schema", ["missing.id"], undefined],
      ["the object declares no properties", ["target.id"], { type: "object" }],
      ["the part before the dot is no object", ["runId.id"], undefined],
      ["the path is repeated", ["target.id", "target.id"], undefined],
      ["the path has an empty part", ["target..id"], undefined],
      ["the path ends with a dot", ["target."], undefined],
      ["a part is no plain key", ["target.id-1"], { type: "object", properties: { id: text, "id-1": text } }],
    ])("A12 registers nothing when %s", (_, identity, target) => {
      expect(keyOf(nested(["target.id"]))).toBeDefined();
      cleanUp();
      expect(keyOf(nested(identity, target))).toBeUndefined();
      expect(objectTypeRegistry.resolve(RECORD)).toBeNull();
    });
  });

  it("A13 two records whose parts differ have two ids, whatever the parts contain", () => {
    registerParsedArtifactManifest(manifest(RECORD, recordSchema(["runId", "key"])), CLAIMANT);
    const id = (runId: string, key: string) => {
      const answer = resolveIdentity(RECORD, { runId, key });
      expect(answer, "every record here has an id").toEqual(expect.any(String));
      return answer;
    };
    expect(id("a:b", "c")).toBe(id("a:b", "c"));
    expect(id("a:b", "c")).not.toBe(id("a", "b:c"));
    expect(id('a","b', "c")).not.toBe(id("a", 'b","c'));
    expect(id("a\\", "b")).not.toBe(id("a", "\\b"));
    expect(id("r1", "AbC")).not.toBe(id("r1", "abc"));
  });

  it.each([
    ["one field", ["target.id"]],
    ["two fields", ["runId", "target.id"]],
  ])("A15 two spellings of an id inside an object are two records (%s)", (_, fields) => {
    const text = { type: "string" };
    const schema = {
      type: "object",
      properties: { runId: text, target: { type: "object", properties: { id: text } } },
      "x-cinatra-identity": fields,
    };
    registerParsedArtifactManifest(manifest(RECORD, schema), CLAIMANT);
    const [upper, lower] = ["AbC", "abc"].map((id) => resolveIdentity(RECORD, { runId: "r1", target: { id } }));
    expect(upper).toEqual(expect.any(String));
    expect(lower).toEqual(expect.any(String));
    expect(upper).not.toBe(lower);
  });

  // red-first-pin: A16 a type registered in code still takes two spellings of its key as one record
  it("A16 a type registered in code still takes two spellings of its key as one record", () => {
    objectTypeRegistry.register({ ...definition(RECORD), identityKey: (data: unknown) => (data as { key: string }).key });
    const id = resolveIdentity(RECORD, { key: "abc" });
    expect(id).toBe(hashIdentity(RECORD, "abc"));
    expect(resolveIdentity(RECORD, { key: " AbC " })).toBe(id);
  });

  // red-first-pin: A14 an identity of one field is the value of the field
  it("A14 an identity of one field is the value of the field", () => {
    registerParsedArtifactManifest(manifest(RECORD, recordSchema(["runId"])), CLAIMANT);
    expect(objectTypeRegistry.resolve(RECORD)?.identityKey?.({ runId: "a:b" })).toBe("a:b");
  });

  it("A8 the namespace's own package replaces a claim-governed type and keeps it after the claimant leaves", () => {
    registerParsedArtifactManifest(manifest(RECORD, recordSchema(["runId", "key"])), CLAIMANT);
    expect(objectTypeRegistry.definerOf(RECORD)).toBe(CLAIMANT);
    const owned = definition(RECORD);
    expect(() => objectTypeRegistry.register(owned, UNOWNED)).not.toThrow();
    expect(objectTypeRegistry.resolve(RECORD)).toBe(owned);
    expect(objectTypeRegistry.definerOf(RECORD)).toBe(UNOWNED);
    objectTypeRegistry.removeByPackage(CLAIMANT);
    expect(objectTypeRegistry.resolve(RECORD)).toBe(owned);
    expect(objectTypeRegistry.definerOf(RECORD)).toBe(UNOWNED);
  });

  it("A9 a declaration beside an inline schema that does not compile registers nothing", () => {
    // Two subschemas share one `$id`: the JSON Schema validator refuses to
    // compile it, so the bridge has no validator to govern the type with.
    const uncompilable = {
      ...recordSchema(["runId", "key"]),
      $id: "https://example.org/fixture-schema",
      properties: {
        runId: { type: "string", $id: "https://example.org/fixture-schema" },
        key: { type: "string" },
      },
    };
    expect(() => registerParsedArtifactManifest(manifest(RECORD, uncompilable), CLAIMANT)).not.toThrow();
    expect(objectTypeRegistry.resolve(RECORD)).toBeNull();
  });
});

describe("the record identity of a type the pack owns (cinatra#4859)", () => {
  const OWN = `${CLAIMANT}:record`;
  const scan = (schema: Record<string, unknown> | undefined) => registerParsedArtifactManifest(manifest(OWN, schema), CLAIMANT);
  const of = (data: Record<string, unknown>) => resolveIdentity(OWN, data);

  it("is the fields its schema declares, compared as written", () => {
    scan(recordSchema(["runId", "key"]));
    expect(of({ runId: "r-1", key: "a" })).not.toBeNull();
    expect(of({ runId: "r-1", key: "a" })).toBe(of({ runId: "r-1", key: "a", address: "x" }));
    expect(of({ runId: "r-1", key: "a" })).not.toBe(of({ runId: "r-1", key: "A" }));
    expect(of({ runId: "r-1", key: "a" })).not.toBe(of({ runId: "r-2", key: "a" }));
    expect(of({ runId: "r-1" })).toBeNull();
  });

  it("is none where the schema declares none", () => {
    scan(recordSchema());
    expect(of({ runId: "r-1", key: "a" })).toBeNull();
  });

  it("leaves the type registered, with a warning, where the declaration is malformed", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    scan(recordSchema(["absent"]));
    expect(objectTypeRegistry.definerOf(OWN)).toBe(CLAIMANT);
    expect(of({ runId: "r-1", absent: "x" })).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("registered without that identity"));
  });

  it("registered in code, stays when the manifest is read again", () => {
    objectTypeRegistry.register(
      { ...definition(OWN), identityKey: (data) => (data as { key?: string }).key ?? null, identityKeyIsExact: true },
      CLAIMANT,
    );
    scan(recordSchema());
    const first = of({ runId: "r-1", key: "a" });
    scan(recordSchema());
    expect(first).not.toBeNull();
    expect(of({ runId: "r-2", key: "a" })).toBe(first);
    expect(of({ runId: "r-1", key: "A" })).not.toBe(first);
    // What the manifest declares comes before what was registered in code.
    scan(recordSchema(["runId"]));
    expect(of({ runId: "r-2", key: "a" })).not.toBe(of({ runId: "r-1", key: "a" }));
  });

  it("read from a manifest, goes when the manifest no longer declares it", () => {
    scan(recordSchema(["runId"]));
    expect(of({ runId: "r-1" })).not.toBeNull();
    scan(recordSchema());
    expect(of({ runId: "r-1" })).toBeNull();
  });
});
