/**
 * BIND ONE LIST TO ANOTHER BY A KEY (cinatra#5278): the pure step.
 *
 * Every field name and value here is made up; the step knows no package's
 * fields. The module is loaded inside each test, so this file loads (and its
 * tests fail by assertion) on a tree that has no such module yet.
 *
 *   pnpm exec vitest run src/lib/__tests__/flow-list-bind-5278.test.ts
 */
import { describe, expect, it } from "vitest";

type Bind = typeof import("@/lib/flow-list-bind").bindListByKey;

async function loadBind(): Promise<Bind> {
  const mod = await import("@/lib/flow-list-bind").catch(() => null);
  expect(mod, "the module @/lib/flow-list-bind exists").not.toBeNull();
  return mod!.bindListByKey;
}

const OPTIONS = {
  memberKey: "ref",
  authorityKey: "id",
  fields: [
    ["slot", "slot"],
    ["owner", "label"],
  ] as const,
  maxEntries: 50,
};

const AUTHORITY = [
  { id: "k-1", slot: "alpha", label: "First", extra: "not copied" },
  { id: "k-2", slot: "beta", label: "Second", extra: "not copied" },
];

describe("bindListByKey — the happy path", () => {
  it("overwrites each mapped field with the authority's value and passes the other fields through", async () => {
    const bind = await loadBind();
    const result = bind(
      [
        { ref: "k-1", slot: "model-changed", owner: "First", note: "kept" },
        { ref: "k-2", slot: "beta", owner: "model-changed", note: "kept too" },
      ],
      AUTHORITY,
      OPTIONS,
    );
    expect(result).toEqual({
      ok: true,
      members: [
        { ref: "k-1", slot: "alpha", owner: "First", note: "kept" },
        { ref: "k-2", slot: "beta", owner: "Second", note: "kept too" },
      ],
    });
  });

  it("answers the members in AUTHORITY order, whatever order the member list has", async () => {
    const bind = await loadBind();
    const result = bind(
      [
        { ref: "k-2", n: 2 },
        { ref: "k-1", n: 1 },
      ],
      AUTHORITY,
      OPTIONS,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.members.map((m) => m.ref)).toEqual(["k-1", "k-2"]);
    expect(result.members.map((m) => m.n)).toEqual([1, 2]);
  });

  it("copies no unmapped authority field, and removes a mapped field the authority entry lacks", async () => {
    const bind = await loadBind();
    const result = bind(
      [{ ref: "k-1", slot: "model-written", owner: "x" }],
      [{ id: "k-1", label: "Only label", extra: "never copied" }],
      OPTIONS,
    );
    expect(result).toEqual({ ok: true, members: [{ ref: "k-1", owner: "Only label" }] });
  });

  it("matches keys trimmed and leaves the member's key as it wrote it unless the map names it", async () => {
    const bind = await loadBind();
    const result = bind([{ ref: " k-1 " }], [{ id: "k-1", slot: "s", label: "l" }], OPTIONS);
    expect(result).toEqual({ ok: true, members: [{ ref: " k-1 ", slot: "s", owner: "l" }] });
  });

  it("leaves the input lists unchanged", async () => {
    const bind = await loadBind();
    const members = [{ ref: "k-1", slot: "m" }, { ref: "k-2" }];
    const authority = structuredClone(AUTHORITY);
    const before = JSON.stringify([members, authority]);
    bind(members, authority, OPTIONS);
    expect(JSON.stringify([members, authority])).toBe(before);
  });
});

describe("bindListByKey — refusals, each with no partial result", () => {
  const cases: Array<{
    name: string;
    members: unknown;
    authority: unknown;
    options?: Record<string, unknown>;
    code: string;
    names: string[];
  }> = [
    {
      name: "a member whose key is not in the authority list",
      members: [{ ref: "k-1" }, { ref: "k-9" }],
      authority: AUTHORITY,
      code: "member_key_unknown",
      names: ['"k-9"', "member 2"],
    },
    {
      name: "two members with one key",
      members: [{ ref: "k-1" }, { ref: "k-2" }, { ref: "k-1" }],
      authority: AUTHORITY,
      code: "member_key_twice",
      names: ['"k-1"', "1 and 3"],
    },
    {
      name: "two authority entries with one key",
      members: [{ ref: "k-1" }],
      authority: [AUTHORITY[0], { ...AUTHORITY[1], id: "k-1" }],
      code: "authority_key_twice",
      names: ['"k-1"', "1 and 2"],
    },
    {
      name: "an authority entry with no member",
      members: [{ ref: "k-2" }],
      authority: AUTHORITY,
      code: "authority_without_member",
      names: ['"k-1"'],
    },
    {
      name: "a required field blank after the overwrite (the model's value does not count)",
      members: [
        { ref: "k-1", slot: "model value" },
        { ref: "k-2", slot: "model value" },
      ],
      authority: [
        { id: "k-1", slot: "a", label: "A" },
        { id: "k-2", slot: " ", label: "B" },
      ],
      options: { requireNonBlank: ["slot"] },
      code: "required_field_blank",
      names: ['"k-2"', '"slot"'],
    },
    {
      name: "a required member field that is absent",
      members: [{ ref: "k-1", topic: "t" }, { ref: "k-2" }],
      authority: AUTHORITY,
      options: { requireNonBlank: ["topic"] },
      code: "required_field_blank",
      names: ['"k-2"', '"topic"'],
    },
    {
      name: "the required text missing in a member",
      members: [
        { ref: "k-1", text: "Hello, see the marker-phrase here." },
        { ref: "k-2", text: "Hello without it." },
      ],
      authority: AUTHORITY,
      options: { mustContain: { field: "text", text: "  marker-phrase " } },
      code: "text_missing",
      names: ['"k-2"', '"text"'],
    },
    {
      name: "the required text checked against a field that is not a string",
      members: [{ ref: "k-1", text: "marker-phrase" }, { ref: "k-2", text: 7 }],
      authority: AUTHORITY,
      options: { mustContain: { field: "text", text: "marker-phrase" } },
      code: "text_missing",
      names: ['"k-2"'],
    },
    {
      name: "a member list that is not a list",
      members: { ref: "k-1" },
      authority: AUTHORITY,
      code: "not_a_list",
      names: ["member"],
    },
    {
      name: "an authority list that is not a list",
      members: [],
      authority: "k-1",
      code: "not_a_list",
      names: ["authority"],
    },
    {
      name: "a member entry that is not an object",
      members: [{ ref: "k-1" }, ["k-2"]],
      authority: AUTHORITY,
      code: "entry_not_an_object",
      names: ["member 2"],
    },
    {
      name: "an authority entry that is null",
      members: [{ ref: "k-1" }],
      authority: [AUTHORITY[0], null],
      code: "entry_not_an_object",
      names: ["authority 2"],
    },
    {
      name: "a member with a blank key",
      members: [{ ref: "k-1" }, { ref: "   " }],
      authority: AUTHORITY,
      code: "entry_key_blank",
      names: ["member 2", '"ref"'],
    },
    {
      name: "an authority entry whose key is not text (a type mismatch, never converted)",
      members: [{ ref: "k-1" }, { ref: "2" }],
      authority: [AUTHORITY[0], { id: 2 }],
      code: "entry_key_not_text",
      names: ["authority 2", '"id"', "number"],
    },
    {
      name: "a key the entry holds only through its prototype",
      members: [Object.create({ ref: "k-1" })],
      authority: [AUTHORITY[0]],
      code: "entry_key_blank",
      names: ["member 1"],
    },
  ];

  for (const c of cases) {
    it(`refuses ${c.name}`, async () => {
      const bind = await loadBind();
      const result = bind(c.members, c.authority, { ...OPTIONS, ...(c.options ?? {}) });
      expect(result).toMatchObject({ ok: false, code: c.code });
      expect(result).not.toHaveProperty("members");
      if (result.ok) return;
      for (const name of c.names) expect(result.reason).toContain(name);
    });
  }

  for (const blank of ["", "   \n\t "]) {
    it(`refuses a blank required text (${JSON.stringify(blank)}), naming the option, with no partial result`, async () => {
      const bind = await loadBind();
      const result = bind(
        [{ ref: "k-1", text: "anything" }, { ref: "k-2", text: "anything" }],
        AUTHORITY,
        { ...OPTIONS, mustContain: { field: "text", text: blank } },
      );
      expect(result).toMatchObject({ ok: false, code: "required_text_blank" });
      expect(result).not.toHaveProperty("members");
      if (result.ok) return;
      expect(result.reason).toContain("mustContain");
      expect(result.reason).toContain('"text"');
    });
  }
});

describe("bindListByKey — the caps", () => {
  const list = (n: number, key: string) => Array.from({ length: n }, (_, i) => ({ [key]: `k-${i}` }));

  it("binds lists of exactly the cap", async () => {
    const bind = await loadBind();
    const result = bind(list(50, "ref"), list(50, "id"), OPTIONS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.members).toHaveLength(50);
  });

  it("refuses a member list over the cap, and an authority list over the cap", async () => {
    const bind = await loadBind();
    const members = bind(list(51, "ref"), list(50, "id"), OPTIONS);
    const authority = bind(list(50, "ref"), list(51, "id"), OPTIONS);
    expect(members).toMatchObject({ ok: false, code: "too_many_entries" });
    expect(authority).toMatchObject({ ok: false, code: "too_many_entries" });
    if (members.ok || authority.ok) return;
    expect(members.reason).toContain("member list has 51 entries");
    expect(authority.reason).toContain("authority list has 51 entries");
  });
});

// ---------------------------------------------------------------------------
// ONE RECORD PER ENTRY OF A LIST (cinatra#5278, step three): the pure mapping
// behind the list form of `objects_save_many`. It runs on the whole list before
// the first save. The field names checks of the step (reserved names, a field
// written twice) belong to its grammar, and the host-set keys to the objects
// save's own check; the tests below pin what the mapping itself does with them.
// The mapping and the grammar are read inside each test.
// ---------------------------------------------------------------------------

type MapForSave = typeof import("@/lib/flow-list-bind").mapListForSave;

async function loadMap(): Promise<MapForSave> {
  const mod = await import("@/lib/flow-list-bind");
  return (mod as Record<string, unknown>).mapListForSave as MapForSave;
}

const BOUND_RUN = { boundRun: true } as const;

const SAVE_OPTIONS = {
  fields: [
    ["ref", "key"],
    ["line", "text"],
  ] as const,
  constants: [
    ["origin", "fixture-step"],
    ["rank", 1],
    ["boundTo", BOUND_RUN],
  ] as const,
  requireNonBlank: ["text"],
  maxEntries: 50,
};

describe("mapListForSave — one record per entry (cinatra#5278)", () => {
  it("maps each entry by the field map, adds the constants and the bound-run marker, and copies nothing else", async () => {
    const mapListForSave = await loadMap();
    // red-first-expect: mapListForSave is not a function
    const result = mapListForSave(
      [
        { ref: "k-1", line: "first", note: "not copied" },
        { ref: "k-2", line: "second" },
      ],
      SAVE_OPTIONS,
    );
    expect(result).toEqual({
      ok: true,
      records: [
        { key: "k-1", text: "first", origin: "fixture-step", rank: 1, boundTo: { boundRun: true } },
        { key: "k-2", text: "second", origin: "fixture-step", rank: 1, boundTo: { boundRun: true } },
      ],
    });
  });

  it("reads an entry's own __proto__ key as data: unmapped it is left out, mapped it is copied as a plain field, and no prototype changes", async () => {
    const mapListForSave = await loadMap();
    const entry = JSON.parse('{"ref":"k-1","line":"a","__proto__":{"polluted":true}}') as Record<string, unknown>;
    // red-first-expect: mapListForSave is not a function
    const unmapped = mapListForSave([entry], SAVE_OPTIONS);
    expect(unmapped.ok).toBe(true);
    if (!unmapped.ok) return;
    expect(Object.keys(unmapped.records[0]!)).toEqual(["key", "text", "origin", "rank", "boundTo"]);
    const mapped = mapListForSave([entry], { ...SAVE_OPTIONS, fields: [["__proto__", "extra"], ["line", "text"]] as const });
    expect(mapped.ok).toBe(true);
    if (!mapped.ok) return;
    expect(mapped.records[0]!.extra).toEqual({ polluted: true });
    expect(Object.getPrototypeOf(mapped.records[0])).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("writes a reserved name used as a target as an own field, never as the prototype; the grammar refuses it as key and as target", async () => {
    const mapListForSave = await loadMap();
    // red-first-expect: mapListForSave is not a function
    const result = mapListForSave([{ ref: "k-1", line: "a" }], {
      fields: [["ref", "__proto__"], ["line", "text"]],
      constants: [],
      maxEntries: 50,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const record = result.records[0]!;
    expect(Object.prototype.hasOwnProperty.call(record, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const { readSaveManyListInput } = (await import("@cinatra-ai/agents/artifact-binding")) as Record<string, unknown> as {
      readSaveManyListInput: (input: unknown) => { ok: boolean; errors?: Array<{ field: string }> };
    };
    const base = { listFrom: { objectId: "o", path: "rows" }, type: "@example-org/example-artifacts:entry" };
    for (const [input, field] of [
      [{ ...base, listFields: JSON.parse('{"__proto__":"key"}') }, "listFields.__proto__"],
      [{ ...base, listFields: { ref: "constructor" } }, "listFields.ref"],
      [{ ...base, listFields: { ref: "key" }, listConstants: { prototype: "x" } }, "listConstants.prototype"],
    ] as const) {
      const reading = readSaveManyListInput(input);
      expect(reading.ok).toBe(false);
      expect((reading.errors ?? []).map((e) => e.field)).toContain(field);
    }
  });

  it("passes a host-set key as a target or a constant name on to the save, whose own check refuses it", async () => {
    const mapListForSave = await loadMap();
    // red-first-expect: mapListForSave is not a function
    const result = mapListForSave([{ ref: "k-1", line: "a" }], {
      fields: [["ref", "externalId"], ["line", "text"]],
      constants: [["cinatraAgentRunId", "run-other"]],
      maxEntries: 50,
    });
    // The mapping neither drops nor renames the key: the objects save refuses
    // the record before the first write (passthrough-objects-save-many-list-form-5278.test.ts).
    expect(result).toEqual({ ok: true, records: [{ externalId: "k-1", text: "a", cinatraAgentRunId: "run-other" }] });
  });

  it("keeps the last value for a field written twice; the grammar refuses that declaration", async () => {
    const mapListForSave = await loadMap();
    // red-first-expect: mapListForSave is not a function
    const result = mapListForSave([{ ref: "k-1", line: "a" }], {
      fields: [["ref", "key"], ["line", "key"]],
      constants: [],
      maxEntries: 50,
    });
    expect(result).toEqual({ ok: true, records: [{ key: "a" }] });
    const { readSaveManyListInput } = (await import("@cinatra-ai/agents/artifact-binding")) as Record<string, unknown> as {
      readSaveManyListInput: (input: unknown) => { ok: boolean; errors?: Array<{ field: string }> };
    };
    const reading = readSaveManyListInput({
      listFrom: { objectId: "o", path: "rows" },
      type: "@example-org/example-artifacts:entry",
      listFields: { ref: "key", line: "key" },
    });
    expect(reading.ok).toBe(false);
    expect((reading.errors ?? []).map((e) => e.field)).toContain("listFields.line");
  });

  const refused: Array<[string, unknown, string, string]> = [
    ["a value that is not a list", { ref: "k-1" }, "not_a_list", "the list is not a list"],
    ["an empty list", [], "no_entries", "the list holds no entries; this step saves 1 to 50"],
    [
      "more than 50 entries",
      Array.from({ length: 51 }, (_, i) => ({ ref: `k-${i}`, line: "x" })),
      "too_many_entries",
      "the list has 51 entries; this step saves at most 50",
    ],
    ["a non-object entry", [{ ref: "k-1", line: "a" }, ["k-2"]], "entry_not_an_object", "item 1 is not an object"],
    ["a missing mapped field", [{ ref: "k-1", line: "a" }, { ref: "k-2" }], "mapped_field_missing", 'item 1 has no field "line"'],
    ["a mapped field held only by the prototype", [{ ref: "k-1", line: "a" }, Object.create({ line: "inherited", ref: "k-2" })], "mapped_field_missing", 'item 1 has no field "ref"'],
    ["a blank required value", [{ ref: "k-1", line: "a" }, { ref: "k-2", line: " \t " }], "required_field_blank", 'item 1 has a blank field "text"'],
    ["a null required value", [{ ref: "k-1", line: null }], "required_field_blank", 'item 0 has a blank field "text"'],
  ];
  for (const [name, list, code, reason] of refused) {
    it(`refuses ${name}, with no record list`, async () => {
      const mapListForSave = await loadMap();
      // red-first-expect: mapListForSave is not a function
      const result = mapListForSave(list, SAVE_OPTIONS);
      expect(result).toMatchObject({ ok: false, code });
      expect("records" in result).toBe(false);
      if (result.ok) return;
      expect(result.reason).toBe(reason);
    });
  }
});
